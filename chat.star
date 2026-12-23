# Mochi Chat app
# Copyright © 2026 Mochisoft OÜ
# SPDX-License-Identifier: AGPL-3.0-only
# This file is part of Mochi, licensed under the GNU AGPL v3 with the
# Mochi Application Interface Exception - see license.txt and license-exception.md.

def notify(topic, object="", title="", body="", url="", name="", event_id=""):
	mochi.service.call("notifications", "send", topic, object, title, body, url, mochi.app.label("notifications.topic." + topic.replace("/", ".")), name, "", None, event_id)

# Broadcast a chat event to `subscribers` through core's durable broadcast log,
# keyed on the chat id. Chat has no owner entity, so `from_id` is the
# broadcasting member and callers resolve the roster. Single-recipient bootstrap
# events (`new`, `removed`) use mochi.message.send - there is no stream to
# sequence against.
def broadcast_chat(chat_id, from_id, subscribers, event, data, exclude=None):
	# A member on another network is reached through the conversation's
	# account, never over P2P, or through the member whose server relays them
	# (phase 24).
	reached = []
	for s in subscribers or []:
		if mochi.text.valid(s, "entity"):
			reached.append(s)
			continue
		row = mochi.db.row("select relay from members where chat=? and member=?", chat_id, s)
		if row and row["relay"] and row["relay"] != from_id:
			reached.append(row["relay"])
	subscribers = []
	for s in reached:
		if s not in subscribers:
			subscribers.append(s)
	if not subscribers:
		return 0
	sequence = mochi.broadcast.send(from_id, chat_id, subscribers, "chat", event, data, exclude or "")
	sent_record(chat_id, sequence, event, data)
	return sequence

# The events of a member's stream that change a message, and so name it.
SENT_MESSAGES = ("message", "message/edit", "message/react", "bridge/message", "bridge/edit", "bridge/delete", "bridge/react")

# The events of a member's stream that change the chat's name or roster, and
# what of each is kept to answer a member that lost it with (sent_record).
SENT_ROSTER = {"rename": ("name", "updated"), "leave": ("member",), "member/add": ("member", "name", "relay"), "member/remove": ("member",)}

def sent_record(chat_id, sequence, event, data):
	"""Keep which messages a sequence of the user's own stream named, as long
	as the chat is kept: the broadcast log is trimmed long before, and a
	member whose copy of the stream lost a span asks for the span by its
	sequences (event_history). A sequence that changed the chat's name or
	roster is kept under the empty id with its event (kind) and what the
	event carried and when (content), which the answer carries too."""
	if not sequence:
		return
	if event == "message/delete":
		messages = [str(m) for m in data.get("messages") or []]
	elif event in SENT_MESSAGES:
		messages = [str(data.get("message") or "")]
	else:
		messages = []
	kind = ""
	content = ""
	if event in SENT_ROSTER:
		kind = event
		carried = {"created": mochi.time.now()}
		for key in SENT_ROSTER[event]:
			if data.get(key) != None:
				carried[key] = data[key]
		content = json.encode(carried)
	for message in messages or [""]:
		mochi.db.execute("insert or ignore into sent ( chat, sequence, message, kind, content ) values ( ?, ?, ?, ?, ? )", chat_id, sequence, message, kind, content)

# Tell a peer whose roster still lists us to drop us: the same `leave` a
# departing member sends, so the receiver deletes only (chat, us) and can never
# prune another member's row.
def chat_leave_back(chat_id, me, peer):
	mochi.message.send({"from": me, "to": peer, "service": "chat", "event": "leave"}, {"id": chat_id, "member": me})

# Core calls this when a fan-out stayed undeliverable past the queue max age.
# Zero locations means the member's host is gone for good: prune them from every
# local roster, the case leave-back (which needs a live host) cannot cover. The
# pruning is kept (pruned), so a member whose host comes back is told they are
# no longer in the chat when they next write to it (event_message), rather than
# writing into a conversation nobody receives.
def error_message_timeout(e):
	if e.detail.get("locations", 1) != 0:
		return
	member = e.entity
	affected = mochi.db.rows("select distinct chat from members where member=?", member)
	now = mochi.time.now()
	for row in affected:
		mochi.db.execute("delete from members where chat=? and member=?", row["chat"], member)
		mochi.db.execute("insert or replace into pruned ( chat, member, created ) values ( ?, ?, ? )", row["chat"], member, now)
		# As in event_leave: dropping them from the roster stops deliveries, not
		# replay of this host's stream.
		mochi.broadcast.subscriber.remove(row["chat"], member)
		chat_fire("members", "delete", row["chat"] + "/" + member)

# Core calls this when a member's stream skipped a span its origin no longer
# holds; the detail names the member whose stream it was, since every member
# sends a stream of its own under the chat's id. It runs on the chat's inbound
# worker, so it only keeps the span: a scheduled run asks the member for it
# (schedule_history), where a member slow to answer holds up nothing else the
# chat receives.
def error_broadcast_gap(e):
	return broadcast_gap(e.entity, e.detail)

def broadcast_gap(entity, detail):
	"""A span of a member's stream in a chat, lost for good, to be asked of
	them. The chat is the stream's key, in the detail; the event's entity is
	the stream's sender on a core that names the sender there, and the key on
	one before it. The member is the sender, which the detail names on
	both."""
	chat_id = detail.get("key") or entity
	member = detail.get("entity") or entity
	if type(chat_id) != "string" or type(member) != "string":
		return
	if not mochi.text.valid(chat_id, "id") or not mochi.text.valid(member, "entity"):
		return
	if not chat_active(mochi.db.row("select status from chats where id=?", chat_id)):
		return
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat_id, member):
		return
	first = content_integer(detail.get("first"), None)
	last = content_integer(detail.get("last"), None)
	if first == None or last == None or first < 1 or last < first:
		return
	mochi.db.execute("insert or ignore into spans ( chat, member, first, last, next, created ) values ( ?, ?, ?, ?, ?, ? )", chat_id, member, first, last, first, mochi.time.now())
	history_schedule(development("history/delay", 0))

# The most sequences one history answer covers, the most requests one lost span
# may take, and the most messages one answer may name. A span longer than the
# requests reach is kept as a gap rather than fetched without end.
HISTORY_SEQUENCES = 50
HISTORY_REQUESTS = 40
HISTORY_MESSAGES = 500

# A scheduled run asks nothing more once HISTORY_BUDGET seconds have gone, and
# puts at most HISTORY_SHARE requests to any one member, each of which may take
# up to 30 seconds, so a member slow to answer holds no more of the run than
# that and the spans of the others are still asked for. What is left is asked
# for by a run HISTORY_PAUSE seconds on, and a run that never finishes is
# followed by one HISTORY_HOLD seconds after it began.
HISTORY_BUDGET = 150
HISTORY_SHARE = 3
HISTORY_PAUSE = 60
HISTORY_HOLD = 600

# A span whose member's server cannot be reached (down, asleep, or behind a
# link that is out) waits and is asked again rather than being kept as a gap
# at once: HISTORY_WAIT seconds after the first failure, twice as long after
# each one since, up to HISTORY_CEILING; it is kept as a gap only once
# HISTORY_PATIENCE seconds have gone since the first. Its member's other
# spans wait with it.
HISTORY_WAIT = 600
HISTORY_CEILING = 3600
HISTORY_PATIENCE = 86400

# development(name, default) -> value: what a test sets for name on a
# development server (mochi.development.value), so a flow can fetch a lost
# span in small steps without rewriting this file: "history/sequences",
# "history/share", "history/pause", "history/hold", "history/requests",
# "history/wait" and "history/patience" (HISTORY_*), "history/delay", how
# long after a gap is heard its scheduled run comes (at once), and
# "quote/sender", "quote/queued" and "quote/batch" (QUOTE_SENDER,
# QUOTE_QUEUED, QUOTE_BATCH) and "quote/delay", how long after a quote is
# queued its run comes (at once). default
# everywhere else, and on a core from before it.
def development(name, default):
	return mochi.development.value(name, default) if hasattr(mochi, "development") else default

# development_hold(name): on a development server, wait the seconds a test
# sets as "hold/<name>", holding a race window open at that one place:
# "hold/archive", between a linked send keeping the id its network gave the
# message and recording it (linked_send); "hold/send", between a message
# being written and its going out (message_send); "hold/history", between a
# scheduled run asking for the spans it read and its end (schedule_history).
# Nothing unless set.
def development_hold(name):
	seconds = development("hold/" + name, 0)
	if seconds > 0:
		begun = mochi.time.now()
		while mochi.time.now() - begun < seconds:
			pass

# send_race(id, point) ends the call where a test has the send of message id
# die at point, once for each id: "races/send" on a development server, "files"
# once its files are saved, "row" once it is written, "told" once the other
# members are sent it.
def send_race(id, point):
	if development("races/send", "") != point or mochi.cache.age("races/send/" + id) != None:
		return
	mochi.cache.write("races/send/" + id, "1")
	{}["races/send"]

# development_refused(name) -> bool: on a development server, whether a test
# names the file as one whose upload through an account fails ("fail/upload"),
# as a server refusing it does (remote_documents). False unless set.
def development_refused(name):
	refused = development("fail/upload", "")
	return refused != "" and refused == name

def history_schedule(delay, waiting=False):
	"""Have a scheduled run ask for the lost spans in delay seconds, unless
	one is already due: one run at a time asks for them all. A run set only
	for spans waiting on a member that could not be reached (waiting) gives
	way to one wanted sooner, as for a gap heard meanwhile."""
	due = mochi.time.now() + delay
	for scheduled in mochi.schedule.list():
		if scheduled.event != "schedule_history":
			continue
		if (scheduled.data or {}).get("waiting") and scheduled.due > due:
			scheduled.cancel()
			continue
		return
	mochi.schedule.after("schedule_history", {"waiting": True} if waiting else {}, delay)

def schedule_history(e):
	"""Ask for the spans members' streams lost (history_spans). A run due
	HISTORY_HOLD seconds on is held while this one lasts: a gap heard
	meanwhile starts no second run beside it, and a run cut short is taken up
	again. The next run is decided by the spans as they stand once this one
	is over, not by those it read at its start: a span kept while it ran,
	which saw the held run and scheduled none, is asked for as one kept
	after it would be; spans all waiting on members that could not be
	reached are asked for when the first of them is due."""
	if e.source != "schedule":
		return
	hold = mochi.schedule.after("schedule_history", {}, development("history/hold", HISTORY_HOLD))
	left = history_spans()
	development_hold("history")
	hold.cancel()
	if left:
		history_schedule(development("history/pause", HISTORY_PAUSE))
		return
	due = None
	for span in mochi.db.rows("select failures, asked from spans") or []:
		one = history_due(span)
		if due == None or one < due:
			due = one
	if due == None:
		return
	now = mochi.time.now()
	if due <= now:
		history_schedule(development("history/delay", 0))
	else:
		history_schedule(due - now, True)

def history_spans():
	"""Ask the members whose streams lost a span for what the span's
	sequences named, the span asked for longest ago first, within the run's
	budget and each member's share of it (history_span). A span waiting on a
	member that could not be reached is passed over until it is due, and one
	whose member could not be reached in this run waits with the span that
	found it so, unasked (history_unreached). Answers whether spans are left
	for a later run."""
	started = mochi.time.now()
	taken = {}
	unreached = {}
	left = False
	share = development("history/share", HISTORY_SHARE)
	for span in mochi.db.rows("select * from spans order by asked, created") or []:
		if history_due(span) > mochi.time.now():
			continue
		if unreached.get(span["member"]):
			history_unreached(span)
			continue
		if mochi.time.now() - started >= HISTORY_BUDGET or taken.get(span["member"], 0) >= share:
			left = True
			continue
		if not history_span(span, started, taken, unreached):
			left = True
	return left

def history_wait(failures):
	"""How long a lost span waits to be asked again after its member could
	not be reached failures times running: HISTORY_WAIT, doubling each time,
	up to HISTORY_CEILING."""
	return min(development("history/wait", HISTORY_WAIT) << min(failures - 1, 8), HISTORY_CEILING)

def history_due(span):
	"""When a lost span is next to be asked for: at once, or, while its member
	could not be reached, once its wait from the last asking is over."""
	if not span["failures"]:
		return 0
	return span["asked"] + history_wait(span["failures"])

def history_unreached(span, failed=None):
	"""Keep that a lost span's member could not be reached: the span waits to
	be asked again (history_wait), or, once HISTORY_PATIENCE has gone since
	the first failure, is kept as a gap. failed is when the first failure
	was, where the span's row no longer says (0: this one)."""
	now = mochi.time.now()
	failed = (span["failed"] if failed == None else failed) or now
	if now - failed >= development("history/patience", HISTORY_PATIENCE):
		mochi.db.execute("delete from spans where chat=? and member=? and first=?", span["chat"], span["member"], span["first"])
		# As history_span does, a chat left or a member gone keeps no gap.
		if chat_active(mochi.db.row("select status from chats where id=?", span["chat"])) and mochi.db.exists("select 1 from members where chat=? and member=?", span["chat"], span["member"]):
			history_gap(span["chat"], span["member"])
		return
	mochi.db.execute("update spans set failures=failures+1, failed=?, asked=? where chat=? and member=? and first=?", failed, now, span["chat"], span["member"], span["first"])

def history_unreachable(member):
	"""On a development server, the answer of a request to a member whose
	server cannot be reached, where a test names them ("fail/transport"), in
	place of making it. None unless set."""
	unreachable = development("fail/transport", "")
	if unreachable != "" and unreachable == member:
		return {"error": "unreachable", "code": 502, "transport": True}
	return None

def history_span(span, started, taken, unreached):
	"""Go on asking the member whose stream lost a span for the messages its
	sequences named, from where the asking reached, and apply what comes back
	as that member's events would have been applied. The span's first request
	asks for the chat's name and roster again, which the span may have
	changed. Whatever cannot be fetched - the member refuses, holds no record
	of part of the span, cannot be reached for HISTORY_PATIENCE, or the span
	runs past what is asked for - is kept as a gap, which the conversation
	shows where it was found. Answers whether the span is done with for this
	run; one the run's budget or the member's share stops is kept where it
	reached for a later run, and one whose member cannot be reached waits to
	be asked again (history_unreached), its member marked in unreached so
	their other spans wait with it. taken counts each member's requests in
	the run.

	Each request is counted and stamped on the span before it is made, and
	where the asking reached after each answer is applied: Starlark cannot
	catch an error, so an answer that raises ends the run there, and the
	span it was for then sorts behind the others on the next run and goes on
	towards HISTORY_REQUESTS, where it is kept as a gap, rather than being
	asked first, and failing first, on every run for good."""
	chat_id = span["chat"]
	member = span["member"]
	if not chat_active(mochi.db.row("select status from chats where id=?", chat_id)) or not mochi.db.exists("select 1 from members where chat=? and member=?", chat_id, member):
		mochi.db.execute("delete from spans where chat=? and member=? and first=?", chat_id, member, span["first"])
		return True
	last = span["last"]
	start = span["next"]
	requests = span["requests"]
	whole = span["whole"] == 1
	failures = span["failures"]
	done = False
	broken = False
	share = development("history/share", HISTORY_SHARE)
	limit = development("history/requests", HISTORY_REQUESTS)
	for _ in range(limit + 1):
		if requests > limit:
			break
		if mochi.time.now() - started >= HISTORY_BUDGET or taken.get(member, 0) >= share:
			break
		taken[member] = taken.get(member, 0) + 1
		requests += 1
		mochi.db.execute("update spans set requests=?, asked=? where chat=? and member=? and first=?", requests, mochi.time.now(), chat_id, member, span["first"])
		history_refused(member)
		if requests == 1:
			identity = chat_identity()
			if identity:
				request_resync(chat_id, member, identity["id"])
			continue
		answer = history_unreachable(member) or mochi.remote.request(member, "chat", "history", {"chat": chat_id, "first": start, "last": last})
		if type(answer) == "dict" and answer.get("transport"):
			# The member's server could not be reached: the request is not
			# counted against the span, which waits to be asked again.
			requests -= 1
			mochi.db.execute("update spans set requests=? where chat=? and member=? and first=?", requests, chat_id, member, span["first"])
			unreached[member] = True
			history_unreached(span, span["failed"] if failures else 0)
			return True
		if failures:
			# The member answered: the waiting is over.
			failures = 0
			mochi.db.execute("update spans set failures=0, failed=0 where chat=? and member=? and first=?", chat_id, member, span["first"])
		if type(answer) != "dict" or answer.get("error"):
			# The member's own server answering that the chat is not theirs
			# is their leave, which the span may have held and which they
			# answer no history after (event_history): taken on their word,
			# as that leave would have been.
			if type(answer) == "dict" and answer.get("error") == "errors.chat_not_found" and not answer.get("transport"):
				chat = mochi.db.row("select * from chats where id=?", chat_id)
				identity = chat_identity()
				if chat_active(chat) and identity:
					leave_apply(chat, member, identity["id"])
			broken = True
			break
		if not history_apply(chat_id, member, answer) or answer.get("whole") != True:
			whole = False
		following = content_integer(answer.get("next"), None)
		if following == 0:
			done = True
			break
		if following == None or following <= start or following > last:
			broken = True
			break
		start = following
		mochi.db.execute("update spans set next=?, whole=? where chat=? and member=? and first=?", start, 1 if whole else 0, chat_id, member, span["first"])
	if done or broken or requests > limit:
		mochi.db.execute("delete from spans where chat=? and member=? and first=?", chat_id, member, span["first"])
		if not done or not whole:
			history_gap(chat_id, member)
		return True
	return False

def history_refused(member):
	"""On a development server, end the run as an answer from member that
	raises would, where a test names them ("fail/history"): what the run
	kept before it is what a later run goes on from. Nothing unless set."""
	refused = development("fail/history", "")
	if refused != "" and refused == member:
		# This file's fail() answers an action; a lookup that misses raises,
		# its message naming why.
		{}["fail/history " + member]

def history_gap(chat_id, member):
	"""Keep where a member's lost span could not be fetched, and tell the open
	pages, which show it among the messages."""
	now = mochi.time.now()
	mochi.db.execute("insert or ignore into gaps ( chat, member, created ) values ( ?, ?, ? )", chat_id, member, now)
	chat_fire("gaps", "insert", chat_id + "/" + member + "/" + str(now))

def history_apply(chat_id, origin, answer):
	"""Apply a member's answer to a history request. Only what the member may
	speak for is taken: their own messages, those of the people from Matrix
	they relay, and those people's and their own reactions. Answers whether
	every entry was taken."""
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return False
	speakers = {origin: True}
	for r in mochi.db.rows("select member from members where chat=? and relay=?", chat_id, origin) or []:
		speakers[r["member"]] = True
	messages = answer.get("messages") or []
	deleted = answer.get("deleted") or []
	reactions = answer.get("reactions") or []
	named = answer.get("named") or []
	for value in (messages, deleted, reactions, named):
		if type(value) not in ("list", "tuple") or len(value) > HISTORY_MESSAGES:
			return False
	whole = True
	for m in messages:
		if not history_message(chat, origin, speakers, m):
			whole = False
	now = mochi.time.now()
	gone = {}
	for d in deleted:
		id = d.get("id") if type(d) == "dict" else None
		member = d.get("member") if type(d) == "dict" else None
		if type(id) != "string" or not mochi.text.valid(id, "id") or type(member) != "string" or not speakers.get(member):
			whole = False
			continue
		gone[id] = True
		owner = mochi.db.row("select member, remote from messages where id=? and chat=?", id, chat_id)
		# A message never held here has nothing to take back.
		if not owner:
			continue
		if owner["member"] != member:
			whole = False
			continue
		if mochi.db.exists("select 1 from deletions where message=?", id):
			continue
		# Withdrawn in the relayed room first, by the ids the purge then drops.
		if chat.get("relay") and member == origin:
			bridge_delete(chat, id, member, owner["remote"])
		message_delete_apply(chat_id, id, member, now)
	if not history_reactions(chat, origin, speakers, named, reactions, gone):
		whole = False
	if not history_events(chat, origin, answer.get("events"), answer.get("members")):
		whole = False
	return whole

def history_events(chat, origin, events, members):
	"""Apply the changes to a chat's name and roster a history answer carries,
	in the order the member made them, through the code the live events take:
	a rename ordered by its stamp (rename_apply), a removal (member_remove_apply)
	and an addition (member_add_apply), each one only the member could have
	sent. A removal is applied only where the member's roster as it now stands
	(members) no longer holds whom it removed, and an addition only where it
	does, so a change made since, in this stream or another member's, is not
	undone by an older one heard late. A leave in the member's stream is its
	own, and a member answering is in the chat again. An answer from before
	the changes were kept carries neither. Answers whether every change was
	taken."""
	if events == None:
		return True
	if type(events) not in ("list", "tuple") or len(events) > HISTORY_MESSAGES:
		return False
	if type(members) not in ("list", "tuple") or len(members) > _MEMBERS_MAXIMUM:
		return False
	current = {}
	for m in members:
		if type(m) == "string":
			current[m] = True
	identity = chat_identity()
	me = identity["id"] if identity else ""
	whole = True
	for event in events:
		kind = event.get("event") if type(event) == "dict" else None
		# A list or dict is unhashable: the lookup would raise and end the run.
		if type(kind) != "string" or kind not in SENT_ROSTER:
			whole = False
			continue
		# Read again each pass, as each live event reads them: a removal of
		# the user earlier in the answer leaves the chat read-only, and a
		# removal of the member answering leaves them nothing to speak for.
		if not chat_active(mochi.db.row("select status from chats where id=?", chat["id"])):
			return False
		if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], origin):
			return False
		if kind == "leave":
			continue
		if kind == "rename":
			name = event.get("name")
			stamp = content_integer(event.get("updated"), None)
			if type(name) != "string" or stamp == None:
				whole = False
				continue
			rename_apply(chat, origin, name, stamp)
			continue
		member = event.get("member")
		if type(member) != "string":
			whole = False
			continue
		if kind == "member/remove":
			if not current.get(member):
				sequence = content_integer(event.get("sequence"), 0)
				member_remove_apply(chat, member, me, origin + ":" + str(sequence) if sequence > 0 else "")
			continue
		name = event.get("name") or ""
		relay = event.get("relay") or ""
		if type(name) != "string" or type(relay) != "string":
			whole = False
			continue
		if current.get(member):
			member_add_apply(chat, origin, member, name, relay, me)
	return whole

def history_message(chat, origin, speakers, m):
	"""Store one message of a history answer as event_message stores a
	member's message: checked as that is, an edit taken only when newer, a
	deletion's tombstone kept. No notification and no receipt: the message
	was missed, not sent now."""
	if type(m) != "dict":
		return False
	id = m.get("id")
	member = m.get("member")
	if type(id) != "string" or not mochi.text.valid(id, "id"):
		return False
	if type(member) != "string" or not speakers.get(member):
		return False
	prior = mochi.db.row("select chat, member, edited, formatted from messages where id=?", id)
	if prior and (prior["chat"] != chat["id"] or prior["member"] != member):
		return False
	now = mochi.time.now()
	created = content_integer(m.get("created"), None)
	if created == None:
		return False
	# Written in the web composer's formatting, as the member's copy says; a
	# member's server from before it says nothing, and an edit it carries
	# leaves the flag as it was.
	formatted = content_integer(m.get("formatted"), None)
	if formatted != None:
		formatted = 1 if formatted == 1 else 0
	shown = formatted
	if shown == None:
		shown = prior["formatted"] if prior else 0
	body = m.get("body")
	if type(body) != "string" or not mochi.text.valid(body, "text") or message_long(body, shown):
		return False
	edited = content_integer(m.get("edited") or 0, None)
	if edited == None or edited < 0 or edited > now + FUTURE:
		return False
	if prior:
		# A deletion's tombstone stands: only a message held has one.
		if mochi.db.exists("select 1 from deletions where message=?", id):
			return True
		# A message held already is judged by its edit's stamp alone, as
		# event_message_edit judges a live edit: its own age is no bar, so an
		# edit of, or a reaction listing, a message written over a year ago
		# is taken.
		if edited > (prior["edited"] or 0) and body.strip():
			if edited < now - 31536000:
				return False
			mochi.db.execute("update messages set body=?, edited=?, formatted=?, plain=? where id=? and chat=?", body, edited, shown, message_plain(body, shown), id, chat["id"])
			chat_ensure_commit_hook()
			mochi.db.commit.fire("messages", "update", id)
			if chat.get("relay") and member == origin:
				bridge_edit(chat, id, member, body)
		return True
	# A message stored for the first time takes event_message's window.
	if created > now + FUTURE or created < now - 31536000:
		return False
	row = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)
	if not row:
		return False
	reply = m.get("reply") or None
	if reply and (type(reply) != "string" or not mochi.text.valid(reply, "id") or not mochi.db.exists("select 1 from messages where id=? and chat=?", reply, chat["id"])):
		reply = None
	# The quote is this server's own reading of the message's first link, as
	# event_message makes it, never the member's word, and read later as there.
	thread = thread_held(chat["id"], m.get("thread"), id)
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, edited, quote, thread, arrival, formatted, plain ) values ( ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ? )", id, chat["id"], member, row["name"], body, created, reply, edited, thread, message_arrival(chat["id"]), formatted or 0, message_plain(body, formatted))
	quote_schedule(chat["id"], member, id, body, formatted)
	thread_orphans(chat["id"], id, thread)
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])
	attachments = m.get("attachments") or []
	if type(attachments) in ("list", "tuple") and attachments:
		attachment_store(attachments, origin, "chat/" + chat["id"] + "/" + id)  # attachment-ok: the message just stored, from the member this server asked; history_apply takes only what they speak for
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "insert", id)
	if chat.get("relay") and member == origin:
		bridge_forward(chat, id, member, body, reply, thread, attachment_list("chat/" + chat["id"] + "/" + id, chat["id"]))
	return True

def history_reactions(chat, origin, speakers, named, reactions, gone):
	"""Bring the reactions the member speaks for, on each message a history
	answer names, to what the answer says they now are: one it lacks was taken
	back in the lost span."""
	given = {}
	whole = True
	for r in reactions:
		message = r.get("message") if type(r) == "dict" else None
		member = r.get("member") if type(r) == "dict" else None
		raw = r.get("reaction") if type(r) == "dict" else None
		if type(message) != "string" or type(member) != "string" or not speakers.get(member) or type(raw) != "string":
			whole = False
			continue
		result = is_reaction_valid(raw)
		if not result["valid"] or not result["reaction"]:
			whole = False
			continue
		given[message + "/" + member] = result["reaction"]
	for id in named:
		if type(id) != "string" or not mochi.text.valid(id, "id"):
			whole = False
			continue
		if gone.get(id) or not mochi.db.exists("select 1 from messages where id=? and chat=?", id, chat["id"]):
			continue
		if mochi.db.exists("select 1 from deletions where message=?", id):
			continue
		held = {}
		for r in mochi.db.rows("select member, reaction, remote from reactions where chat=? and message=?", chat["id"], id) or []:
			if speakers.get(r["member"]):
				held[r["member"]] = r
		members = {}
		for member in held:
			members[member] = True
		for key in given:
			if key.startswith(id + "/"):
				members[key[len(id) + 1:]] = True
		for member in members:
			want = given.get(id + "/" + member)
			have = held[member]["reaction"] if held.get(member) else None
			if want == have:
				continue
			row = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)
			if not row:
				continue
			message_reaction_apply(chat["id"], id, member, row["name"], want)
			if chat.get("relay") and member == origin:
				bridge_react(chat, member, id, want, held[member]["remote"] if held.get(member) else "")
	return whole

# Answer a member that lost a span of this user's stream with what the span's
# sequences named, as each now stands: messages, their deletions and the
# reactions this user and the people it relays hold on them; and the span's
# changes to the chat's name and roster, in order, with the roster as it now
# stands. Only a member of the chat may ask, and only for what was written
# since this server learned they joined, so a member cannot read back past
# their own joining. A chat this
# user has left or was removed from answers no one: what it holds is no longer
# a member's to give.
def event_history(e):
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		e.stream.write({"error": "errors.invalid_chat_id"})
		return
	if not chat_active(mochi.db.row("select status from chats where id=?", chat_id)):
		e.stream.write({"error": "errors.chat_not_found"})
		return
	asker = mochi.db.row("select joined from members where chat=? and member=?", chat_id, e.header("from"))
	if not asker:
		e.stream.write({"error": "errors.not_a_member_of_this_chat"})
		return
	first = content_number(e, "first", 0)
	last = content_number(e, "last", 0)
	if first < 1 or last < first:
		e.stream.write({"error": "errors.invalid_message"})
		return
	end = min(last, first + development("history/sequences", HISTORY_SEQUENCES) - 1)
	me = e.header("to")
	speakers = {me: True}
	for r in mochi.db.rows("select member from members where chat=? and relay=?", chat_id, me) or []:
		speakers[r["member"]] = True
	held = {}
	named = []
	listed = {}
	events = []
	unknown = False
	for r in mochi.db.rows("select sequence, message, kind, content from sent where chat=? and sequence>=? and sequence<=? order by sequence", chat_id, first, end) or []:
		held[r["sequence"]] = True
		if r["message"]:
			if not listed.get(r["message"]):
				listed[r["message"]] = True
				named.append(r["message"])
		elif r["kind"]:
			event = json.decode(r["content"] or "{}", {})
			if type(event) == "dict" and (event.get("created") or 0) >= asker["joined"]:
				event["sequence"] = r["sequence"]
				event["event"] = r["kind"]
				events.append(event)
		else:
			# A change to the name or roster kept before its event was: it
			# cannot be answered, so the span is not whole.
			unknown = True
	whole = len(held) == end - first + 1 and len(named) <= HISTORY_MESSAGES and not unknown
	named = named[:HISTORY_MESSAGES]
	gone = messages_deleted_set(chat_id, named)
	messages = []
	deleted = []
	reactions = []
	answered = []
	for id in named:
		row = mochi.db.row("select * from messages where id=? and chat=?", id, chat_id)
		if not row or row["created"] < asker["joined"]:
			continue
		answered.append(id)
		if speakers.get(row["member"]):
			if gone.get(id):
				deleted.append({"id": id, "member": row["member"]})
			else:
				messages.append(history_row(chat_id, row))
		for r in mochi.db.rows("select member, reaction from reactions where chat=? and message=?", chat_id, id) or []:
			if speakers.get(r["member"]):
				reactions.append({"message": id, "member": r["member"], "reaction": r["reaction"]})
	# The roster as it now stands beside the changes to it: a removal the asker
	# lost is applied only where it still holds, not past a later addition
	# made in this stream or another (history_events).
	members = [r["member"] for r in mochi.db.rows("select member from members where chat=?", chat_id) or []]
	e.stream.write({"messages": messages, "deleted": deleted, "reactions": reactions, "named": answered, "events": events, "members": members, "whole": whole, "next": end + 1 if end < last else 0})

def history_row(chat_id, row):
	"""A message as a history answer carries it: as message_send broadcasts
	it, with its edit and its files."""
	attachments = attachment_list("chat/" + chat_id + "/" + row["id"], chat_id) or []
	return {
		"id": row["id"],
		"member": row["member"],
		"created": row["created"],
		"body": row["body"],
		"edited": row.get("edited") or 0,
		"formatted": 1 if row.get("formatted") else 0,
		"reply": row.get("reply"),
		"quote": message_quote_of(row),
		"thread": row.get("thread") or "",
		"attachments": [{"id": at["id"], "name": at["name"], "size": at["size"], "content_type": at.get("type", ""), "rank": at.get("rank", 0), "created": at.get("created", row["created"]), "caption": at.get("caption", ""), "description": at.get("description", "")} for at in attachments],
	}

# Live-update pushes. Every frame that follows a write - a message, its edit,
# deletion or reactions, a roster change, a rename, a receipt, a gap - goes out
# from chat_commit_hook, fired by name with the kind of change and the row it
# touched, and built there from the rows as they stand after the write. Only
# typing and a Matrix verification's progress, which no row holds, are written
# straight from their handlers. chat_websocket skips an empty key: older shared
# chats carry key='' and core rejects it, which would fail the whole commit
# hook or action.
def chat_websocket(key, payload):
	if key:
		mochi.websocket.write(key, payload)
	if payload.get("event") in LISTED:
		chats_changed()

# The user's own websocket key, which every page of chat the user has open
# listens on, apart from each chat's: what changes outside any one chat. Core
# keeps a user's connections apart from every other user's, so one constant
# names each user's own.
USER_KEY = "chat"

# The events on a chat's key that change how the user's chat list shows it:
# its name, its members, whether the user is still in it.
LISTED = ("rename", "leave", "member/add", "member/remove", "removed")

def chats_changed():
	"""Tell the user's open pages that their chat list changed - a chat came
	or went, or its name, members, status, order or unread count moved - so
	each reads the list again."""
	mochi.websocket.write(USER_KEY, {"event": "list"})

def chat_fire(table, kind, row_uid):
	"""Have chat_commit_hook tell the open pages of a write just made."""
	chat_ensure_commit_hook()
	mochi.db.commit.fire(table, kind, row_uid)

def chat_commit_hook(table, kind, row_uid):
	if not row_uid:
		return
	if table in ("members", "chats", "receipts", "gaps"):
		chat_commit_state(table, kind, row_uid)
		return
	# A messages row update is an own-message edit (local action or
	# received event), or an encrypted message whose keys came: push the new
	# body so open tabs replace it in place. The thread it is in goes with
	# it, so a page holding that thread open changes it there too.
	if table == "messages" and kind == "update":
		message = mochi.db.row("select * from messages where id=?", row_uid)
		if not message:
			return
		chat = mochi.db.row("select key from chats where id=?", message["chat"])
		if not chat:
			return
		# An encrypted message never edited is one whose keys came, with its
		# files perhaps: open tabs read it again.
		if message.get("encrypted") and not message.get("edited"):
			chat_websocket(chat["key"], {"event": "decrypted", "message": row_uid})
			return
		chat_websocket(chat["key"], {"event": "edit", "message": row_uid, "body": message["body"], "edited": message.get("edited", 0), "formatted": 1 if message.get("formatted") else 0, "warning": message.get("warning", "") or "", "thread": message.get("thread", "") or ""})
		return
	# A received message's quote, read after it was kept (schedule_quote).
	if table == "messages" and kind == "quote":
		message = mochi.db.row("select chat, quote, thread from messages where id=?", row_uid)
		chat = mochi.db.row("select key from chats where id=?", message["chat"]) if message else None
		if chat:
			chat_websocket(chat["key"], {"event": "quote", "message": row_uid, "quote": message_quote_of(message), "thread": message.get("thread", "") or ""})
		return
	if kind != "insert":
		return
	# A deletions row commit (local delete or replicated apply) tells every
	# host's open tabs to replace the message with a "deleted" placeholder.
	if table == "deletions":
		deletion = mochi.db.row("select * from deletions where message=?", row_uid)
		if not deletion:
			return
		chat = mochi.db.row("select key from chats where id=?", deletion["chat"])
		if not chat:
			return
		# The thread a deleted reply was in, and that thread as it now stands:
		# its root's bubble shows only the newest replies, so a page holding
		# the root, whether or not it holds the reply, takes the root's count
		# and newest replies from here.
		message = mochi.db.row("select thread from messages where id=?", deletion["message"])
		thread = (message or {}).get("thread", "") or ""
		payload = {"event": "delete", "message": deletion["message"], "thread": thread}
		if thread:
			payload["root"] = thread_summary(deletion["chat"], thread)
		chat_websocket(chat["key"], payload)
		return
	# A reactions row commit recomputes that message's authoritative counts
	# and pushes them to every member's tabs, with whose reaction changed and
	# what it now is: that member's other devices show it as theirs. row_uid
	# is "<message>/<member>" (passed by message_reaction_apply); a row
	# logged before the member was added names the message alone.
	if table == "reactions":
		message_id, _, member_id = row_uid.partition("/")
		message = mochi.db.row("select chat from messages where id=?", message_id)
		if not message:
			return
		chat = mochi.db.row("select key from chats where id=?", message["chat"])
		if not chat:
			return
		payload = {"event": "reaction", "message": message_id, "reactions": message_reaction_counts(message["chat"], message_id)}
		if member_id:
			mine = mochi.db.row("select reaction from reactions where chat=? and message=? and member=?", message["chat"], message_id, member_id)
			payload["member"] = member_id
			payload["reaction"] = mine["reaction"] if mine else None
		chat_websocket(chat["key"], payload)
		return
	if table != "messages":
		return
	message = mochi.db.row("select * from messages where id=?", row_uid)
	if not message:
		return
	chat = mochi.db.row("select key from chats where id=?", message["chat"])
	if not chat:
		return
	attachments = attachment_list("chat/" + message["chat"] + "/" + message["id"], message["chat"])
	payload = {
		"id": message["id"],
		"created": message["created"],
		"member": message["member"],
		"name": message["name"],
		"body": message["body"],
		"reply": message.get("reply"),
		"edited": message.get("edited", 0),
		"formatted": 1 if message.get("formatted") else 0,
		"attachments": attachments,
		"quote": message_quote_of(message),
		"thread": message.get("thread", ""),
		# A message whose keys have not come carries no text: the flag is what
		# shows it as one, where it would otherwise show as an empty bubble.
		"encrypted": message.get("encrypted", 0),
		# Read from a device the user distrusted, or one whose keys do not
		# match: shown with the warning.
		"warning": message.get("warning", "") or "",
	}
	# A reply carries its root's thread as it now stands, as the delete does.
	if message.get("thread", ""):
		payload["root"] = thread_summary(message["chat"], message["thread"])
	chat_websocket(chat["key"], payload)
	chats_changed()

def chat_commit_state(table, kind, row_uid):
	"""The frame for a change to a chat's roster, name, status, receipts or
	gaps. row_uid is the chat's id, and for a roster or receipt change the
	member's after a "/", for a gap the member's and the time after another;
	a member's id on another network may hold a "/" of its own, so the chat is
	read up to the first and the time from the last.
	members: insert (added), delete (removed), leave (left of their own will);
	chats: rename, removed (the user was removed); receipts: update;
	gaps: insert."""
	chat_id, _, member = row_uid.partition("/")
	chat = mochi.db.row("select key, name from chats where id=?", chat_id)
	if not chat:
		return
	if table == "members":
		if kind == "insert":
			row = mochi.db.row("select name from members where chat=? and member=?", chat_id, member)
			if row:
				chat_websocket(chat["key"], {"event": "member/add", "member": member, "name": row["name"]})
		elif kind == "delete":
			chat_websocket(chat["key"], {"event": "member/remove", "member": member})
		elif kind == "leave":
			chat_websocket(chat["key"], {"event": "leave", "member": member})
	elif table == "chats":
		if kind == "rename":
			chat_websocket(chat["key"], {"event": "rename", "name": chat["name"]})
		elif kind == "removed":
			chat_websocket(chat["key"], {"event": "removed"})
	elif table == "receipts":
		row = mochi.db.row("select delivered, displayed from receipts where chat=? and member=?", chat_id, member)
		if row:
			chat_websocket(chat["key"], {"event": "receipt", "member": member, "delivered": row["delivered"], "displayed": row["displayed"]})
	elif table == "gaps":
		member, _, created = member.rpartition("/")
		row = mochi.db.row("select name from members where chat=? and member=?", chat_id, member)
		if mochi.text.valid(created, "integer"):
			chat_websocket(chat["key"], {"event": "gap", "member": member, "name": row["name"] if row else "", "created": int(created)})

# --- Quotes -----------------------------------------------------------------
#
# A message's first link to a post on another network is quoted (the
# federation plan, phase 13): the server reads the post when the message is
# sent and keeps what the card shows with the message, as JSON in its quote
# column, so every member and every host sees the same quote.

# What a quote keeps of a post's text.
QUOTE_TEXT = 2000

def quote_link(body):
	"""The first web link in a message, which may be a post on another network."""
	for token in body.split():
		for prefix in ("https://", "http://"):
			at = token.find(prefix)
			if at >= 0:
				link = token[at:].rstrip(".,;:!?)]}>'\"")
				if "." in link[len(prefix):]:
					return link
	return None

def message_quote(body):
	"""The post on another network a message's first link names, or None."""
	link = quote_link(body)
	if not link:
		return None
	return quote_clean(mochi.url.quote(link))

# The quotes of received messages are read by one scheduled run at a time
# for the user (schedule_quote), from a queue: at most QUOTE_BATCH a run, and
# none begun once QUOTE_BUDGET seconds have gone, each read taking up to ten
# seconds. What is left is read by a run QUOTE_PAUSE seconds on, behind
# whatever else came due on the server meanwhile, and a run that never
# finishes is followed by one QUOTE_HOLD seconds after it began. At most
# QUOTE_SENDER messages of each member of a chat wait, and QUOTE_QUEUED in
# all, so a member sending links without end grows neither the queue nor the
# server's schedule: past a member's bound their oldest goes unquoted, and
# past the whole queue's the oldest of the member holding the most rows, in
# whatever chats, so one member, or one in many chats, filling the queue
# evicts only their own. A run takes the members in turn (quote_read), so
# one member's links to a host that hangs delay no other member's quotes
# behind every one of theirs.
QUOTE_BATCH = 20
QUOTE_BUDGET = 30
QUOTE_PAUSE = 10
QUOTE_HOLD = 300
QUOTE_SENDER = 20
QUOTE_QUEUED = 500

def quote_schedule(chat, member, id, body, formatted):
	"""Queue a message just received for a scheduled run to read its quote,
	where its text holds a link: a received message is kept on the worker
	every event of the user's chats arrives on, one at a time, and a host
	slow to answer would hold every other one behind it (schedule_quote).
	The link is read from the text as it goes out (message_outward), as
	quote_message reads it."""
	if not quote_link(message_outward(body, formatted)):
		return
	mochi.db.execute("insert or ignore into quotes ( message, chat, member, created ) values ( ?, ?, ?, ? )", id, chat, member, mochi.time.now())
	mochi.db.execute("delete from quotes where chat=? and member=? and message not in ( select message from quotes where chat=? and member=? order by created desc, rowid desc limit ? )", chat, member, chat, member, development("quote/sender", QUOTE_SENDER))
	counted = mochi.db.row("select count(*) as queued from quotes")
	for _ in range(counted["queued"] - development("quote/queued", QUOTE_QUEUED) if counted else 0):
		mochi.db.execute("delete from quotes where message=( select message from quotes where member=( select member from quotes group by member order by count(*) desc, min(created) limit 1 ) order by created, rowid limit 1 )")
	quote_run(development("quote/delay", 0))

def quote_run(delay):
	"""Have the scheduled run read the queued quotes in delay seconds, unless
	one is waiting already: one run at a time reads them all."""
	for scheduled in mochi.schedule.list():
		if scheduled.event == "schedule_quote":
			return
	mochi.schedule.after("schedule_quote", {}, delay)

def schedule_quote(e):
	"""Read the queued quotes (quote_read). A run due QUOTE_HOLD seconds on
	is held while this one lasts: a message queued meanwhile starts no second
	run beside it, and a run cut short is taken up again. What is queued once
	it is over is read by the next."""
	if e.source != "schedule":
		return
	hold = mochi.schedule.after("schedule_quote", {}, QUOTE_HOLD)
	quote_read()
	hold.cancel()
	if mochi.db.exists("select 1 from quotes"):
		quote_run(QUOTE_PAUSE)

def quote_read():
	"""Read the queued quotes until QUOTE_BATCH are read or QUOTE_BUDGET
	seconds have gone, the members in turn: each member's oldest, then each
	one's next, the oldest first within a turn. Each leaves the queue as it
	is taken, so a host that never answers is asked once."""
	started = mochi.time.now()
	for row in mochi.db.rows("select message from ( select message, created, rowid as position, row_number() over ( partition by member order by created, rowid ) as turn from quotes ) order by turn, created, position limit ?", development("quote/batch", QUOTE_BATCH)) or []:
		if mochi.time.now() - started >= QUOTE_BUDGET:
			return
		if mochi.db.execute("delete from quotes where message=?", row["message"]):
			quote_message(row["message"])

def quote_message(id):
	"""Read the quote of a received message at its first link, keep it with
	the message and show it to the open pages; nothing where the message has
	gone, has been deleted or has a quote already."""
	message = mochi.db.row("select body, quote, formatted from messages where id=?", id)
	if not message or message["quote"] or mochi.db.exists("select 1 from deletions where message=?", id):
		return
	quote = message_quote(message_outward(message["body"], message["formatted"]))
	if not quote:
		return
	if mochi.db.execute("update messages set quote=? where id=? and quote=''", json.encode(quote), id):
		chat_fire("messages", "quote", id)

def quote_web_link(value):
	"""A link kept only as a web one: a quote arrives from another server."""
	link = str(value or "")
	return link[:2048] if link.startswith("https://") or link.startswith("http://") else ""

def quote_clean(quote):
	"""A quote as it is kept and sent: known fields only, links web ones, the
	text cut; None where it is not a quote of a post."""
	if type(quote) != "dict":
		return None
	url = quote_web_link(quote.get("url"))
	text = text_cut(str(quote.get("text", "") or ""), QUOTE_TEXT)
	image = quote_web_link(quote.get("image"))
	if not url or not text and not image:
		return None
	created = quote.get("created", 0)
	clean = {
		"network": str(quote.get("network", "") or "")[:50],
		"url": url,
		"id": str(quote.get("id", "") or "")[:2048],
		"text": text,
		"image": image,
		"created": created if type(created) == "int" else 0,
	}
	author = quote.get("author")
	if type(author) == "dict":
		clean["author"] = {
			"id": str(author.get("id", "") or "")[:2048],
			"name": text_cut(str(author.get("name", "") or ""), 200),
			"address": text_cut(str(author.get("address", "") or ""), 300),
			"avatar": quote_web_link(author.get("avatar")),
			"url": quote_web_link(author.get("url")),
		}
	return clean

def message_quote_of(message):
	"""A stored message's quote, decoded for the client, or None."""
	raw = message.get("quote", "") if message else ""
	return json.decode(raw, None) if raw else None

# The pictures of a quote card - the quoted post's image and its author's
# avatar - are fetched by this server, never by a reader's browser: a page
# loading them from the post's host would tell that host who read the message
# and when. Core reads the post again and fetches only a picture the post
# itself names (mochi.url.picture), so a quote's picture needs no url grant and
# no stored address can point the fetch elsewhere. Each is fetched once, kept
# in the cache, and served from there by action_message_quote.
QUOTE_PICTURES = ("image", "avatar")

def quote_source(quote):
	"""The link a kept quote was read from, to read it again: a fediverse post
	by its object's id, which its own server serves, and a Bluesky post by its
	address on the app."""
	if quote.get("network") == "bluesky":
		return quote_web_link(quote.get("url"))
	return quote_web_link(quote.get("id")) or quote_web_link(quote.get("url"))

def action_message_quote(a):
	"""A picture of a message's quote card, for a member of its chat or one who
	left it, as the message's other assets are."""
	picture = a.input("picture")
	if picture not in QUOTE_PICTURES:
		a.error.label(404, "errors.unknown_asset")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return
	user = a.user.identity.id if a.user and a.user.identity else None
	failure = chat_read_check(chat, user)
	if failure:
		fail(a, failure)
		return
	message = mochi.db.row("select id, quote from messages where id=? and chat=?", a.input("message"), chat["id"])
	if not message or mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		a.error.label(404, "errors.message_not_found")
		return
	quote = message_quote_of(message) or {}
	author = quote.get("author") if type(quote.get("author")) == "dict" else {}
	link = quote_web_link(quote.get("image") if picture == "image" else author.get("avatar"))
	if not link:
		a.error.label(404, "errors.asset_unavailable", asset=picture)
		return
	# The picture's type is kept beside it, not inside it: core keeps an entry
	# as a file under its name, and a name below the picture's would need that
	# file to be a directory, so the type would never be kept.
	entry = "quote/" + message["id"] + "/" + picture
	kind = mochi.cache.read(entry + ".type", maximum=100)
	if kind and a.write.cache(entry, str(kind)):
		return
	source = quote_source(quote)
	if not source or not hasattr(mochi.url, "picture"):
		a.error.label(404, "errors.asset_unavailable", asset=picture)
		return
	answer = mochi.url.picture(source, picture)
	data = answer.get("body") if type(answer) == "dict" else None
	kind = attachment_sniff(data) if data else ""
	if not kind.startswith("image/") or kind == "image/svg+xml":
		a.error.label(404, "errors.asset_unavailable", asset=picture)
		return
	# The type is kept only once the picture is, so a type found is a picture
	# cached; a picture that could not be kept cannot be served.
	if mochi.cache.write(entry, data) == None or not a.write.cache(entry, kind):
		a.error.label(404, "errors.asset_unavailable", asset=picture)
		return
	mochi.cache.write(entry + ".type", kind)

# Lazy hook registration; the call to mochi.db.commit.hook needs a
# user/app context that's only present during a real request, not at
# module load. Re-registering on every call is a plain assignment on
# the AppVersion struct - cheap and idempotent at the framework level.
def chat_ensure_commit_hook():
	mochi.db.commit.hook("chat_commit_hook")

# Create database
def database_create():
	mochi.db.execute("create table if not exists chats ( id text not null primary key, name text not null, key text not null, updated integer not null, status text not null default 'active', synced integer not null default 0 )")
	mochi.db.execute("create index if not exists chats_updated on chats( updated )")

	mochi.db.execute("create table if not exists members ( chat references chats( id ), member text not null, name text not null default '', primary key ( chat, member ) )")
	mochi.db.execute("create index if not exists members_member on members( member )")

	mochi.db.execute("create table if not exists messages ( id text not null primary key, chat references chats( id ), member text not null, name text not null, body text not null, created integer not null, reply text references messages( id ), edited integer not null default 0, quote text not null default '' )")
	mochi.db.execute("create index if not exists messages_chat_created on messages( chat, created )")

	# Per-chat read watermark for the local account (read tracking / unread
	# badge). Local-only, not replicated — a per-device cursor.
	mochi.db.execute("create table if not exists chat_read ( chat text not null primary key references chats( id ), last_read integer not null default 0 )")

	# One reaction per member per message; counts are derived at read time
	# (count(*) group by reaction), never stored, so they converge under
	# multi-host without counter arithmetic.
	mochi.db.execute("create table if not exists reactions ( chat text not null, message text not null, member text not null, name text not null, reaction text not null, primary key ( chat, message, member ) )")

	# Append-only tombstones for "delete for everyone": a message is deleted iff a
	# row exists here. The body is blanked too, but the row is what survives an
	# out-of-order replay of the original (event_message checks it before storing).
	mochi.db.execute("create table if not exists deletions ( chat text not null, message text not null primary key, member text not null, created integer not null )")
	mochi.db.execute("create index if not exists deletions_chat on deletions( chat )")

	# Attachments now live in this database, owned by the shared library.
	attachment_schema_create()
	attachment_schema_kind()
	chat_schema_federation()
	chat_schema_linked()
	chat_schema_matrix()
	chat_schema_xmpp()
	chat_schema_encryption()
	chat_schema_names()
	chat_schema_warning()
	chat_schema_history()
	chat_schema_documents()
	chat_schema_spans()
	chat_schema_arrival()
	chat_schema_pair()
	chat_schema_events()
	chat_schema_starter()
	chat_schema_retry()
	chat_schema_quotes()
	chat_schema_formatted()
	chat_schema_plain()

def database_upgrade(version):
	if version == 2:
		# Own-message editing: last-edit timestamp, 0 = never edited.
		# Idempotent via the column check.
		columns = [c["name"] for c in mochi.db.table("messages")]
		if "edited" not in columns:
			mochi.db.execute("alter table messages add column edited integer not null default 0")
	if version == 3 or version == 4:
		# Drop the broadcast tables left behind when broadcast state moved to the
		# per-app system DB. Version 4 re-issues version 3; idempotent.
		for table in ["sequence", "log", "acknowledged", "received"]:
			mochi.db.execute("drop table if exists " + table)
	if version == 10:
		# The post on another network a message's first link quotes, kept as
		# JSON with the message (the federation plan, phase 13).
		if not any([c["name"] == "quote" for c in mochi.db.table("messages")]):
			mochi.db.execute("alter table messages add column quote text not null default ''")
	if version == 11:
		# Threads, receipts and conversations on another network's account
		# (the federation plan, phase 22).
		chat_schema_federation()
	if version == 12:
		# Conversations on linked accounts: rooms, encryption, a message's
		# further ids and other networks' presence (the federation plan,
		# phase 23).
		chat_schema_linked()
	if version == 13:
		# A reaction's id on Matrix, and the members a group's relaying
		# member carries from Matrix (the federation plan, phase 24).
		chat_schema_matrix()
	if version == 14:
		# A hosted XMPP account's archive and rooms (the federation plan,
		# phase 26).
		chat_schema_xmpp()
	if version == 15:
		# What a file sent to an encrypted XMPP conversation went as (the
		# federation plan, phase 27).
		chat_schema_encryption()
	if version == 16:
		# A group's name ordered by its own stamp and author, apart from the
		# activity the chat list sorts by.
		chat_schema_names()
	if version == 17:
		# Attachment rows name the kind of thing they belong to. Every chat
		# attachment is a message's, which the column's default already says.
		attachment_schema_kind()
	if version == 18:
		# The warning a Matrix message is read with: from a device the user
		# distrusted, or one whose keys do not match.
		chat_schema_warning()
	if version == 19:
		# What a span a member's stream lost is fetched again with: when
		# each member joined, what each sequence sent named, and the spans
		# that could not be fetched.
		chat_schema_history()
	if version == 20:
		# The attachment each document a file went as to the fediverse is.
		chat_schema_documents()
	if version == 21:
		# The lost spans still to be asked for, which a scheduled run asks
		# for rather than the gap handler.
		chat_schema_spans()
	if version == 22:
		# The order messages arrived here, which unread counts and the read
		# watermark go by, and the members pruned while their host was gone.
		# A message held already arrived in the order of its row, and a chat's
		# read watermark reaches every message stamped up to it.
		chat_schema_arrival()
		mochi.db.execute("update messages set arrival=rowid")
		mochi.db.execute("update chat_read set arrival=coalesce((select max(m.arrival) from messages m where m.chat=chat_read.chat and m.created<=chat_read.last_read), 0)")
	if version == 23:
		# Whether each chat is between two people, kept rather than counted:
		# a group left with two is a group still. One held with exactly two
		# Mochi members, no one relayed and no relay room, on no account, is
		# taken to be a pair; every other a group.
		chat_schema_pair()
		for row in mochi.db.rows("select c.id from chats c where c.relay='' and c.account='' and (select count(*) from members m where m.chat=c.id)=2 and not exists (select 1 from members m where m.chat=c.id and m.relay!='')") or []:
			members = mochi.db.rows("select member from members where chat=?", row["id"]) or []
			if not [m for m in members if not mochi.text.valid(m["member"], "entity")]:
				mochi.db.execute("update chats set pair=1 where id=?", row["id"])
	if version == 24:
		# Each sequence of the user's own stream that changed the chat's name
		# or roster keeps its event and what it carried, which a member that
		# lost it is answered with. One kept before names neither, and a span
		# holding it is answered as not whole.
		chat_schema_events()
	if version == 25:
		# Who started each conversation on an account, and when, which the
		# daily bound on conversations a person starts counts. One made
		# before names no one, so the bound counts from this step on.
		chat_schema_starter()
	if version == 26:
		# A lost span whose member cannot be reached waits and is asked
		# again, rather than being kept as a gap on the first failure.
		chat_schema_retry()
	if version == 27:
		# The received messages whose quotes are still to be read, which one
		# scheduled run at a time reads rather than a run for each message.
		chat_schema_quotes()
	if version == 28:
		# Whether a message was written in the web composer's formatting. Every
		# message held already was written before it, or came from another
		# network, and reads as plain text.
		chat_schema_formatted()
	if version == 29:
		# A formatted message's text as it is read, which search reads.
		chat_schema_plain()
	if version == 5 or version == 6 or version == 7:
		# Attachments move into this database, owned by the shared library: create the
		# table and copy rows out of core's store (bridge or export file). Versions 6
		# and 7 re-issue the step; idempotent.
		attachment_schema_create()
		attachment_migrate()
	if version == 8:
		# (chat, message) is a prefix of the reactions primary key, so the index
		# served no query and cost a second write per reaction.
		mochi.db.execute("drop index if exists reactions_message")
	if version == 9:
		# The quoted message is the wire key `reply`; the rows go out as read,
		# so the column carries that name. Idempotent via the column check.
		if "reply_to" in [c["name"] for c in mochi.db.table("messages")]:
			mochi.db.execute("alter table messages rename column reply_to to reply")

# Writes need membership plus an active chat; reads of a left/removed chat's
# history check membership OR status instead. The status test is what stops a
# removed member (event_removed keeps their row). One label for both refusals.
# chat_active also gates peer events: a departed chat still holds the other
# members' rows, so a stale-roster peer could otherwise rename it or change its
# membership.
def chat_active(chat):
	return chat and chat["status"] == "active"

# The live one-on-one chat between two members, or None. Active only: a chat we
# were removed from keeps both members rows, and matching it would hand back a
# tombstone that refuses writes. Newest first, since skipping tombstones allows
# a second chat for the same pair.
def chat_direct(first, second):
	rows = chat_pairs(first, second)
	return rows[0] if rows else None

def chat_pairs(member, other=None):
	"""The live chats between member and one other person, newest first, each
	with its id, name and the other person: active, made as a chat between two
	(pair), and still holding just those two. A group left with two members
	is still a group, and a chat member was removed from keeps both roster
	rows but refuses every write. With other, only the chats with them.
	action_create reuses the first (chat_direct) and New chat offers it
	(action_new), so the two cannot name different chats."""
	return mochi.db.rows("""
		select c.id, c.name, m2.member as other
		from chats c
		join members m1 on c.id = m1.chat
		join members m2 on c.id = m2.chat
		where m1.member = ? and """ + ("m2.member = ?" if other != None else "m2.member <> ?") + """ and c.status = 'active' and c.pair = 1
		and (select count(*) from members where chat = c.id) = 2
		order by c.updated desc
	""", member, other if other != None else member) or []

def chat_write_allowed(a, chat):
	failure = chat_write_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return False
	return True

def chat_write_check(chat, user_id):
	"""Why the user may not write to a conversation, or None."""
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], user_id):
		return (403, "errors.not_a_member_of_this_chat")
	if chat["status"] != "active":
		return (403, "errors.not_a_member_of_this_chat")
	return None

def chat_read_check(chat, user_id):
	"""Why the user may not read a conversation, or None: the rule every read
	applies - a member, or a conversation they left or were removed from,
	whose history stays theirs to read. A caller with no identity reads
	nothing."""
	if not user_id:
		return (403, "errors.not_a_member_of_this_chat")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], user_id) and chat["status"] not in ("left", "removed"):
		return (403, "errors.not_a_member_of_this_chat")
	return None

# fail answers a helper's refusal, (status, label[, arguments]), as an
# action's error.
def fail(a, failure):
	if len(failure) > 2:
		a.error.label(failure[0], failure[1], **failure[2])
	else:
		a.error.label(failure[0], failure[1])

# Only what the message list renders. The people service offers banner,
# favicon and information too, but proxying those here would widen what a
# chat URL discloses about its participants for no caller that wants them.
_PERSON_ASSETS = ("avatar", "style")

# A person's avatar or style, once the caller has been allowed to see it. A
# member on another network has no Mochi server to stream from: their avatar is
# where their network keeps it, which the lookup answers, and they have no style.
def person_asset(a, person, asset):
	if person and not mochi.text.valid(person, "entity") and not mochi.text.valid(person, "fingerprint"):
		if asset == "avatar" and hasattr(mochi.account, "picture"):
			person_picture(a, person)
			return None
		# A core from before mochi.account.picture: the browser is sent to the
		# address the person's server names.
		found = mochi.account.resolve(person) if asset == "avatar" else None
		avatar = quote_web_link(found.get("avatar")) if found else ""
		if avatar:
			a.header("Cache-Control", "private, max-age=300")
			a.redirect(avatar)
			return None
		a.error.label(404, "errors.asset_not_set", asset=asset, log=False)
		return None
	# attachment-ok: a wrapper; this gate checks each person_asset call for its own gate
	return asset_serve(a, person, "people", asset)

# How long a person's avatar fetched from their network is served from the
# cache before it is fetched again.
PERSON_PICTURE_AGE = 86400

# How long a failed fetch of a person's avatar keeps it from being fetched
# again: a copy already held is served meanwhile.
PERSON_PICTURE_FAILED = 3600

def person_picture(a, person):
	"""Serve the avatar of a person on another network, which this server
	fetches (mochi.account.picture) and keeps in the cache, as a quote card's
	pictures are: a reader's browser that loaded it from the person's server
	would tell that server who read the conversation and when. A copy older
	than PERSON_PICTURE_AGE is fetched again, and served still where the
	fetch fails. A fetch that failed is not tried again for
	PERSON_PICTURE_FAILED: each try is a lookup and a transfer of up to 4 MB.
	Only a signed-in caller's failure is kept, as in feeds and forums, where
	an anonymous request runs on the owner's storage under core's budget for
	strangers. The caller has authorised the request."""
	entry = "person/" + mochi.crypto.hash.sha256(person) + "/avatar"
	kind = mochi.cache.read(entry + ".type", maximum=100)
	age = mochi.cache.age(entry + ".type")
	if kind and age != None and age < PERSON_PICTURE_AGE and a.write.cache(entry, str(kind)):
		return
	failed = mochi.cache.age(entry + ".failed")
	if failed == None or failed >= PERSON_PICTURE_FAILED:
		answer = mochi.account.picture(person)
		fetched = person_picture_type(answer)
		if fetched and mochi.cache.write(entry, answer["body"]) != None:
			# The type is kept only once the picture is, so a type found is a
			# picture cached.
			mochi.cache.write(entry + ".type", fetched)
			kind = fetched
		elif a.user:
			mochi.cache.write(entry + ".failed", "")
	if kind and a.write.cache(entry, str(kind)):
		return
	a.error.label(404, "errors.asset_not_set", asset="avatar", log=False)

# person_picture_type(answer) -> string: the type a picture mochi.account.picture
# answered is kept and served as: the type core gives where it names an image
# other than SVG, which covers every raster type core reads, AVIF and HEIF
# among them; else what its bytes are; "" where there is no picture to serve.
def person_picture_type(answer):
	if type(answer) != "dict" or not answer.get("body"):
		return ""
	given = answer.get("type")
	if type(given) == "string" and len(given) <= 100 and given.startswith("image/") and given != "image/svg+xml":
		return given
	sniffed = attachment_sniff(answer["body"])
	if sniffed.startswith("image/") and sniffed != "image/svg+xml":
		return sniffed
	return ""

# Proxy a message sender's person asset. Not public: the caller must be able to
# read the chat, so a leaked URL cannot confirm a message exists. The web client
# appends the app token (authenticatedUrl) since cookies do not survive the
# shell's sandboxed iframe.
def action_message_asset(a):
	asset = a.input("asset")
	if asset not in _PERSON_ASSETS:
		a.error.label(404, "errors.unknown_asset")
		return

	chat = mochi.db.row("select id, status from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	# Same rule action_messages applies: a member, or a chat we left but can
	# still read back. Gated on a.user so an unauthenticated caller is refused
	# rather than resolved to some other user.
	user = a.user.identity.id if a.user and a.user.identity else None
	failure = chat_read_check(chat, user)
	if failure:
		fail(a, failure)
		return

	# Bind the message to the route chat so this can't be used to resolve a
	# message (and its author) in a chat the URL doesn't name.
	row = mochi.db.row("select member from messages where id=? and chat=?", a.input("message"), a.input("chat"))
	return person_asset(a, row["member"] if row else "", asset)

# Serves a person's avatar or style through THIS app, so the SPA never fetches
# /people/<id>/-/avatar itself. A cross-app image request carries Origin: null
# and no cookies inside the shell's sandboxed iframe, and the people route is
# public - so with no locally-known entity core resolves the owner to the first
# administrator, and the ADMIN's account performs the outbound stream for every
# avatar every chat user renders.
#
# The gate is what chat legitimately knows about a person: we share a chat with
# them, or they are a friend. Both are cheap and neither leaks a person the
# caller could not already name.
def action_person_asset(a):
	asset = a.input("asset")
	if asset not in _PERSON_ASSETS:
		a.error.label(404, "errors.unknown_asset")
		return

	person = a.input("person")
	user = a.user.identity.id if a.user and a.user.identity else None
	if not user:
		a.error.label(403, "errors.asset_unavailable", asset=asset)
		return

	shared = mochi.db.exists(
		"select 1 from members m1 join members m2 on m1.chat=m2.chat where m1.member=? and m2.member=?",
		user, person)
	if not shared and not mochi.service.call("friends", "get", user, person):
		a.error.label(403, "errors.asset_unavailable", asset=asset)
		return

	return person_asset(a, person, asset)

# Whom may start a chat with this user: friends only (default) or anyone.
_VALID_CHAT_POLICIES = ("friends", "anyone")

# Most members one chat may hold, including the creator. Enforced on every path
# that grows a roster: action_create, action_member_add, event_new,
# event_member_add.
_MEMBERS_MAXIMUM = 1000

# Chat ids bound into one "in (...)" when resolving the counterpart of each
# two-member chat. Well under any SQLite variable limit, and large enough that
# a normal account resolves its whole list in a single query.
_LIST_BATCH = 500

# Seconds between resync attempts per chat. Each call is a blocking remote
# request at a peer of the caller's choosing.
_RESYNC_AUTOMATIC = 60

# Bounds on non-friend probing in one create: a count and a time budget. An
# unreachable member costs seconds, so the time budget is the real protection;
# friends are never probed.
_PROBES_MAXIMUM = 100
_PROBES_BUDGET = 45

# Most attachments one forward may copy. Messages are already capped at 100 per
# forward; this bounds the per-attachment work that cap does not.
_FORWARD_ATTACHMENTS_MAXIMUM = 100

# Preferences: the incoming chat policy, and the three sharing switches -
# presence and last seen, read receipts, typing - each on until turned off
# (the federation plan, phase 22).
def action_preferences_get(a):
	data = {"policy": a.user.preference.get("chat_policy") or "friends"}
	for name in SWITCHES:
		data[name] = chat_switch(a.user.preference, name)
	return {"data": data}

def action_preferences_set(a):
	policy = a.input("policy")
	if policy != None:
		policy = policy.strip()
		if policy not in _VALID_CHAT_POLICIES:
			a.error.label(400, "errors.invalid_chat_policy")
			return
	switches = {}
	for name in SWITCHES:
		value = a.input(name)
		if value == None:
			continue
		if value not in ("true", "false", "1", "0"):
			a.error.label(400, "errors.invalid_preference")
			return
		switches[name] = "1" if value in ("true", "1") else "0"
	if policy != None:
		a.user.preference.set("chat_policy", policy)
	shared = chat_switch(a.user.preference, "presence")
	for name in switches:
		a.user.preference.set("chat_" + name, switches[name])
	# The linked accounts show the user's presence as the switch now says.
	if "presence" in switches and (switches["presence"] != "0") != shared:
		linked_presence_share(a.user, switches["presence"] != "0")
	return {"data": {}}

# Search the directory for person entities, for the new-chat picker: with
# chat_policy a non-friend may be addressed too (the accept/query probe at
# create decides whether they allow it). Matches by name, entity id, or
# fingerprint - the same forms the people app's search accepts.
def action_person_search(a):
	search = a.input("search", "").strip()
	if not search or len(search) > 200:
		return {"data": {"results": []}}
	results = []
	if mochi.text.valid(search, "entity"):
		entry = mochi.directory.get(search)
		if entry and entry.get("class") == "person":
			results.append(entry)
	fingerprint = search.replace("-", "")
	if mochi.text.valid(fingerprint, "fingerprint"):
		for entry in mochi.directory.search("person", "", False, fingerprint=fingerprint):
			if not [r for r in results if r.get("id") == entry.get("id")]:
				results.append(entry)
	for entry in mochi.directory.search("person", search, False):
		if not [r for r in results if r.get("id") == entry.get("id")]:
			results.append(entry)
	found = [{"id": r.get("id"), "name": r.get("name"), "fingerprint": r.get("fingerprint", "")} for r in results[:20]]
	return {"data": {"results": found}}

# May `user` start a chat with `member`? Friends always may; a non-friend's own
# server answers from their chat_policy (accept/query), so create fails loudly
# instead of event_new dropping it silently (#206). Returns {"name": ...} or
# {"error": label, "status": code}: 403 where their policy refuses, so the
# clients can offer a friend request, and 400 where their server did not answer.
def chat_member_allowed(user, member_id):
	friend = mochi.service.call("friends", "get", user, member_id)
	if friend:
		# No network cost, so callers metering probes don't count this one.
		return {"name": friend["name"], "probed": False}
	response = mochi.remote.request(member_id, "chat", "accept/query", {})
	# A transport failure is not a refusal: mochi.remote.request reports
	# it as {"error": ..., "code": ...}, never None, so an "error" key
	# means the member's server could not be reached or did not answer -
	# distinct from an explicit {"accept": False} policy refusal.
	# An answer that is not a dict is no answer the member's server could give.
	if type(response) != "dict" or response.get("error"):
		return {"error": "errors.member_unreachable", "status": 400}
	answered = response.get("name", "")
	if response.get("accept") and type(answered) == "string" and mochi.text.valid(answered, "display"):
		return {"name": answered, "probed": True}
	return {"error": "errors.does_not_accept_chats", "status": 403}

# Create new chat
def action_create(a):
	name = a.input("name")
	# A conversation on one of the user's accounts on another network, with
	# people there by their addresses (phase 22).
	identifier = a.input("account", "") or ""
	if identifier:
		addresses = [x.strip() for x in (a.input("members") or "").split(",") if x.strip()]
		found = [x for x in chat_accounts() if x["id"] == identifier]
		if found and found[0]["network"] != "fediverse":
			return chat_create_linked(a, found[0], name or "", addresses)
		return chat_create_remote(a, identifier, name or "", addresses)
	# "display", the rule every member's server receives the name under
	# (event_new): a name it would drop is refused here, where the user sees
	# why, not created for the creator alone.
	if not mochi.text.valid(name, "display"):
		a.error.label(400, "errors.invalid_chat_name")
		return

	# Build prospective member list. Each name goes as every member's server
	# takes it (member_label).
	prospective_members = [{"id": a.user.identity.id, "name": member_label(a.user.identity.id, a.user.identity.name)}]
	
	# Deduplicate and cap the requested ids before probing: each id costs a round
	# trip and a delivery, and a repeated id breaks the one-on-one detection below
	# (len == 2).
	member_ids = []
	# People from Matrix or XMPP, by their addresses: they join the group
	# through this member's server, which relays them (bridge_add). A chat
	# between two takes no one else, so this is how one with someone from
	# another network grows into a group (action_member_add).
	outside = []
	members_str = a.input("members")
	if members_str:
		for member_id in members_str.split(","):
			if member_id == a.user.identity.id:
				continue
			person = bridge_person(member_id)
			if person:
				if person not in outside:
					outside.append(person)
				continue
			if not mochi.text.valid(member_id, "entity"):
				a.error.label(400, "errors.invalid_member_id")
				return
			if member_id not in member_ids:
				member_ids.append(member_id)

	if len(member_ids) + len(outside) + 1 > _MEMBERS_MAXIMUM:
		a.error.label(400, "errors.too_many_members", maximum=_MEMBERS_MAXIMUM)
		return
	# A group is relayed to one network, which this server must host: refused
	# here, before the group is made, rather than by bridge_add after.
	if outside:
		if not member_ids:
			a.error.label(400, "errors.invalid_member_id")
			return
		network = bridge_network(outside[0])
		if [p for p in outside if bridge_network(p) != network]:
			a.error.label(400, "errors.bridge_network")
			return
		if not mochi.bridge.available(network=network):
			a.error.label(400, "errors.bridge_xmpp_unavailable" if network == "xmpp" else "errors.bridge_unavailable")
			return

	# Bound probing by count AND elapsed time: an unreachable stranger blocks up to
	# remote_address_wait (5s in core), so a run of them would exhaust the
	# request's compute limit mid-loop. Friends resolve locally and cost nothing.
	probes = 0
	started = mochi.time.now()
	for member_id in member_ids:
		if probes >= _PROBES_MAXIMUM or (probes and mochi.time.now() - started >= _PROBES_BUDGET):
			a.error.label(400, "errors.too_many_to_check", maximum=_PROBES_MAXIMUM)
			return

		# Friends may always be added; a non-friend only if their
		# chat_policy allows (verified by probing their server), so the
		# creation fails loudly here instead of the recipient's
		# event_new dropping it silently (#206).
		member = chat_member_allowed(a.user.identity.id, member_id)
		if member.get("error"):
			a.error.label(member["status"], member["error"])
			return
		if member.get("probed"):
			probes += 1

		prospective_members.append({"id": member_id, "name": member_label(member_id, member["name"])})

	# Check for existing 1-on-1 chat
	if len(prospective_members) == 2 and not outside:
		other_member = prospective_members[1]
		existing_chat = chat_direct(a.user.identity.id, other_member["id"])
		if existing_chat:
			return {
				"data": {"id": existing_chat["id"], "name": existing_chat["name"], "members": prospective_members}
			}

	# Between two people, or a group (chat_pair): kept, and sent with the
	# roster so every member's server holds the same.
	pair = len(prospective_members) == 2 and not outside
	chat = mochi.uid()
	mochi.db.execute("replace into chats ( id, name, key, updated, pair ) values ( ?, ?, ?, ?, ? )", chat, name, mochi.random.alphanumeric(16), mochi.time.now(), 1 if pair else 0)

	for member in prospective_members:
		mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name", chat, member["id"], member["name"])
		if member["id"] != a.user.identity.id:
			chat_name_for_member = name
			if pair:
				chat_name_for_member = prospective_members[0]["name"]
			mochi.message.send({"from": a.user.identity.id, "to": member["id"], "service": "chat", "event": "new"}, {"id": chat, "name": chat_name_for_member, "pair": pair}, prospective_members)
	chats_changed()

	# Then each person from another network, seated in the room made for the
	# group; one that cannot be found there leaves the group made without
	# them, and says so.
	for person in outside:
		if not bridge_add(a, mochi.db.row("select * from chats where id=?", chat), person):
			return

	return {
		"data": {"id": chat, "name": name, "members": prospective_members}
	}

# List chats
def action_list(a):
	identity = a.user.identity.id
	# Unread is what arrived here after the last message read, in the order
	# messages arrived (arrival), whatever their senders' clocks said.
	chats = mochi.db.rows("""
		select c.*,
			(select count(*) from members where chat=c.id) as members,
			(select count(*) from messages msg
			 where msg.chat=c.id
			   and msg.arrival > coalesce((select arrival from chat_read where chat=c.id), 0)
			   and msg.member!=?
			   and msg.id not in (select message from deletions where chat=c.id)) as unread
		from chats c
		left join members m on m.chat=c.id and m.member=?
		where (m.member is not null or c.status in ('left', 'removed'))
		order by c.updated desc
	""", identity, identity)
	# One query per batch of two-member chats rather than one per chat; batched so
	# an unbounded list cannot hit SQLite's variable limit.
	pair_ids = [chat["id"] for chat in chats if chat.get("members") == 2]
	others = {}
	for start in range(0, len(pair_ids), _LIST_BATCH):
		batch = pair_ids[start:start + _LIST_BATCH]
		places = ", ".join(["?" for _ in batch])
		for row in mochi.db.rows(
			"select chat, member from members where member<>? and chat in (" + places + ")",
			identity, *batch
		) or []:
			others[row["chat"]] = row["member"]

	accounts = {}
	if any([chat.get("account") for chat in chats]):
		accounts = {account["id"]: account for account in chat_accounts()}
	for chat in chats:
		if chat.get("status") != "active":
			chat["unread"] = 0
		if chat.get("members") == 2 and chat["id"] in others:
			chat["other"] = others[chat["id"]]
		if chat.get("account"):
			account = accounts.get(chat["account"], {})
			chat["address"] = account.get("identifier", "")
			chat["network"] = account.get("network", "")
	return {"data": chats}

# Enter details of new chat
def action_new(a):
	friends = mochi.service.call("friends", "list", a.user.identity.id) or []

	# The live chat between two per counterpart, by chat_direct's rule, so a
	# friend left alone with the user in a former group can still be started
	# a chat with. Newest first, so the first row per counterpart wins.
	existing_chats = {}
	for row in chat_pairs(a.user.identity.id):
		if row["other"] not in existing_chats:
			existing_chats[row["other"]] = row["id"]

	for friend in friends:
		if friend["id"] in existing_chats:
			friend["chat"] = existing_chats[friend["id"]]

	return {
		"data": {"name": a.user.identity.name, "friends": friends, "accounts": [account_entry(account) for account in chat_accounts()], "offered": networks_offered(["fediverse", "matrix", "xmpp"])}
	}

# Attachment routes (bytes, thumbnail, preview). attachment_serve performs no
# access check: serve_attachment is the gate (same rule as action_messages) and
# binds the attachment to this chat via its "chat/<chat>/<message>" object
# prefix.
def action_attachment(a):
	serve_attachment(a, "")

def action_attachment_thumbnail(a):
	serve_attachment(a, "thumbnail")

def action_attachment_preview(a):
	serve_attachment(a, "preview")

def serve_attachment(a, variant):
	attachment = a.input("id")
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return
	# The library serves the bytes with no access check of its own. Membership
	# was checked above; the binding runs in the member predicate: the
	# attachment's object is "chat/<chat_id>/<message_id>", so a prefix check
	# binds it to this chat and blocks fetching another chat's file by id.
	# Every chat attachment is a message's, filed as an object's.
	prefix = "chat/" + chat["id"] + "/"
	attachment_serve(a, attachment, chat["id"], variant=variant,
		member=lambda object, kind: kind == "object" and object.startswith(prefix))

# P2P byte-pull responder: a member on another host stores the metadata and
# pulls bytes from the sender on demand. The chat id comes from the attachment's
# object; the requester must be a current member and the object prefix binds the
# attachment to that chat.
def event_attachment_fetch(e):
	# content_text, not e.content: a non-string aborts the handler at .split,
	# and this is a peer-supplied field on an unauthenticated path.
	object = content_text(e, "object", "")
	parts = object.split("/")
	chat_id = parts[1] if len(parts) >= 2 and parts[0] == "chat" else ""
	prefix = "chat/" + chat_id + "/"
	attachment_respond(e, chat_id,
		lambda sender, container: bool(container) and mochi.db.exists("select 1 from members where chat=? and member=?", container, sender),
		member=lambda object, kind: kind == "object" and object.startswith(prefix))

# Get messages for a chat with cursor-based pagination
def action_messages(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	# Allow viewing if member OR if chat is marked as left
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return

	# Pagination parameters
	limit = 30
	limit_str = a.input("limit")
	if limit_str and mochi.text.valid(limit_str, "natural"):
		limit = min(int(limit_str), 100)

	# Keyset cursor on (created desc, id desc), carried as one opaque
	# "<created>:<id>" string: `created` is whole seconds, so the id (UUIDv7,
	# time-ordered) breaks ties that would otherwise duplicate or stall pages.
	# A cursor that does not parse serves the first page.
	before = None
	before_id = None
	cursor = a.input("cursor", "")
	if cursor and ":" in cursor:
		stamp, _, boundary = cursor.partition(":")
		# "integer" (<=12 digits), NOT "natural": the natural pattern caps at 9
		# digits, and unix timestamps have been 10 since 2001 - so a timestamp
		# cursor never validated and pagination silently served the first page
		# again.
		if mochi.text.valid(stamp, "integer") and mochi.text.valid(boundary, "id"):
			before = int(stamp)
			before_id = boundary

	# The conversation's own messages, or a thread's replies (phase 22).
	thread = a.input("thread", "") or ""
	if thread and not mochi.text.valid(thread, "id"):
		a.error.label(400, "errors.invalid_message")
		return

	# Fetch one extra (limit + 1) to detect whether older messages remain.
	if before:
		messages = mochi.db.rows("select * from messages where chat=? and thread=? and ( created<? or ( created=? and id<? ) ) order by created desc, id desc limit ?", chat["id"], thread, before, before, before_id, limit + 1)
	else:
		messages = mochi.db.rows("select * from messages where chat=? and thread=? order by created desc, id desc limit ?", chat["id"], thread, limit + 1)

	# Check if there are more (older) messages
	has_more = len(messages) > limit
	if has_more:
		messages = messages[:limit]

	# Reverse to chronological order (oldest first) for display
	messages = list(reversed(messages))

	# Cursor for the next (older) page is the oldest message we kept: its
	# timestamp and id, so the next request resumes inside a same-second run.
	cursor = None
	if has_more and len(messages) > 0:
		cursor = str(messages[0]["created"]) + ":" + messages[0]["id"]

	messages_present(chat["id"], messages, a.user.identity.id, not thread)

	data = {
		"messages": messages,
		"more": has_more,
		"cursor": cursor,
		"receipts": chat_receipts(chat, a.user.identity.id),
		"gaps": [] if thread else chat_gaps(chat["id"], messages[0]["created"] if has_more and messages else 0, before),
	}
	# A thread's first page carries the message it is a thread of, shown as
	# the timeline shows it, so a page holding the thread alone need not look
	# through the conversation for it: of this chat, and on its main timeline,
	# as a thread's root is; a deleted one comes as deleted, since its thread
	# is still read. None where the conversation holds no such message.
	if thread and not before:
		root = mochi.db.row("select * from messages where id=? and chat=? and thread=''", thread, chat["id"])
		if root:
			messages_present(chat["id"], [root], a.user.identity.id, True)
		data["root"] = root
	return {"data": data}

def messages_present(chat_id, messages, viewer, counts=True):
	"""Make rows of messages what a client shows, wherever it is sent them -
	a page of the timeline or of a thread, or a search's thread roots: a
	deleted message's body, reply, files, quote and reactions blanked; each
	other's files, quote, reaction counts and the viewer's own reaction; and,
	with counts, how many replies each has in its thread and the latest, a
	deleted message's too, whose thread stays to be read. The plain text
	search reads is not sent: a client has the body it came from."""
	deleted_ids = messages_deleted_set(chat_id, [m["id"] for m in messages])
	attachments = attachment_list_many(["chat/" + chat_id + "/" + m["id"] for m in messages if m["id"] not in deleted_ids], chat_id)
	for m in messages:
		m.pop("plain", None)
		if m["id"] in deleted_ids:
			m["deleted"] = True
			m["body"] = ""
			m["reply"] = None
			m["attachments"] = []
			m["quote"] = None
		else:
			m["deleted"] = False
			m["attachments"] = attachments.get("chat/" + chat_id + "/" + m["id"], [])
			m["quote"] = message_quote_of(m)

	# Reaction counts + the viewer's own reaction, for non-deleted messages.
	messages_attach_reactions(chat_id, [m for m in messages if not m["deleted"]], viewer)
	for m in messages:
		if m["deleted"]:
			m["reactions"] = {}
			m["reaction"] = None

	if counts:
		found = thread_counts(chat_id, [m["id"] for m in messages])
		for m in messages:
			m["replies"] = found.get(m["id"], {}).get("replies", 0)
			m["latest"] = found.get(m["id"], {}).get("latest", 0)
			m["answers"] = found.get(m["id"], {}).get("answers", [])

def chat_gaps(chat_id, lower, upper):
	"""The spans of members' streams that could not be fetched, found at or
	after lower and before upper (None for no bound): the times a page of
	messages covers, so each shows once among them."""
	if upper:
		rows = mochi.db.rows("select member, created from gaps where chat=? and created>=? and created<? order by created", chat_id, lower, upper) or []
	else:
		rows = mochi.db.rows("select member, created from gaps where chat=? and created>=? order by created", chat_id, lower) or []
	names = {}
	for r in mochi.db.rows("select member, name from members where chat=?", chat_id) or []:
		names[r["member"]] = r["name"]
	return [{"member": r["member"], "name": names.get(r["member"], ""), "created": r["created"]} for r in rows]

# The longest a message may be, in code points, as every client counts it. In
# a formatted message a backslash and a character it may keep literal count
# once (message_escapes), so a plain message edited in the web composer, which
# writes its literal markers escaped, is no longer for it. They count once
# inside code too, where both are shown: such a message may show more than
# the limit, up to the four bytes a code point at most takes for each the
# limit allows (message_long).
MESSAGE_LIMIT = 10000

def message_long(body, formatted=False):
	"""Whether body is longer than a message may be. A code point is one to
	four bytes, and an escape is two bytes counted as one, so only a body
	between the limit and four times it in bytes is counted."""
	if len(body) <= MESSAGE_LIMIT:
		return False
	if len(body) > 4 * MESSAGE_LIMIT:
		return True
	length = len(list(body.codepoints()))
	if formatted:
		length -= message_escapes(body)
	return length > MESSAGE_LIMIT

def message_escapes(body):
	"""How many escapes a formatted body holds, as the web composer counts
	them (limits.ts messageLength): a backslash and the PLAIN_ESCAPABLE
	character after it, read from the start, so of two backslashes the second
	is the first's character."""
	pieces = body.split("\\")
	escapes = 0
	taken = False
	for k in range(1, len(pieces)):
		if taken:
			taken = False
			continue
		after = pieces[k]
		if after:
			if after[0] in PLAIN_ESCAPABLE:
				escapes += 1
		elif k + 1 < len(pieces):
			escapes += 1
			taken = True
	return escapes

def message_cut(body):
	"""body cut to the longest a message may be, between code points."""
	if not message_long(body):
		return body
	return text_cut(body, MESSAGE_LIMIT)

def text_cut(text, length):
	"""text cut to at most length characters, never inside one. A Starlark
	slice counts bytes, and in any script but Latin ends inside a character:
	the text then holds invalid UTF-8, shown as a replacement mark, and a frame
	carrying it is refused whole by every receiver's decoder. A core before
	mochi.text.cut takes the first length code points, which lie within the
	first four times as many bytes."""
	if hasattr(mochi.text, "cut"):
		return mochi.text.cut(text, length)
	return "".join(list(text[:4 * length].codepoints())[:length])

# How far ahead of this server's clock a member's message may be stamped. A
# server's clock is kept within seconds; one minutes ahead is wrong, and its
# stamps would file its messages below every later one for as long.
FUTURE = 600

def message_arrival(chat_id):
	"""The place of a message that arrives now in the order its chat's
	messages arrived here, which unread counts go by: the sender's stamp is
	their clock's word, and a message late on its way, or stamped ahead, would
	otherwise be read or unread by what that clock said."""
	row = mochi.db.row("select max(arrival) as arrival from messages where chat=?", chat_id)
	return ((row["arrival"] if row else 0) or 0) + 1

# The most of a message's text its notification quotes.
EXCERPT = 80

def mention_plain(text):
	"""A message's text with each mention as the clients show it, @Name, not
	as it travels, @[Name]: the name runs to the first `]` not escaped, a
	backslash or `]` within it travelling with a backslash before it. A token
	from before the escapes, holding neither, reads as it did."""
	out = []
	rest = text
	for _ in range(len(text)):
		at = rest.find("@[")
		if at < 0:
			break
		name = []
		end = -1
		i = at + 2
		for _ in range(len(rest)):
			if i >= len(rest):
				break
			c = rest[i]
			if c == "\\" and i + 1 < len(rest) and rest[i + 1] in ("\\", "]"):
				name.append(rest[i + 1])
				i += 2
			elif c == "]":
				end = i
				break
			else:
				name.append(c)
				i += 1
		if end < 0:
			break
		if end == at + 2:
			out.append(rest[:end + 1])
		else:
			out.append(rest[:at] + "@" + "".join(name))
		rest = rest[end + 1:]
	out.append(rest)
	return "".join(out)

def message_excerpt(body, formatted=False, plain=None):
	"""What a message's notification quotes of its text: its formatting taken
	out where it has any (plain, where the caller has read it already), its
	mentions as names, cut to EXCERPT characters."""
	text = plain if formatted and plain else message_outward(body.strip(), formatted)
	return text_cut(mention_plain(text.strip()), EXCERPT)

# --- Plain text ---
#
# A message written in the web composer (messages.formatted) carries the
# Markdown subset lib/web's text-format.ts reads: **bold**, __bold__, *italic*,
# _italic_, ~~struck~~, `code`, fenced code blocks, > quotes, lists and
# [links](url). The web shows it formatted; notifications and every other
# network take plain text, so it goes there with its markers taken out by the
# same rules the web reads them by. A marker text-format.ts leaves as text
# stays text here too, so the two are kept in step.

# How deep quotes and spans nest before the rest is left as written, as
# text-format.ts's MAX_DEPTH bounds it.
PLAIN_DEPTH = 8

# The characters a backslash escapes, as text-format.ts's ESCAPABLE.
PLAIN_ESCAPABLE = "\\`*_~[]()>#+-.!|{}@"

def message_outward(body, formatted):
	"""A message's text as it goes anywhere that shows no formatting: plain
	where the web composer formatted it, as written otherwise, so a * or _ in
	a message from before formatting, or from a client or network with none,
	goes as it was typed."""
	if formatted and body:
		return text_plain(body)
	return body

def message_plain(body, formatted):
	"""What search reads of a message, kept in its plain column: a formatted
	message's text as it is read, its markers and escapes taken away, so a
	search finds what the reader sees; "" for a plain message, which search
	reads as written."""
	if formatted:
		return message_outward(body, formatted)
	return ""

def message_returned(body, sent, network):
	"""Whether text a network gives back is the user's own message as it
	went out (sent, message_outward), aside from the space a network trims
	at either end, and on Mastodon the lines its paragraphs leave out: a
	blank line comes back as one line break."""
	if network == "mastodon":
		return message_folded(body) == message_folded(sent)
	return body.strip() == sent.strip()

def message_folded(text):
	"""Text's lines with no space at either end, those holding only space
	left out."""
	return "\n".join([line.strip() for line in text.split("\n") if line.strip()])

def message_formatted(message_id):
	"""Whether a message held here was written in the web composer's
	formatting."""
	row = mochi.db.row("select formatted from messages where id=?", message_id)
	return bool(row and row["formatted"])

def input_formatted(a):
	"""Whether a send or edit says its text is in the web composer's
	formatting: True or False where it says, None where it does not."""
	value = a.input("formatted")
	if value == None or value == "":
		return None
	return str(value) in ("true", "True", "1")

def text_plain(text):
	"""Formatted text as plain text. **x**, __x__, *x*, _x_ and ~~x~~ become x;
	inline code and a code block become their text; a quote's "> " goes;
	[text](url) becomes "text (url)", or the address alone where the text is
	the address; a list keeps its markers as written; a backslash before a
	marker goes. An @[Name] mention stays whole, for mention_plain."""
	lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
	return "\n".join(plain_blocks(lines, 0))

def plain_indent(line):
	"""How many spaces a line starts with, or -1 past the three a block
	marker may sit behind."""
	count = len(line) - len(line.lstrip(" "))
	return count if count <= 3 else -1

def plain_space(char):
	"""Whether a code point is space as the web's formatting reads it, by
	JavaScript's \\s: U+FEFF is, U+0085 is not, the other way about from
	Starlark's isspace."""
	if char == "\ufeff":
		return True
	return char != "\u0085" and char.isspace()

def plain_blank(text):
	"""Whether text is nothing but space, as plain_space reads it."""
	for char in text.codepoints():
		if not plain_space(char):
			return False
	return True

def plain_fence(line):
	"""Whether a line opens a code block: ``` with no backtick after it."""
	indent = plain_indent(line)
	return indent >= 0 and line[indent:].startswith("```") and "`" not in line[indent + 3:]

def plain_closes(line):
	"""Whether a line closes a code block: ``` with nothing but space after."""
	indent = plain_indent(line)
	return indent >= 0 and line[indent:].startswith("```") and plain_blank(line[indent + 3:])

def plain_quote(line):
	"""A quote line's text after its "> ", or None where the line is not one:
	a ">" followed by text with no space between, such as >_<, is text."""
	indent = plain_indent(line)
	if indent < 0 or not line[indent:].startswith(">"):
		return None
	rest = line[indent + 1:]
	if not rest:
		return ""
	if rest.startswith(" "):
		return rest[1:]
	return None

def plain_item(line):
	"""A list line as (its marker with the spaces around it, as written, and
	its text), or None where the line is not one: -, * or +, or up to nine
	digits and . or ), then spaces, then text."""
	indent = plain_indent(line)
	if indent < 0:
		return None
	rest = line[indent:]
	marker = 0
	if rest[:1] in ("-", "*", "+"):
		marker = 1
	else:
		digits = len(rest) - len(rest.lstrip("0123456789"))
		if digits < 1 or digits > 9 or rest[digits:digits + 1] not in (".", ")"):
			return None
		marker = digits + 1
	after = rest[marker:]
	text = after.lstrip(" ")
	if len(text) == len(after) or not text:
		return None
	for first in text.codepoints():
		if plain_space(first):
			return None
		break
	return (line[:len(line) - len(text)], text)

def plain_blocks(lines, depth):
	"""Lines as plain text: a code block's lines as they are, quotes
	unwrapped, list markers kept, and the text of each paragraph and item
	unformatted. A fence that never closes is text."""
	out = []
	paragraph = []
	# The lines a fence can close at, in order, and the first of them past
	# the line being read: each fence finds its closer without scanning every
	# later line, which for a body of thousands of fence lines took seconds.
	closers = [j for j in range(len(lines)) if plain_closes(lines[j])]
	after = 0
	i = 0
	for _ in range(len(lines) + 1):
		if i >= len(lines):
			break
		line = lines[i]

		if plain_fence(line):
			for _ in range(len(closers)):
				if after >= len(closers) or closers[after] > i:
					break
				after += 1
			close = closers[after] if after < len(closers) else -1
			if close >= 0:
				if paragraph:
					out.append(plain_inline("\n".join(paragraph), depth))
					paragraph = []
				out.extend(lines[i + 1:close])
				i = close + 1
				continue

		if depth < PLAIN_DEPTH and plain_quote(line) != None:
			if paragraph:
				out.append(plain_inline("\n".join(paragraph), depth))
				paragraph = []
			quoted = []
			for j in range(i, len(lines)):
				inner = plain_quote(lines[j])
				if inner == None:
					break
				quoted.append(inner)
			i += len(quoted)
			out.extend(plain_blocks(quoted, depth + 1))
			continue

		item = plain_item(line)
		if item:
			if paragraph:
				out.append(plain_inline("\n".join(paragraph), depth))
				paragraph = []
			out.append(item[0] + plain_inline(item[1], depth))
			i += 1
			continue

		paragraph.append(line)
		i += 1
	if paragraph:
		out.append(plain_inline("\n".join(paragraph), depth))
	return out

def plain_inline(source, depth):
	"""A paragraph or list item's text with its spans unwrapped. Read by code
	point, so a word is told from what is not one in any script."""
	return plain_spans(list(source.codepoints()), depth)

def plain_at(c, i, marker):
	"""Whether the code points c hold marker at i."""
	if i + len(marker) > len(c):
		return False
	for k in range(len(marker)):
		if c[i + k] != marker[k]:
			return False
	return True

def plain_run(c, start, char):
	"""How many of char run from start."""
	end = start
	for _ in range(len(c)):
		if end >= len(c) or c[end] != char:
			break
		end += 1
	return end - start

def plain_spans(c, depth):
	"""text-format.ts's parseInline over code points c, answering the text
	alone. What has been read once and is asked again is kept for this text
	(memo): each opener would otherwise read on to the end of the text, and a
	text of ten thousand [ or @[ took longer than a handler may run."""
	out = []
	memo = {"code": {}, "mention": {}, "brackets": None, "ticks": None, "unclosed": {}}
	n = len(c)
	i = 0
	for _ in range(n + 1):
		if i >= n:
			break
		char = c[i]

		if char == "\\" and i + 1 < n and c[i + 1] in PLAIN_ESCAPABLE:
			out.append(c[i + 1])
			i += 2
			continue

		if char == "`":
			span = plain_code(c, i, memo)
			if span:
				out.append(span[0])
				i = span[1]
			else:
				# An unmatched run of backticks is text, whole.
				run = plain_run(c, i, "`")
				out.append("".join(c[i:i + run]))
				i += run
			continue

		if char == "@":
			end = plain_mention(c, i, memo)
			if end > 0:
				out.append("".join(c[i:end]))
				i = end
				continue

		if char == "[":
			link = plain_link(c, i, memo)
			if link:
				label = plain_spans(link[0], depth + 1) if depth < PLAIN_DEPTH else "".join(link[0])
				out.append(link[1] if label == link[1] else label + " (" + link[1] + ")")
				i = link[2]
				continue

		if depth < PLAIN_DEPTH and char in ("*", "_", "~"):
			match = plain_emphasis(c, i, memo)
			if match:
				out.append(plain_spans(c[match[0]:match[1]], depth + 1))
				i = match[2]
				continue

		out.append(char)
		i += 1
	return "".join(out)

def plain_ticks(c, memo):
	"""The text's runs of backticks, read once: where the run each backtick
	is in ends, and the starts of the whole runs of each length, in order."""
	if memo["ticks"] == None:
		ends = {}
		starts = {}
		n = len(c)
		i = 0
		for _ in range(n + 1):
			if i >= n:
				break
			if c[i] != "`":
				i += 1
				continue
			run = plain_run(c, i, "`")
			for k in range(i, i + run):
				ends[k] = i + run
			starts.setdefault(run, []).append(i)
			i += run
		memo["ticks"] = {"ends": ends, "starts": starts}
	return memo["ticks"]

def plain_first(places, least):
	"""The first of places, which are in order, at or after least, or -1."""
	low = 0
	high = len(places)
	for _ in range(64):
		if low >= high:
			break
		middle = (low + high) // 2
		if places[middle] < least:
			low = middle + 1
		else:
			high = middle
	return places[low] if low < len(places) else -1

def plain_code(c, start, memo):
	"""An inline code span opening at start, as (its text, where it ends), or
	None: the rest of the run of backticks start is in opens it, closed by the
	next whole run of as many, one space inside each end taken as padding."""
	if start in memo["code"]:
		return memo["code"][start]
	ticks = plain_ticks(c, memo)
	end = ticks["ends"][start]
	run = end - start
	found = None
	close = plain_first(ticks["starts"].get(run, []), end)
	if close >= 0:
		text = "".join(c[end:close])
		if len(text) > 1 and text.startswith(" ") and text.endswith(" ") and not plain_blank(text):
			text = text[1:-1]
		if text:
			found = (text, close + run)
	memo["code"][start] = found
	return found

def plain_mention(c, start, memo):
	"""The end of an @[Name] mention opening at start, or -1: the name runs to
	the first ] a backslash does not escape, on one line. Each place read is
	kept with where its reading ended, which is the same from whichever
	mention reached it."""
	n = len(c)
	if start + 1 >= n or c[start] != "@" or c[start + 1] != "[":
		return -1
	reached = memo["mention"]
	read = []
	end = -1
	i = start + 2
	for _ in range(n + 1):
		if i in reached:
			end = reached[i]
			break
		if i >= n or c[i] == "\n":
			break
		read.append(i)
		if c[i] == "\\" and i + 1 < n and c[i + 1] in ("\\", "]"):
			i += 2
			continue
		if c[i] == "]":
			end = i
			break
		i += 1
	for place in read:
		reached[place] = end
	return end + 1 if end > start + 2 else -1

def plain_atomic(c, j, memo):
	"""The end of a span a closer is not looked for inside, or -1."""
	if c[j] == "`":
		span = plain_code(c, j, memo)
		return span[1] if span else -1
	if c[j] == "@":
		return plain_mention(c, j, memo)
	return -1

def plain_href(url):
	"""Whether a link's address is one the web links: mailto, or http or
	https naming a host, with a port of digits up to 65535 where it has
	one."""
	lower = url.lower()
	for scheme in ("https:", "http:"):
		if lower.startswith(scheme):
			return plain_host(url[len(scheme):].lstrip("/\\"))
	return lower.startswith("mailto:")

def plain_host(rest):
	"""Whether an http or https address, after its scheme and slashes, names
	a host as a browser reads one: its user part set aside, a host
	(plain_domain, or an IPv6 address in brackets), and no port or one of
	digits up to 65535."""
	end = len(rest)
	for mark in ("/", "?", "#", "\\"):
		at = rest.find(mark)
		if at >= 0 and at < end:
			end = at
	host = rest[:end]
	host = host[host.rfind("@") + 1:]
	port = None
	if host.startswith("["):
		close = host.find("]")
		if close < 0 or not plain_ipv6(host[1:close]):
			return False
		after = host[close + 1:]
		if after:
			if not after.startswith(":"):
				return False
			port = after[1:]
	else:
		at = host.find(":")
		if at >= 0:
			port = host[at + 1:]
			host = host[:at]
		if not plain_domain(host):
			return False
	if port:
		digits = port.lstrip("0")
		if port.strip("0123456789") or len(digits) > 5 or (digits and int(digits) > 65535):
			return False
	return True

# What a browser refuses in a host name, beside controls and space.
PLAIN_FORBIDDEN = ("#", "/", ":", "<", ">", "?", "@", "[", "\\", "]", "^", "|", "%")

def plain_domain(host):
	"""Whether a host name is one a browser takes: read with its %XX escapes,
	none of the characters it refuses, and, where its last part is a number,
	a valid IPv4 address. A non-ASCII escape stands for a letter, which is
	as near as this comes to reading the name in full."""
	host = plain_unescaped(host)
	if not host:
		return False
	for point in host.codepoints():
		code = ord(point)
		if code <= 0x20 or (code >= 0x7f and code <= 0x9f) or point in PLAIN_FORBIDDEN or plain_space(point):
			return False
	labels = host.lower().split(".")
	if len(labels) > 1 and labels[-1] == "":
		labels = labels[:-1]
	last = labels[-1]
	if last and (not last.strip("0123456789") or (last.startswith("0x") and not last[2:].strip("0123456789abcdef"))):
		return plain_ipv4(labels)
	return True

def plain_unescaped(host):
	"""A host with each %XX escape of an ASCII character read, one of a
	non-ASCII byte read as a letter; None where a % starts no escape."""
	if "%" not in host:
		return host
	parts = host.split("%")
	out = parts[0]
	for part in parts[1:]:
		code = part[:2]
		if len(code) < 2 or code.lower().strip("0123456789abcdef"):
			return None
		value = int(code, 16)
		out += chr(value) if value < 0x80 else "a"
		out += part[2:]
	return out

def plain_ipv4(labels):
	"""Whether the dot-separated parts of a host are an IPv4 address as a
	browser reads one: up to four numbers, each decimal, hex after 0x or
	octal after 0, all but the last at most 255, the last within what the
	parts before leave."""
	if len(labels) > 4:
		return False
	numbers = []
	for label in labels:
		if not label:
			return False
		if label.startswith("0x"):
			digits = label[2:]
			if digits.strip("0123456789abcdef"):
				return False
			numbers.append(int(digits, 16) if digits else 0)
		elif len(label) > 1 and label.startswith("0"):
			if label.strip("01234567"):
				return False
			numbers.append(int(label[1:], 8))
		else:
			if label.strip("0123456789"):
				return False
			numbers.append(int(label))
	for number in numbers[:-1]:
		if number > 255:
			return False
	limit = 1
	for _ in range(5 - len(numbers)):
		limit *= 256
	return numbers[-1] < limit

def plain_ipv6(inner):
	"""Whether the text between an address's brackets is an IPv6 address: up
	to eight groups of one to four hex digits, one :: standing for those left
	out, the last two as a dotted IPv4 address where it ends in one."""
	if not inner or inner.lower().strip("0123456789abcdef:."):
		return False
	if inner.count("::") > 1:
		return False
	head, middle, tail = inner.partition("::")
	pieces = (head.split(":") if head else []) + (tail.split(":") if tail else [])
	count = 0
	for index in range(len(pieces)):
		piece = pieces[index]
		if "." in piece:
			if index != len(pieces) - 1 or not plain_dotted(piece):
				return False
			count += 2
		elif not piece or len(piece) > 4:
			return False
		else:
			count += 1
	if middle:
		return count < 8
	return count == 8

def plain_dotted(text):
	"""Whether text is four decimal numbers up to 255, dot-separated, none
	with a leading zero: the IPv4 address that may end an IPv6 one."""
	parts = text.split(".")
	if len(parts) != 4:
		return False
	for part in parts:
		if not part or part.strip("0123456789") or len(part) > 3 or (len(part) > 1 and part.startswith("0")) or int(part) > 255:
			return False
	return True

def plain_brackets(c):
	"""Where the label of each [ in the text closes, or -1 where it does not
	on its line, read in one pass as plain_label reads one: a backslash takes
	the character after it, and brackets balance. A [ the pass took after a
	backslash is not listed."""
	closes = {}
	stack = []
	j = 0
	for _ in range(len(c) + 1):
		if j >= len(c):
			break
		char = c[j]
		if char == "\\":
			j += 2
			continue
		if char == "\n":
			for place in stack:
				closes[place] = -1
			stack = []
		elif char == "[":
			stack.append(j)
		elif char == "]" and stack:
			closes[stack.pop()] = j
		j += 1
	for place in stack:
		closes[place] = -1
	return closes

def plain_label(c, start):
	"""Where the label of a [ at start closes, or -1, read from start."""
	depth = 0
	j = start
	for _ in range(len(c) + 1):
		if j >= len(c):
			break
		char = c[j]
		if char == "\n":
			return -1
		if char == "\\":
			j += 2
			continue
		if char == "[":
			depth += 1
		elif char == "]":
			depth -= 1
			if depth == 0:
				return j
		j += 1
	return -1

def plain_link(c, start, memo):
	"""A link opening at start as (its label, its address, where it ends), or
	None: a label of balanced brackets on one line, then an address with no
	space, holding one level of balanced parentheses, of a scheme the web
	links."""
	n = len(c)
	if memo["brackets"] == None:
		memo["brackets"] = plain_brackets(c)
	close = memo["brackets"].get(start)
	if close == None:
		close = plain_label(c, start)
	if close < 0 or close + 1 >= n or c[close + 1] != "(":
		return None
	label = c[start + 1:close]
	if plain_blank("".join(label)):
		return None
	k = close + 2
	inside = False
	address = []
	for _ in range(n + 1):
		if k >= n:
			return None
		char = c[k]
		if plain_space(char):
			return None
		if char == "(":
			if inside:
				return None
			inside = True
		elif char == ")":
			if not inside:
				break
			inside = False
		address.append(char)
		k += 1
	href = "".join(address)
	if not href or not plain_href(href):
		return None
	return (label, href, k + 1)

def plain_emphasis(c, start, memo):
	"""A span of **, __, *, _ or ~~ opening at start, as (where its text
	starts, where it ends, where the span ends), or None. Only ** and ~~ open
	inside a word, and a marker needs text right inside it. A marker that
	found no closer from one place finds none from a later one either."""
	char = c[start]
	inword = start > 0 and c[start - 1].isalnum()
	if char == "*":
		markers = ["**", "*"]
	elif char == "_":
		markers = ["__", "_"]
	else:
		markers = ["~~"]
	unclosed = memo["unclosed"]
	for marker in markers:
		length = len(marker)
		if not plain_at(c, start, marker):
			continue
		if inword and marker not in ("**", "~~"):
			continue
		# A single marker is not half of a double one.
		if length == 1 and start + 1 < len(c) and c[start + 1] == char:
			continue
		inner = start + length
		if inner >= len(c) or plain_space(c[inner]):
			continue
		failed = unclosed.get(marker)
		if failed != None and inner >= failed:
			continue
		close = plain_closer(c, inner, marker, memo)
		if close < 0:
			unclosed[marker] = min(failed, inner) if failed != None else inner
			continue
		return (inner, close, close + length)
	return None

def plain_closer(c, start, marker, memo):
	"""Where a marker opened before start closes, or -1: past escapes, code
	spans and mentions, after text, and not followed by the same character;
	a single * or _ not followed by a letter or digit either."""
	length = len(marker)
	char = marker[0]
	n = len(c)
	j = start
	for _ in range(n + 1):
		if j >= n:
			break
		if c[j] == "\\":
			j += 2
			continue
		atomic = plain_atomic(c, j, memo)
		if atomic > 0:
			j = atomic
			continue
		if j > start and plain_at(c, j, marker) and not plain_space(c[j - 1]):
			follows = c[j + length] if j + length < n else ""
			if follows != char and (length == 2 or c[j - 1] != char) and (marker in ("**", "~~") or not (follows and follows.isalnum())):
				return j
		j += 1
	return -1

def message_notice(author, body, files, mention=False, sealed=False, formatted=False, plain=None):
	"""The body of a message's notification: who wrote and what, where it has
	text; who sent how many files, where it has files alone; and where it came
	encrypted with nothing yet readable, that it is encrypted. formatted says
	the text is in the web composer's formatting, which the excerpt goes
	without; plain is that text read already (message_plain), where the
	caller has it, so it is not read twice."""
	excerpt = message_excerpt(body or "", formatted, plain)
	if not excerpt and files:
		return mochi.app.label("notifications.body.files", author=author, count=files)
	if not excerpt and sealed:
		excerpt = mochi.app.label("messages.encrypted")
	if mention:
		return mochi.app.label("notifications.body.mentioned_you", author=author, excerpt=excerpt)
	return mochi.app.label("notifications.body.message", author=author, excerpt=excerpt)

def member_label(id, name):
	"""A member's name as a roster carries it: their own, where every member's
	server takes it (the "display" rule event_new and event_member_add
	apply), else their fingerprint, or for a person on another network their
	address. A name is a label: one that will not do stands in for itself,
	rather than voiding the roster it is in."""
	if type(name) == "string" and mochi.text.valid(name, "display"):
		return name
	if mochi.text.valid(id, "entity"):
		fingerprint = mochi.entity.fingerprint(id)
		return fingerprint[:3] + "-" + fingerprint[3:6] + "-" + fingerprint[6:]
	return text_cut(str(id), 200)

def thread_held(chat_id, thread, id):
	"""The thread a message that arrives is kept in, by the root its sender
	names: kept where that root is a message of this chat not itself in a
	thread, or one not held here yet, which may still be on its way
	(thread_orphans settles it when it comes); anything else - a reply, a
	message of another chat, a malformed id - and it goes on the main
	timeline, where it can be read."""
	if type(thread) != "string" or not thread or thread == id or not mochi.text.valid(thread, "id"):
		return ""
	root = mochi.db.row("select chat, thread from messages where id=?", thread)
	if not root:
		return thread
	if root["chat"] != chat_id or root["thread"]:
		return ""
	return thread

def thread_orphans(chat_id, id, thread):
	"""A message just kept that others already held name as their thread's
	root: where it is not one - in another chat, or itself a reply - they move
	to the main timeline, as thread_held would have put them."""
	if thread:
		mochi.db.execute("update messages set thread='' where thread=?", id)
	else:
		mochi.db.execute("update messages set thread='' where thread=? and chat!=?", id, chat_id)

# Send a message
def action_send(a):
	body = a.input("body", "")
	has_files = a.input("files")

	# Optional @mentions: a JSON array of member identity ids. The body
	# carries the @[Name] display markup; the ids here are what recipients
	# use to decide "mentions me" precisely (names collide, ids do not).
	mentions = []
	mentions_raw = a.input("mentions")
	if mentions_raw:
		decoded = json.decode(mentions_raw, None)
		if type(decoded) != "list" or len(decoded) > 50:
			a.error.label(400, "errors.invalid_message")
			return
		mentions = [str(raw) for raw in decoded]

	# Optional per-file captions for attachment metadata (JSON array of
	# strings aligned with the files' order). Voice notes use this to carry
	# their duration so recipients can render a player before downloading.
	captions = []
	captions_raw = a.input("captions")
	if captions_raw:
		decoded = json.decode(captions_raw, None)
		if type(decoded) != "list" or len(decoded) > 100:
			a.error.label(400, "errors.invalid_message")
			return
		for raw in decoded:
			caption = str(raw)
			if len(caption) > 200:
				a.error.label(400, "errors.invalid_message")
				return
			captions.append(caption)

	save = (lambda object: attachment_save(a, object, captions=captions)) if has_files else None  # attachment-ok: message_send calls it after chat_write_check, onto the message it creates
	result, failure = message_send(a.input("chat"), a.user.identity.id, a.user.identity.name, body, a.input("reply", ""), a.input("thread", "") or "", mentions, save, unencrypted=str(a.input("unencrypted", "")) in ("true", "True", "1"), formatted=bool(input_formatted(a)), given=a.input("id", ""))
	if failure:
		fail(a, failure)
		return
	return {"data": result}

def message_send(chat_input, user_id, user_name, body, reply, thread, mentions, save, unencrypted=False, formatted=False, given=""):
	"""Send a message to a conversation as the user: checked as the send
	action checks it, kept, sent through the conversation's account where it
	is on another network, and told to the other members. save keeps the
	message's files, or is None for a message with none. unencrypted is the
	user's choice to send it so where its conversation was encrypted and can
	no longer be encrypted to everyone in it, which refuses it otherwise.
	formatted says the text is in the web composer's formatting. given is the
	id the user's client chose for the message, under which it sends it again
	where the first answer was lost or an error (message_resent). Answers
	({id}, None) or (None, failure)."""
	if not mochi.text.valid(chat_input, "id"):
		return None, (400, "errors.invalid_chat_id")
	chat = mochi.db.row("select * from chats where id=?", chat_input)
	if not chat:
		return None, (404, "errors.chat_not_found")

	failure = chat_write_check(chat, user_id) or chat_alone(chat, user_id)
	if failure:
		return None, failure

	if not mochi.text.valid(body, "text"):
		return None, (400, "errors.invalid_message")
	if message_long(body, formatted):
		return None, (400, "errors.message_too_long")

	if not body.strip() and not save:
		return None, (400, "errors.message_empty")

	# Optional structured reply: the quoted message must exist in this chat.
	if reply:
		if not mochi.text.valid(str(reply), "id"):
			return None, (400, "errors.invalid_message")
		if not mochi.db.exists("select 1 from messages where id=? and chat=?", reply, chat["id"]):
			return None, (404, "errors.message_not_found")
	else:
		reply = None

	# Optional thread: the reply goes under a message of the conversation that
	# is not itself in a thread (phase 22).
	if thread and not thread_root(chat["id"], thread):
		return None, (404, "errors.message_not_found")

	# Each mentioned id must be a current member of this chat.
	named = []
	for member_id in mentions:
		if not mochi.text.valid(member_id, "entity"):
			return None, (400, "errors.invalid_message")
		if member_id in named:
			continue
		if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], member_id):
			return None, (400, "errors.mentioned_not_a_member")
		named.append(member_id)
	mentions = named

	# One send of an id at a time: a resend whose first is still under way is
	# told to wait. The claim goes with the call that holds it, however it ends.
	given = str(given or "")
	if not mochi.text.valid(given, "id"):
		given = ""
	if given and not mochi.lock.claim("sending/" + given):
		return None, (409, "errors.still_sending")
	id, made = message_resent(given, chat, user_id, body)
	chat_ensure_commit_hook()

	# Kept already, so the first send died or its answer was lost: the message
	# is seen the rest of its way, not made again. Each step from here is safe
	# to take twice: a member drops an id they hold, and a network makes one
	# message for a key.
	if made:
		attachments = attachment_list("chat/" + chat["id"] + "/" + id)
		return message_deliver(chat, made, user_name, mentions, attachments, unencrypted)

	# A link to a post on another network is quoted: its text, image and author
	# are kept with the message and sent with it, so every member sees the
	# quote as the sender did. Its link is read from the text as it goes out,
	# so a marker or escape around the address is not taken as part of it.
	outward = message_outward(body, formatted)
	quote = message_quote(outward)

	now_send = mochi.time.now()

	# Every file before the row: an upload the builtin refuses (oversize, over
	# quota) ends the handler, and statements run per call, so a row written
	# first was durable before the refusal - a message the sender saw on reload
	# that no recipient was ever sent. A send that died with them saved left
	# them, whole, for the resend.
	attachments = []
	if save:
		attachments = attachment_list("chat/" + chat["id"] + "/" + id) or save("chat/" + chat["id"] + "/" + id)
	send_race(id, "files")

	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, quote, thread, arrival, formatted, plain ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? )", id, chat["id"], user_id, user_name, body, now_send, reply, json.encode(quote) if quote else "", thread, message_arrival(chat["id"]), 1 if formatted else 0, outward if formatted else "")
	send_race(id, "row")
	development_hold("send")
	return message_deliver(chat, mochi.db.row("select * from messages where id=?", id), user_name, mentions, attachments, unencrypted)

def message_resent(given, chat, user_id, body):
	"""The id a message the user sends takes, and the row it has already where
	it is one sent again: the id its client chose, or a new one where the
	client chose none, or where the id names anything but this message -
	another member's or chat's, another text never edited, or one deleted
	since. One edited since did go through, and stays as edited."""
	if not given or mochi.db.exists("select 1 from deletions where message=?", given):
		return mochi.uid(), None
	made = mochi.db.row("select * from messages where id=?", given)
	if not made:
		return given, None
	if made["chat"] != chat["id"] or made["member"] != user_id or (made["body"] != body and not made["edited"]):
		return mochi.uid(), None
	return given, made

def message_deliver(chat, message, user_name, mentions, attachments, unencrypted):
	"""Send a message kept already with its files on its way: through the
	conversation's account where it is on another network, and to the other
	members. Done again for a message sent again, it finishes what the first
	did not. Answers as message_send does."""
	id = message["id"]
	unsent = []
	refused = []
	# A conversation on another network takes the message through its
	# account; one that cannot go is not kept.
	if chat.get("account") and not message.get("remote") and not remote_send(chat, id, message["body"], attachments, unsent, unencrypted, refused):
		mochi.db.execute("delete from links where message=?", id)
		mochi.db.execute("delete from parts where message=?", id)
		mochi.db.execute("delete from messages where id=?", id)
		for att in attachments:
			attachment_delete(att["id"])  # attachment-ok: the rows this send just saved, unwound
		# One that would have gone unencrypted where the conversation was
		# encrypted, which the user may choose to send so.
		if refused:
			return None, (409, "errors.encryption_lost")
		# A message of files alone, none of which went, says why.
		if unsent and unsent[0]["reason"]:
			return None, (502, "errors.file_unsent_because", {"name": unsent[0]["name"], "reason": unsent[0]["reason"]})
		return None, (502, "errors.network_unavailable")

	message_publish(chat, id, message["member"], user_name, message["body"], message["created"], message["reply"], message_quote_of(message), message.get("thread", "") or "", mentions, attachments, bool(message.get("formatted")))
	return {"id": id, "unsent": [unsent_text(entry) for entry in unsent]}, None

def chat_alone(chat, user_id):
	"""Why the user may not write to a Mochi conversation everyone else has
	left, or None: what they wrote would be kept and shown as sent, and reach
	nobody. Answered with 410, so a client tells it from the refusal of a
	message that would go unencrypted (409) by status where the error names
	no label."""
	if chat.get("account"):
		return None
	if mochi.db.exists("select 1 from members where chat=? and member!=?", chat["id"], user_id):
		return None
	return (410, "errors.everyone_left")

def message_publish(chat, id, user_id, user_name, body, created, reply, quote, thread, mentions, attachments, formatted=False):
	"""Everything that follows writing a message of the user's own, kept
	already with its files: the chat's activity, the user's open pages, the
	other members, and the room of a group this member relays. Sending and
	forwarding both go through here, so neither does less than the other.
	formatted says the text is in the web composer's formatting."""
	# Bump the chat's updated timestamp so the chat list sorts by last
	# message activity, not by member-event history. A message sent again may
	# be older than the chat's latest.
	mochi.db.execute("update chats set updated=max( updated, ? ) where id=?", created, chat["id"])

	# Live-update websocket, from chat_commit_hook.
	chat_fire("messages", "insert", id)

	# Broadcast with attachment metadata piggybacked; `created` is the sender's
	# so every host stores the same timestamp.
	member_ids = [m["member"] for m in mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], user_id) or []]
	msg_data = {"chat": chat["id"], "message": id, "created": created, "body": body, "name": user_name}
	if reply:
		msg_data["reply"] = reply
	if quote:
		msg_data["quote"] = quote
	if mentions:
		msg_data["mentions"] = mentions
	if thread:
		msg_data["thread"] = thread
	if formatted:
		msg_data["formatted"] = 1
	if attachments:
		msg_data["attachments"] = [{"id": attachment["id"], "name": attachment["name"], "size": attachment["size"], "content_type": attachment.get("type", ""), "rank": attachment.get("rank", 0), "created": attachment.get("created", created), "caption": attachment.get("caption", ""), "description": attachment.get("description", "")} for attachment in attachments]
	broadcast_chat(chat["id"], user_id, member_ids, "message", msg_data)
	send_race(id, "told")

	# A group with people from Matrix whose room this member relays.
	if chat.get("relay"):
		bridge_forward(chat, id, user_id, body, reply, thread, attachments)

# --- Read tracking ---------------------------------------------------------

def chat_last_read(chat_id):
	row = mochi.db.row("select last_read from chat_read where chat=?", chat_id)
	if not row:
		return 0
	return row["last_read"]

def chat_set_last_read(chat_id, stamp, arrival):
	"""Keep how far the user has read a chat: the newest stamp read, which the
	other members are told, and that message's place in the order messages
	arrived here, which unread counts go by."""
	mochi.db.execute("insert or replace into chat_read ( chat, last_read, arrival ) values ( ?, ?, ? )", chat_id, stamp, arrival)
	chats_changed()

# Mark a chat read up to a timestamp watermark (defaults to the latest
# message). The watermark only moves forward. Local-only, not synced.
def action_mark_read(a):
	read_ts = None
	read_str = a.input("read", "")
	if read_str and mochi.text.valid(read_str, "integer"):
		read_ts = int(read_str)
	result, failure = chat_read(a.input("chat"), a.user.identity.id, a.user.preference, read_ts)
	if failure:
		fail(a, failure)
		return
	return {"data": result}

def chat_read(chat_input, user_id, preference, read_ts):
	"""Mark a conversation read up to a time, or its latest message, as the
	read action does; preference is the user's, which says whether the
	other members are told. Answers ({read}, None) or (None, failure)."""
	if not mochi.text.valid(chat_input, "id"):
		return None, (400, "errors.invalid_chat_id")
	chat = mochi.db.row("select * from chats where id=?", chat_input)
	if not chat:
		return None, (404, "errors.chat_not_found")
	failure = chat_read_check(chat, user_id)
	if failure:
		return None, failure

	last = mochi.db.row("select max(created) as stamp from messages where chat=?", chat["id"])
	latest = last["stamp"] if last and last.get("stamp") else chat["updated"]
	if read_ts == None:
		read_ts = latest
	# The watermark only moves forward, so a client sending a far-future stamp
	# would zero this chat's unread count for good: clamp to the newest thing
	# a message could carry.
	read_ts = min(read_ts, max(latest, mochi.time.now()))

	prior = mochi.db.row("select last_read, arrival from chat_read where chat=?", chat["id"]) or {"last_read": 0, "arrival": 0}
	if read_ts < prior["last_read"]:
		read_ts = prior["last_read"]
	# Every message stamped up to the read, as the page showed them, is read,
	# whenever it arrived; one that arrives later, whatever its stamp, is not.
	reached = mochi.db.row("select max(arrival) as arrival from messages where chat=? and created<=?", chat["id"], read_ts)
	arrival = max((reached["arrival"] if reached else 0) or 0, prior["arrival"] or 0)
	chat_set_last_read(chat["id"], read_ts, arrival)
	# The chat's notifications are about the messages just read: they are read
	# with them, wherever the read came from.
	mochi.service.call("notifications", "clear/object", chat["id"])
	prior = prior["last_read"]
	# The other members are told how far the user has read, where the user's
	# switch allows (phase 22).
	if read_ts > prior and chat_active(chat) and not chat.get("account") and chat_switch(preference, "receipts"):
		for peer in chat_peers(chat["id"], user_id):
			receipt_send(user_id, peer, chat["id"], displayed=read_ts)
	# A linked conversation is told too, or its server alone where the switch
	# is off (phase 23).
	if read_ts > prior and chat_active(chat) and chat.get("account"):
		linked_read(chat, user_id, preference, read_ts)
	return {"read": read_ts}, None


# --- Reactions -------------------------------------------------------------

# Whitelist of reaction types; "" / "none" clears the member's reaction.
def is_reaction_valid(reaction):
	if not reaction or reaction == "none":
		return {"valid": True, "reaction": ""}
	if mochi.text.valid(reaction, "^(like|dislike|laugh|amazed|love|sad|angry|agree|disagree)$"):
		return {"valid": True, "reaction": reaction}
	return {"valid": False, "reaction": ""}

def message_reaction_counts(chat_id, message_id):
	rows = mochi.db.rows("select reaction, count(*) as n from reactions where chat=? and message=? group by reaction", chat_id, message_id) or []
	counts = {}
	for r in rows:
		counts[r["reaction"]] = r["n"]
	return counts

# Apply a member's reaction change (set/replace or clear) and fire the commit
# hook so the websocket update goes out through chat_commit_hook (consistent
# with the message path, multi-host ready) rather than a direct write.
def message_reaction_apply(chat_id, message_id, member_id, name, reaction):
	if reaction:
		mochi.db.execute("replace into reactions ( chat, message, member, name, reaction ) values ( ?, ?, ?, ?, ? )", chat_id, message_id, member_id, name, reaction)
	else:
		mochi.db.execute("delete from reactions where chat=? and message=? and member=?", chat_id, message_id, member_id)
	chat_ensure_commit_hook()
	mochi.db.commit.fire("reactions", "insert", message_id + "/" + member_id)

# Validate the target exists, apply, and return the authoritative state.
def message_reaction_set(chat_id, message_id, member_id, name, reaction):
	if not mochi.db.exists("select 1 from messages where id=? and chat=?", message_id, chat_id):
		return None
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat_id, member_id):
		return None
	message_reaction_apply(chat_id, message_id, member_id, name, reaction)
	return {"reactions": message_reaction_counts(chat_id, message_id), "reaction": reaction if reaction else None}

# Attach the reaction counts + the viewer's own reaction to a list of messages.
def messages_attach_reactions(chat_id, messages, viewer_id):
	if not messages:
		return
	message_ids = [m["id"] for m in messages]
	placeholders = ", ".join(["?" for _ in message_ids])
	count_rows = mochi.db.rows("select message, reaction, count(*) as n from reactions where chat=? and message in (" + placeholders + ") group by message, reaction", chat_id, *message_ids) or []
	counts_by_message = {}
	for r in count_rows:
		mid = r["message"]
		if mid not in counts_by_message:
			counts_by_message[mid] = {}
		counts_by_message[mid][r["reaction"]] = r["n"]
	my_args = [chat_id] + message_ids + [viewer_id]
	my_rows = mochi.db.rows("select message, reaction from reactions where chat=? and message in (" + placeholders + ") and member=?", *my_args) or []
	my_by_message = {}
	for r in my_rows:
		my_by_message[r["message"]] = r["reaction"]
	for m in messages:
		m["reactions"] = counts_by_message.get(m["id"], {})
		mine = my_by_message.get(m["id"])
		m["reaction"] = mine if mine else None

# Add / update / clear the caller's reaction on a message.
def action_react(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return
	if not chat_write_allowed(a, chat):
		return

	message_id = a.input("message")
	if not mochi.text.valid(str(message_id), "id"):
		a.error.label(400, "errors.invalid_message")
		return

	result = is_reaction_valid(a.input("reaction"))
	if not result["valid"]:
		a.error.label(400, "errors.invalid_reaction")
		return
	reaction = result["reaction"]

	prior = mochi.db.row("select remote from reactions where chat=? and message=? and member=?", chat["id"], message_id, a.user.identity.id)
	outcome = message_reaction_set(chat["id"], message_id, a.user.identity.id, a.user.identity.name, reaction)
	if not outcome:
		a.error.label(404, "errors.message_not_found")
		return

	# A Matrix or XMPP conversation has the reaction too (phases 24 and 26),
	# as does the room of a group this member relays.
	if chat.get("account"):
		account = chat_account(chat)
		if account and account["network"] in LINKED_CHAT:
			linked_react(chat, account, a.user.identity.id, message_id, reaction, prior["remote"] if prior else "")
	if chat.get("relay"):
		bridge_react(chat, a.user.identity.id, message_id, reaction, prior["remote"] if prior else "")

	# Propagate to other members; their event_message_react applies it and
	# fires their own commit hook to update their tabs.
	members = mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], a.user.identity.id)
	member_ids = [m["member"] for m in members]
	broadcast_chat(chat["id"], a.user.identity.id, member_ids, "message/react", {"message": message_id, "member": a.user.identity.id, "name": a.user.identity.name, "reaction": reaction if reaction else None})

	return {"data": outcome}

# Received a reaction change from another member.
def event_message_react(e):
	message_id = e.content("message")
	if not mochi.text.valid(str(message_id), "id"):
		return
	member_id = e.content("member")
	if not mochi.text.valid(str(member_id), "entity"):
		return
	if e.header("from") != member_id:
		return
	# None clears (action_react sends it that way); anything else must be a
	# string, because mochi.text.valid errors on any other type.
	reaction_raw = e.content("reaction")
	if reaction_raw != None and type(reaction_raw) != "string":
		return
	result = is_reaction_valid(reaction_raw)
	if not result["valid"]:
		return
	reaction = result["reaction"]

	message = mochi.db.row("select chat from messages where id=?", message_id)
	if not message:
		return
	chat = mochi.db.row("select * from chats where id=?", message["chat"])
	if not chat:
		return
	if chat["status"] != "active":
		return
	member = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member_id)
	if not member:
		return
	# Roster name only - payload names are untrusted (see event_message).
	name = member["name"]
	prior = mochi.db.row("select remote from reactions where chat=? and message=? and member=?", chat["id"], message_id, member_id)
	message_reaction_apply(chat["id"], message_id, member_id, name, reaction)
	if chat.get("relay"):
		bridge_react(chat, member_id, message_id, reaction, prior["remote"] if prior else "")

# --- Search ----------------------------------------------------------------

# Search a chat's messages by body substring. Returns newest-first.
def action_search(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return

	query = a.input("q", "").strip()
	if len(query) < 2:
		return {"data": {"query": query, "results": []}}

	# Escape LIKE wildcards in the user's term so they match literally.
	escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
	pattern = "%" + escaped + "%"
	# A formatted message by its text as it is read (plain), a plain one as
	# written.
	results = mochi.db.rows("select id, member, name, body, created, thread from messages where chat=? and (case when formatted=1 then plain else body end) like ? escape '\\' and id not in (select message from deletions where chat=?) order by created desc limit 100", chat["id"], pattern, chat["id"]) or []
	# A reply in a thread is not on the main timeline: a client opens its
	# thread, under the message its match's thread names, which roots holds.
	threads = {}
	for r in results:
		if r["thread"]:
			threads[r["thread"]] = True
	# Each root as the timeline sends it, so the thread shows it alike
	# wherever it was opened from.
	roots = []
	if threads:
		ids = list(threads.keys())
		places = ", ".join(["?" for _ in ids])
		roots = mochi.db.rows("select * from messages where chat=? and id in (" + places + ")", chat["id"], *ids) or []
		messages_present(chat["id"], roots, a.user.identity.id)
	return {"data": {"query": query, "results": results, "roots": roots}}

# Purge a chat's local rows but keep a 'deleted' tombstone row: it lets
# event_message tell "we deleted this chat" (drop and leave-back) from "never a
# member" (bootstrap from the sender). Without it a deleted chat resurrects on
# the next message from a stale peer.
def chat_delete_local(chat_id):
	# Attachments first, per message: attachment_clear matches the exact object
	# "chat/<chat>/<message>", so the messages rows are the only way to enumerate
	# them.
	for _row in mochi.db.rows("select id from messages where chat=?", chat_id) or []:
		attachment_clear("chat/" + chat_id + "/" + _row["id"])  # attachment-ok: callers delete a chat the user left, was removed from, or that closed
	mochi.db.execute("delete from reactions where chat=?", chat_id)
	mochi.db.execute("delete from deletions where chat=?", chat_id)
	# What the messages went or came as on another network: each file's
	# address and document, and the network's ids of their parts.
	mochi.db.execute("delete from links where message in (select id from messages where chat=?)", chat_id)
	mochi.db.execute("delete from parts where message in (select id from messages where chat=?)", chat_id)
	mochi.db.execute("delete from messages where chat=?", chat_id)
	mochi.db.execute("delete from members where chat=?", chat_id)
	mochi.db.execute("delete from chat_read where chat=?", chat_id)
	mochi.db.execute("delete from receipts where chat=?", chat_id)
	mochi.db.execute("delete from pruned where chat=?", chat_id)
	mochi.db.execute("delete from sent where chat=?", chat_id)
	mochi.db.execute("delete from gaps where chat=?", chat_id)
	mochi.db.execute("delete from spans where chat=?", chat_id)
	mochi.db.execute("update chats set status='deleted', updated=? where id=?", mochi.time.now(), chat_id)
	# Its notifications would link to a chat that is gone.
	mochi.service.call("notifications", "delete/object", chat_id)
	chats_changed()

# Return the subset of message_ids that are tombstoned (deleted for everyone).
def messages_deleted_set(chat_id, message_ids):
	if not message_ids:
		return {}
	placeholders = ", ".join(["?" for _ in message_ids])
	rows = mochi.db.rows("select message from deletions where chat=? and message in (" + placeholders + ")", chat_id, *message_ids) or []
	deleted = {}
	for r in rows:
		deleted[r["message"]] = True
	return deleted

# Apply a "delete for everyone": append the tombstone, purge what the message
# held - its text, its quote, the encrypted content an XMPP message came as,
# its files, and the addresses and ids its parts had on another network - and
# fire the commit hook so every host's open tabs update. A withdrawal from the
# network reads those ids, so callers make it before this. Idempotent —
# re-applying a delete is a no-op beyond the websocket nudge.
def message_delete_apply(chat_id, message_id, member_id, stamp):
	mochi.db.execute("insert or ignore into deletions ( chat, message, member, created ) values ( ?, ?, ?, ? )", chat_id, message_id, member_id, stamp)
	mochi.db.execute("update messages set body='', quote='', payload='', plain='' where id=? and chat=?", message_id, chat_id)
	if mochi.db.exists("select 1 from messages where id=? and chat=?", message_id, chat_id):
		mochi.db.execute("delete from links where message=?", message_id)
		mochi.db.execute("delete from parts where message=?", message_id)
	attachment_clear("chat/" + chat_id + "/" + message_id)  # attachment-ok: every caller holds the message to the member deleting it
	chat_fire("deletions", "insert", message_id)

# Delete one or more of the caller's own messages for everyone. Input
# `messages` is a JSON-encoded array string of ids (decoded like market's `ids`).
def action_messages_delete(a):
	raw_ids = a.input("messages")
	if not raw_ids:
		a.error.label(400, "errors.invalid_message")
		return
	# The shape check below was already here and is right, but it never ran on
	# malformed input: a bare json.decode RAISES, which ends the action before
	# the caller can be told anything, so a bad body answered 500 instead of
	# this 400. content_decode returns the fallback instead of aborting.
	message_ids = content_decode(raw_ids, None)
	result, failure = messages_delete(a.input("chat"), message_ids, a.user.identity.id)
	if failure:
		fail(a, failure)
		return
	return {"data": result}

def messages_delete(chat_input, message_ids, user_id):
	"""Delete some of the user's messages for everyone, as the delete action
	does. Answers ({deleted}, None) or (None, failure)."""
	if not mochi.text.valid(chat_input, "id"):
		return None, (400, "errors.invalid_chat_id")
	chat = mochi.db.row("select * from chats where id=?", chat_input)
	if not chat:
		return None, (404, "errors.chat_not_found")
	failure = chat_write_check(chat, user_id)
	if failure:
		return None, failure
	if type(message_ids) != "list" or len(message_ids) == 0 or len(message_ids) > 100:
		return None, (400, "errors.invalid_message")

	now_delete = mochi.time.now()
	deleted = []
	for raw_id in message_ids:
		message_id = str(raw_id)
		if not mochi.text.valid(message_id, "id"):
			continue
		# Own messages only: the row must exist in this chat and belong to
		# the caller. Skip silently so a partial selection still succeeds.
		owner = mochi.db.row("select member, remote from messages where id=? and chat=?", message_id, chat["id"])
		if not owner or owner["member"] != user_id:
			continue
		# Withdrawn from the network first, by the ids the purge then drops.
		if chat.get("account"):
			remote_delete(chat, message_id, owner.get("remote", ""))
		if chat.get("relay"):
			bridge_delete(chat, message_id, user_id, owner.get("remote", ""))
		message_delete_apply(chat["id"], message_id, user_id, now_delete)
		deleted.append(message_id)

	if not deleted:
		return None, (404, "errors.message_not_found")

	# Propagate to the other members so they replace the message in real time.
	members = mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], user_id)
	member_ids = [m["member"] for m in members]
	broadcast_chat(chat["id"], user_id, member_ids, "message/delete", {"chat": chat["id"], "messages": deleted})

	return {"deleted": deleted}, None


# A member deleted their own message(s) for everyone. Tombstone locally.
# We only honour a delete for a message we already hold whose author is the
# sender — broadcast ordering guarantees a member's message arrives before
# its own delete, so this also blocks a member suppressing others' messages.
def event_message_delete(e):
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat:
		return
	if chat["status"] != "active":
		return
	sender = e.header("from")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return
	messages = e.content("messages")
	# Event content decoded off the wire arrives as a TUPLE (core sl_encode
	# maps Go slices to Starlark tuples), not a list — a list-only check
	# silently dropped every delete on the receiving side, so a deleted
	# message tombstoned only on the deleter's own host.
	if type(messages) not in ("list", "tuple"):
		return
	now_delete = mochi.time.now()
	for raw_id in messages:
		message_id = str(raw_id)
		if not mochi.text.valid(message_id, "id"):
			continue
		owner = mochi.db.row("select member, remote from messages where id=? and chat=?", message_id, chat["id"])
		if not owner or owner["member"] != sender:
			continue
		if chat.get("relay"):
			bridge_delete(chat, message_id, sender, owner["remote"])
		message_delete_apply(chat["id"], message_id, sender, now_delete)

# Edit one of the caller's own messages for everyone. Same body rules as
# send; editing to empty is a delete and is refused. Deleted messages stay
# deleted. The edited timestamp is what recipients converge on (LWW).
def action_message_edit(a):
	result, failure = message_edit(a.input("chat"), a.input("message", ""), a.user.identity.id, a.input("body", ""), input_formatted(a))
	if failure:
		fail(a, failure)
		return
	return {"data": result}

def message_edit(chat_input, message_id, user_id, body, formatted=None):
	"""Edit one of the user's messages, as the edit action does. formatted
	says whether the new text is in the web composer's formatting; None, from
	a client that does not say, keeps what the message was, as a client that
	shows the text as it is stored edits it as it is stored. Answers ({id,
	edited}, None) or (None, failure)."""
	if not mochi.text.valid(chat_input, "id"):
		return None, (400, "errors.invalid_chat_id")
	chat = mochi.db.row("select * from chats where id=?", chat_input)
	if not chat:
		return None, (404, "errors.chat_not_found")
	failure = chat_write_check(chat, user_id)
	if failure:
		return None, failure

	if not mochi.text.valid(message_id, "id"):
		return None, (400, "errors.invalid_message")
	row = mochi.db.row("select member, body, edited, formatted from messages where id=? and chat=?", message_id, chat["id"])
	if not row:
		return None, (404, "errors.message_not_found")
	if row["member"] != user_id:
		return None, (403, "errors.not_your_message")
	if mochi.db.exists("select 1 from deletions where message=?", message_id):
		return None, (404, "errors.message_not_found")

	if not mochi.text.valid(body, "text"):
		return None, (400, "errors.invalid_message")
	held = 1 if row["formatted"] else 0
	if formatted == None:
		formatted = held
	formatted = 1 if formatted else 0
	if message_long(body, formatted):
		return None, (400, "errors.message_too_long")
	if not body.strip():
		return None, (400, "errors.message_empty")
	# The text it already has, read as it already is, is no edit: nothing is
	# written or sent, and no member is shown it edited. The same characters
	# read the other way are one: plain `*hi*` made bold is stored as typed.
	# A client with no formatting saving the plain text it was shown of a
	# formatted message (message_outward) changes nothing either, short of
	# space it drops at the end: one at the start, such as a code block's
	# indent, is the user's edit.
	if body == row["body"] and formatted == held:
		return {"id": message_id, "edited": row["edited"]}, None
	if held and not formatted and body.rstrip() == message_outward(row["body"], held).rstrip():
		return {"id": message_id, "edited": row["edited"]}, None

	now_edit = edit_time(row["edited"])
	mochi.db.execute("update messages set body=?, edited=?, formatted=?, plain=? where id=? and chat=?", body, now_edit, formatted, message_plain(body, formatted), message_id, chat["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message_id)
	if chat.get("account"):
		remote_edit(chat, mochi.db.row("select * from messages where id=?", message_id))

	members = mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], user_id)
	member_ids = [m["member"] for m in members]
	broadcast_chat(chat["id"], user_id, member_ids, "message/edit", {"chat": chat["id"], "message": message_id, "body": body, "edited": now_edit, "formatted": formatted})
	if chat.get("relay"):
		bridge_edit(chat, message_id, user_id, body)

	return {"id": message_id, "edited": now_edit}, None


# A member edited their own message. Apply if the sender is the author and
# the edit is newer than what we hold; the deletion tombstone always wins.
# Broadcast ordering guarantees the original message arrives before its own
# edit, so a missing row means we were never sent the message — ignore.
def event_message_edit(e):
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat or chat["status"] != "active":
		return
	sender = e.header("from")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return

	message_id = str(e.content("message"))
	if not mochi.text.valid(message_id, "id"):
		return
	edited = content_number(e, "edited", None)
	if edited == None:
		return
	now = mochi.time.now()
	if edited > now + FUTURE or edited < now - 31536000:
		return
	body = content_text(e, "body", None)
	if body == None or not mochi.text.valid(body, "text") or not body.strip():
		return

	row = mochi.db.row("select member, edited, formatted from messages where id=? and chat=?", message_id, chat["id"])
	if not row or row["member"] != sender:
		return
	if mochi.db.exists("select 1 from deletions where message=?", message_id):
		return
	if edited <= (row["edited"] or 0):
		return

	# Whether the new text is in the web composer's formatting, as the
	# sender's copy says; a server from before it says nothing, and the
	# message stays as it was.
	formatted = content_number(e, "formatted", None)
	formatted = row["formatted"] if formatted == None else (1 if formatted == 1 else 0)
	if message_long(body, formatted):
		return
	mochi.db.execute("update messages set body=?, edited=?, formatted=?, plain=? where id=? and chat=?", body, edited, formatted, message_plain(body, formatted), message_id, chat["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message_id)
	if chat.get("relay"):
		bridge_edit(chat, message_id, sender, body)

# Collect the forwardable source messages named by a JSON-array `messages`
# string: rows that exist in the source chat and are not tombstoned. None when
# the payload is malformed, empty or oversized (caller maps to
# errors.invalid_message); [] when none of the named messages qualify.
def chat_collect_forwardable(source_id, raw_ids):
	if not raw_ids:
		return None
	message_ids = json.decode(raw_ids, None)
	if type(message_ids) != "list" or len(message_ids) == 0 or len(message_ids) > 100:
		return None
	out = []
	for raw_id in message_ids:
		source_message_id = str(raw_id)
		if not mochi.text.valid(source_message_id, "id"):
			continue
		# Source must exist in the source chat and not be a tombstone.
		source_message = mochi.db.row("select * from messages where id=? and chat=?", source_message_id, source_id)
		if not source_message:
			continue
		if mochi.db.exists("select 1 from deletions where message=?", source_message_id):
			continue
		out.append(source_message)
	return out

# chat_forward_allowed: may this forward's attachments be copied? Copying reads
# each file into memory (no server-side copy), so the count is bounded up front
# from metadata - failing part way would leave a half-forwarded set with nothing
# to roll back. Returns the per-message attachment lists for chat_forward_into
# to reuse, or None when refused. chat_forward_into: copy validated source
# messages into target_id as new messages by the caller, with attachments,
# commit hook and broadcast. Shared by both forward paths.
def chat_forward_allowed(a, source_id, source_messages):
	total = 0
	listed = {}
	for source_message in source_messages:
		attachments = attachment_list("chat/" + source_id + "/" + source_message["id"], source_id) or []
		listed[source_message["id"]] = attachments
		total += len(attachments)
		if total > _FORWARD_ATTACHMENTS_MAXIMUM:
			a.error.label(400, "errors.too_many_attachments", maximum=_FORWARD_ATTACHMENTS_MAXIMUM)
			return None
	return listed

def chat_forward_into(a, source_id, target_id, source_messages, listed=None):
	chat = mochi.db.row("select * from chats where id=?", target_id)
	forwarded = []
	for source_message in source_messages:
		new_id = mochi.uid()
		now_forward = mochi.time.now()
		# A forwarded link is quoted as it was where it came from.
		quote = message_quote_of(source_message)

		# Copy attachment bytes into the new message's object. attachment_copy
		# streams file to file: an attachment may be as large as the uploader's
		# remaining quota, and reading one into memory to write it back would
		# charge that to a process every user on this host shares.
		source_attachments = listed.get(source_message["id"]) if listed != None else attachment_list("chat/" + source_id + "/" + source_message["id"], source_id)
		# Caption and description ride along: a voice note carries its duration
		# in the caption, and a copy without it renders with no player.
		for attachment in source_attachments or []:
			attachment_copy(attachment["id"], "chat/" + target_id + "/" + new_id, a.user.identity.id,
				caption=attachment.get("caption", ""), description=attachment.get("description", ""))
		new_attachments = attachment_list("chat/" + target_id + "/" + new_id, target_id) or []

		# Formatted as it was where it came from.
		formatted = 1 if source_message.get("formatted") else 0
		mochi.db.execute("insert into messages ( id, chat, member, name, body, created, quote, arrival, formatted, plain ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ? )", new_id, target_id, a.user.identity.id, a.user.identity.name, source_message["body"], now_forward, json.encode(quote) if quote else "", message_arrival(target_id), formatted, message_plain(source_message["body"], formatted))
		message_publish(chat, new_id, a.user.identity.id, a.user.identity.name, source_message["body"], now_forward, None, quote, "", [], new_attachments, formatted)
		forwarded.append(new_id)

	return forwarded

def action_messages_forward(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	source = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not source:
		a.error.label(404, "errors.chat_not_found")
		return
	if not chat_write_allowed(a, source):
		return

	destination = a.input("destination")
	if not mochi.text.valid(str(destination), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	target = mochi.db.row("select * from chats where id=?", destination)
	if not target:
		a.error.label(404, "errors.chat_not_found")
		return
	if not chat_write_allowed(a, target):
		return
	failure = chat_alone(target, a.user.identity.id)
	if failure:
		fail(a, failure)
		return
	# A conversation on another network takes only what its member writes
	# there, through its account.
	if target.get("account"):
		a.error.label(400, "errors.forward_not_possible")
		return

	source_messages = chat_collect_forwardable(source["id"], a.input("messages"))
	if source_messages == None:
		a.error.label(400, "errors.invalid_message")
		return

	listed = chat_forward_allowed(a, source["id"], source_messages)
	if listed == None:
		return

	forwarded = chat_forward_into(a, source["id"], target["id"], source_messages, listed)
	if not forwarded:
		a.error.label(404, "errors.message_not_found")
		return

	return {"data": {"forwarded": forwarded, "destination": target["id"]}}

# Forward messages to a friend, creating or reusing the one-on-one chat. Source
# messages are validated before any chat is created, so an empty forward never
# leaves an orphaned chat.
def action_messages_forward_friend(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	source = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not source:
		a.error.label(404, "errors.chat_not_found")
		return
	if not chat_write_allowed(a, source):
		return

	member_id = a.input("member")
	if not mochi.text.valid(str(member_id), "entity") or member_id == a.user.identity.id:
		a.error.label(400, "errors.invalid_member_id")
		return

	# Validate the messages first — nothing below creates a chat until we know
	# there is at least one real message to forward.
	source_messages = chat_collect_forwardable(source["id"], a.input("messages"))
	if source_messages == None:
		a.error.label(400, "errors.invalid_message")
		return
	if not source_messages:
		a.error.label(404, "errors.message_not_found")
		return
	# Checked here for the same reason the messages are: refusing after the
	# chat exists would leave an empty one behind.
	listed = chat_forward_allowed(a, source["id"], source_messages)
	if listed == None:
		return

	# Friends may always be targeted; a non-friend only if their chat_policy
	# allows (verified by probing their server), so the forward fails loudly
	# instead of creating a chat whose `new` event the recipient's gate
	# silently drops (#206).
	member = chat_member_allowed(a.user.identity.id, member_id)
	if member.get("error"):
		a.error.label(member["status"], member["error"])
		return
	# Each name as every member's server takes it (member_label).
	member_name = member_label(member_id, member["name"])
	my_name = member_label(a.user.identity.id, a.user.identity.name)

	# Reuse the existing 1-on-1 chat with this member if there is one, else
	# create it (mirrors action_create's direct-chat path).
	existing = chat_direct(a.user.identity.id, member_id)

	if existing:
		target_id = existing["id"]
	else:
		target_id = mochi.uid()
		mochi.db.execute("replace into chats ( id, name, key, updated, pair ) values ( ?, ?, ?, ?, 1 )", target_id, member_name, mochi.random.alphanumeric(16), mochi.time.now())
		mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name", target_id, a.user.identity.id, my_name)
		mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name", target_id, member_id, member_name)
		# Tell the friend about the new chat; they see our name as its title.
		mochi.message.send({"from": a.user.identity.id, "to": member_id, "service": "chat", "event": "new"}, {"id": target_id, "name": my_name, "pair": True}, [{"id": a.user.identity.id, "name": my_name}, {"id": member_id, "name": member_name}])
		chats_changed()

	forwarded = chat_forward_into(a, source["id"], target_id, source_messages, listed)
	if not forwarded:
		a.error.label(404, "errors.message_not_found")
		return

	return {"data": {"forwarded": forwarded, "destination": target_id}}

# View a chat
def action_view(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	# Allow viewing if member OR if chat is marked as left (user was removed or left)
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return

	members = mochi.db.rows("select member as id, name, relay, role from members where chat=?", chat["id"])
	chat["members"] = members
	account = chat_account(chat)
	if account:
		chat["address"] = account.get("identifier", "")
		chat["network"] = account["network"]

	# A GET changes nothing: the chat's notifications are read when the chat
	# is (chat_read).
	return {
		"data": {"chat": chat, "identity": a.user.identity.id}
	}

# Ask a member peer for the chat's name and roster when an event references a
# chat we do not hold; throttled per chat so a burst of out-of-order events
# cannot spam. me is the receiving identity: a roster that does not hold both
# it and the answering peer creates nothing (roster_clean).
def request_resync(chat_id, peer_member, me):
	"""True only when data was fetched and applied; throttled, invalid and failed calls return False."""
	# Validated here as well as by the callers: the id is inserted verbatim
	# below and then appears in URLs and websocket payloads.
	if not chat_id or not peer_member or not mochi.text.valid(chat_id, "id"):
		return False
	row = mochi.db.row("select synced from chats where id=?", chat_id)
	now = mochi.time.now()
	if row and row["synced"] and now - row["synced"] < _RESYNC_AUTOMATIC:
		return False
	# Stamp the attempt, not only the success: a peer that never answers is the
	# case the throttle must cover.
	if row:
		mochi.db.execute("update chats set synced=? where id=?", now, chat_id)
	response = mochi.remote.request(peer_member, "chat", "info", {"chat": chat_id})
	# The far end chooses the answer's shape: .get on a list or a string
	# would end the scheduled history run that calls this.
	if type(response) != "dict" or response.get("error"):
		return False
	# The roster is checked whole before anything is written, as event_new
	# checks one: it decides the chat's title below, and the peer's answer is
	# untrusted. One that does not hold this user and the peer writes nothing.
	roster = roster_clean(response.get("members"), me, peer_member)
	if roster == None:
		return False
	name = chat_title(response.get("name"), roster, me)
	# Create chat if missing. Re-read existence here (not the throttle read
	# above): a concurrent event_new may have inserted the chat while we were
	# awaiting the blocking remote request, and the insert below is not
	# insert-or-ignore.
	existing = mochi.db.row("select id from chats where id=?", chat_id)
	if not existing:
		# Each side of a two-member chat is titled after the other party
		# (action_create), so the answering peer's title is the requester's own
		# name; their roster entry is the title the requester should hold.
		pair = roster_pair(response.get("pair"), roster)
		if pair:
			for m in roster:
				if m["id"] == peer_member:
					name = m["name"]
		mochi.db.execute(
			"insert into chats ( id, name, key, updated, synced, pair ) values ( ?, ?, ?, ?, ?, ? )",
			chat_id, name, mochi.random.alphanumeric(16), now, now, 1 if pair else 0)
	else:
		mochi.db.execute("update chats set synced=? where id=?", now, chat_id)
	# Insert members we do not hold. Never a rename: the answering peer is a
	# member like any other, and the roster name is what every later message
	# and notification from that member is labelled with.
	for m in roster:
		mochi.db.execute("insert or ignore into members ( chat, member, name, relay, joined ) values ( ?, ?, ?, ?, ? )", chat_id, m["id"], m["name"], m["relay"], now)
	if not existing:
		chats_changed()
	return True

def roster_clean(members, me, peer):
	"""A roster a peer sent - with a new chat (event_new), or in answer to a
	resync (request_resync) - checked whole before anything is written, as
	[{id, name, relay}]: each entry a Mochi identity, or a person from Matrix
	or XMPP with the member who relays them, who is listed too; each listed
	once; at most _MEMBERS_MAXIMUM; each name as member_label makes it, since
	one name that will not do is no reason to lose the rest. None where any
	entry is malformed, or where the roster does not hold both the receiving
	identity and the peer: a chat the user is not in could never be seen or
	deleted (action_list filters on membership, action_delete refuses an
	active chat), and nobody makes a conversation they are not part of."""
	if type(members) not in ("list", "tuple") or len(members) > _MEMBERS_MAXIMUM:
		return None
	roster = []
	seen = {}
	for member in members:
		if type(member) != "dict":
			return None
		id = member.get("id")
		relay = member.get("relay") or ""
		if type(id) != "string" or type(relay) != "string":
			return None
		# A person from Matrix comes with the member who relays them.
		if relay:
			if not bridge_person(id) or not mochi.text.valid(relay, "entity"):
				return None
		elif not mochi.text.valid(id, "entity"):
			return None
		if id in seen:
			continue
		seen[id] = True
		roster.append({"id": id, "name": member_label(id, member.get("name")), "relay": relay})
	for member in roster:
		if member["relay"] and member["relay"] not in seen:
			return None
	if me not in seen or peer not in seen:
		return None
	return roster

def chat_title(name, roster, me):
	"""The name a chat a peer sent is kept under: the name it came with, where
	every member's server takes it, else its other members' names."""
	if type(name) == "string" and mochi.text.valid(name, "display"):
		return name
	return text_cut(", ".join([m["name"] for m in roster if m["id"] != me]), 200)

# Answer a member's resync request with the chat's name and roster; non-members
# are refused since membership is private. Errors are label keys so the
# requesting server can localise them.
def event_info(e):
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		e.stream.write({"error": "errors.invalid_chat_id"})
		return
	# A chat this user has left or was removed from answers no one, as
	# event_history: the roster it remembers is no longer a member's to give.
	chat = mochi.db.row("select id, name, status, pair from chats where id=?", chat_id)
	if not chat_active(chat):
		e.stream.write({"error": "errors.chat_not_found"})
		return
	requester = e.header("from")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat_id, requester):
		e.stream.write({"error": "errors.not_a_member_of_this_chat"})
		return
	members = mochi.db.rows("select member as id, name, relay from members where chat=?", chat_id) or []
	e.stream.write({"name": chat["name"], "members": members, "pair": chat["pair"] == 1})

# Recieve a chat message from another member
def event_message(e):
	# A list or dict here fails to bind and aborts the handler before any gate;
	# the id is also what request_resync inserts verbatim on the bootstrap path.
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat:
		# No row means we were never a member (departures keep a tombstone), so treat
		# this as a missed event_new and bootstrap from the sender - but only a
		# friend, or any peer knowing a chat id could plant a fabricated chat and
		# roster via request_resync.
		if not mochi.service.call("friends", "get", e.header("to"), e.header("from")):
			return
		request_resync(chat_id, e.header("from"), e.header("to"))
		chat = mochi.db.row("select * from chats where id=?", chat_id)
		if not chat:
			return
	elif chat["status"] != "active":
		# We left / were removed from / deleted this chat, but a live sender
		# still lists us and keeps fanning messages here. Tell them to drop us
		# (leave-back) so the futile fan-out stops, then ignore the message.
		chat_leave_back(chat_id, e.header("to"), e.header("from"))
		return

	member = mochi.db.row("select * from members where chat=? and member=?", chat["id"], e.header("from"))
	if not member:
		# A member this server pruned when their host could not be reached for
		# a week (error_message_timeout) is back: they are told they are no
		# longer in the chat, so their copy stops showing it as theirs.
		if mochi.db.exists("select 1 from pruned where chat=? and member=?", chat["id"], e.header("from")):
			mochi.db.execute("delete from pruned where chat=? and member=?", chat["id"], e.header("from"))
			mochi.message.send({"from": e.header("to"), "to": e.header("from"), "service": "chat", "event": "removed"}, {"id": chat["id"]})
		return

	id = e.content("message")
	if not mochi.text.valid(str(id), "id"):
		return

	# messages.id is global: a member may only send their own message in this
	# chat. One already held is already applied: what it said, when, and in
	# which thread is not rewritten by a second copy - a change to a message
	# travels as message/edit, with its own stamp and mark. The sender is told
	# again that it arrived.
	prior = mochi.db.row("select chat, member, created from messages where id=?", id)
	if prior:
		if prior["chat"] == chat["id"] and prior["member"] == e.header("from"):
			receipt_send(e.header("to"), e.header("from"), chat["id"], delivered=prior["created"])
		return

	created = content_number(e, "created", None)
	if created == None:
		return

	# Validate timestamp is within reasonable range (not stamped ahead of this
	# server's clock by more than FUTURE, or a year in past)
	now = mochi.time.now()
	if created > now + FUTURE or created < now - 31536000:
		return

	body = content_text(e, "body", None)
	if body == None or not mochi.text.valid(body, "text"):
		return
	if message_long(body, content_number(e, "formatted", 0) == 1):
		return

	# Name from the local members row, never the payload: a sender could otherwise
	# label their messages with another participant's name.
	name = member["name"]

	# Structured reply: keep only if the quoted message is one we hold in
	# this chat (out-of-order delivery may not have it yet — drop silently).
	reply = e.content("reply") or None
	if reply:
		if not mochi.text.valid(str(reply), "id"):
			reply = None
		elif not mochi.db.exists("select 1 from messages where id=? and chat=?", reply, chat["id"]):
			reply = None

	# The thread the message replies in: kept by its id where the root is not
	# held yet, since it may be another member's message still on its way
	# (phase 22); held to a root of this chat otherwise (thread_held).
	thread = thread_held(chat["id"], content_text(e, "thread", ""), id)

	# Written in the web composer's formatting, as the sender's copy says. A
	# member on a server from before it says nothing, and their message reads
	# as plain text.
	formatted = 1 if content_number(e, "formatted", 0) == 1 else 0

	# Kept with no quote: the quote is what this server finds at the message's
	# first link, as the sender's did, read later (quote_schedule).
	plain = message_plain(body, formatted)
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, edited, quote, thread, arrival, formatted, plain ) values ( ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ? )", id, chat["id"], member["member"], name, body, created, reply, thread, message_arrival(chat["id"]), formatted, plain)
	quote_schedule(chat["id"], member["member"], id, body, formatted)
	thread_orphans(chat["id"], id, thread)
	# Bump the chat's updated timestamp so the chat list sorts by last
	# message activity. Use the message's own `created` (not now()) so
	# replayed history doesn't drag the chat forward in time.
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])

	# Store attachment metadata from the event.
	attachments = e.content("attachments") or []
	if attachments:
		attachment_store(attachments, e.header("from"), "chat/" + chat["id"] + "/" + id)  # attachment-ok: the sender is a member of the chat and the message is new
	attachments = attachment_list("chat/" + chat["id"] + "/" + id, chat["id"]) or []

	# The live-update push fires from chat_commit_hook.
	chat_fire("messages", "insert", id)

	# A group with people from Matrix whose room this member relays.
	if chat.get("relay"):
		bridge_forward(chat, id, member["member"], body, reply, thread, attachments)

	# The sender learns the message arrived. Not under the receipts switch:
	# it says the message is here, not that it was read.
	receipt_send(e.header("to"), e.header("from"), chat["id"], delivered=created)

	# A conversation this member only carries for another (phase 24) is not
	# theirs to be told of.
	if chat.get("kind") == "bridge":
		return

	# An @mention of this user notifies on the separate "mention" topic so it
	# cuts through a muted Messages topic. Both quote the text the same way
	# (message_notice): a locale may want the author and the text in the other
	# order, and a message of files alone says how many.
	mentions = e.content("mentions")
	if type(mentions) in ("list", "tuple") and e.header("to") in [str(m) for m in mentions]:
		notify("mention", chat["id"], mochi.app.label("notifications.title.mention"), message_notice(name, body, len(attachments), mention=True, formatted=formatted, plain=plain), "/chat/" + chat["id"], chat["name"], event_id="mention:" + str(id))
	else:
		notify("message", chat["id"], mochi.app.label("notifications.title.message"), message_notice(name, body, len(attachments), formatted=formatted, plain=plain), "/chat/" + chat["id"], chat["name"], event_id="message:" + str(id))

# Received a new chat event
def event_new(e):
	# Accept from friends, or from anyone when chat_policy is "anyone". A refused
	# invite is dropped silently on purpose: any peer can send this event, and an
	# unfriended or blocked sender must not learn they were dropped. The
	# sender-side refusal is the accept/query probe (#206).
	f = mochi.service.call("friends", "get", e.header("to"), e.header("from"))
	if not f:
		if (e.user.preference.get("chat_policy") or "friends") != "anyone":
			return

	chat = content_text(e, "id", "")
	if not mochi.text.valid(chat, "id"):
		return

	# Read rather than insert-or-ignore: an active row is a duplicate event, a
	# non-active row is a departure tombstone that a genuine re-add reactivates
	# (guarded below).
	existing = mochi.db.row("select status from chats where id=?", chat)
	if existing and existing["status"] == "active":
		return

	# e.read() answers None at EOF, so an event sent with no stream body would
	# raise here rather than being dropped. The roster is checked whole before
	# anything is created or reactivated (roster_clean): membership is
	# all-or-nothing, so a roster that turns bad part way through can't leave
	# a chat holding the entries that happened to come before it, and one that
	# does not hold this user and the sender makes nothing. A name that will
	# not do stands in for itself (member_label) rather than voiding the rest.
	roster = roster_clean(e.read() or [], e.header("to"), e.header("from"))
	if roster == None:
		return
	seen = {}
	for member in roster:
		seen[member["id"]] = True

	# "display" rejects the Cf bidirectional overrides "name" admits, and this
	# string is rendered to every other participant; a name that fails it
	# gives way to the other members' names (chat_title).
	name = chat_title(content_text(e, "name", ""), roster, e.header("to"))

	if existing:
		# Reactivating a tombstone needs evidence of a real re-add: the sender must be
		# a remembered co-member, or any sender past the policy gate could force a
		# deliberately-left chat back to active. A deleted chat has no remembered
		# members, so it can never be reactivated - the sender must start a fresh chat.
		if not mochi.db.exists("select 1 from members where chat=? and member=?", chat, e.header("from")):
			return
		mochi.db.execute("update chats set status='active', name=?, updated=? where id=?", name, mochi.time.now(), chat)
		# The remembered roster is the one this member left with. Whoever left
		# or was removed meanwhile is not on the re-adder's, which was checked
		# whole above, and is no longer sent to or answered: dropped as
		# event_leave drops a member, from the roster and from this server's
		# stream.
		for row in mochi.db.rows("select member from members where chat=?", chat) or []:
			if row["member"] in seen:
				continue
			mochi.db.execute("delete from members where chat=? and member=?", chat, row["member"])
			if mochi.text.valid(row["member"], "entity"):
				mochi.broadcast.subscriber.remove(chat, row["member"])
	else:
		# Between two or a group as the sender holds it (roster_pair).
		mochi.db.execute("insert or ignore into chats ( id, name, key, updated, pair ) values ( ?, ?, ?, ?, ? )", chat, name, mochi.random.alphanumeric(16), mochi.time.now(), 1 if roster_pair(e.content("pair"), roster) else 0)

	# The adder's stream starts here at the addition: what it sent before, while
	# this member was away or before it ever joined, is not this member's to
	# have. A core that keys each stream on its sender moves the adder's alone
	# (mochi.broadcast.head marks it), so a far-off `since` silences no one but
	# the adder; an older core keys on the peer, and is moved only on a re-add,
	# as it always was.
	since = content_number(e, "since", 0)
	if since > 0 and e.header("peer"):
		if hasattr(mochi.broadcast, "head"):
			mochi.broadcast.advance(e.header("peer"), chat, since, e.header("from"))
		elif existing:
			mochi.broadcast.advance(e.header("peer"), chat, since)

	# Insert, never rename: on reactivation the remembered roster keeps its
	# names, or the re-adding member could relabel everyone (its own row
	# included) and every later message would carry the label. A member not
	# remembered joined, as far as this server knows, now: on reactivation it
	# may have been added while this member was away, and the history this
	# server gives it (event_history) must not reach back to what this member
	# said before it left.
	now = mochi.time.now()
	for member in roster:
		mochi.db.execute("insert or ignore into members ( chat, member, name, relay, joined ) values ( ?, ?, ?, ?, ? )", chat, member["id"], member["name"], member["relay"], now)
		mochi.db.execute("delete from pruned where chat=? and member=?", chat, member["id"])
	chats_changed()

# Would-you-accept probe: answers from the same rule as event_new (friendship or
# chat_policy "anyone") and carries the display name so the sender needs no
# directory lookup. Reveals accept/refuse to a non-friend, which the create
# attempt would reveal anyway.
def event_accept_query(e):
	accept = False
	if mochi.service.call("friends", "get", e.header("to"), e.header("from")):
		accept = True
	elif (e.user.preference.get("chat_policy") or "friends") == "anyone":
		accept = True
	if not accept:
		e.stream.write({"accept": False})
		return
	name = e.user.identity.name if e.user and e.user.identity else ""
	e.stream.write({"accept": True, "name": name})

# Received a rename event
def event_rename(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return

	sender = e.header("from")

	# Verify sender is a member of the chat
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return

	rename_apply(chat, sender, content_text(e, "name", ""), content_number(e, "updated", 0))

def rename_apply(chat, sender, name, incoming):
	"""A member's rename of a chat, as heard live (event_rename) or in a lost
	span's history (history_events)."""
	# A two-member chat has no shared name: each side titles it for itself
	# (action_rename), so the other member's title is not this one's.
	if chat_pair(chat["id"]):
		return

	if not mochi.text.valid(name, "display"):
		return

	# The latest rename wins on every member's server: by its stamp, which a
	# rename made after seeing another puts after it (action_rename), then by
	# its author, so renames made in the same second without either seeing
	# the other settle on the same one everywhere. The chat's activity, which
	# messages and members move, plays no part. An event without a stamp, from
	# a sender before stamps, takes our clock.
	now = mochi.time.now()
	# Same window as created/edited. A far-future stamp would win every later
	# rename, freezing the name. Fall back to our clock; the name itself is
	# legitimate.
	if incoming > now + 86400 or incoming < now - 31536000:
		incoming = 0
	if not incoming:
		incoming = now
	# Ordered in the statement that writes it, so two renames heard at once
	# cannot both pass on what each read before; one heard again changes
	# nothing and goes no further.
	if not mochi.db.execute("update chats set name=?, renamed=?, renamer=?, updated=max(updated, ?) where id=? and (renamed<? or (renamed=? and renamer<?))", name, incoming, sender, incoming, chat["id"], incoming, incoming, sender):
		return
	chat_fire("chats", "rename", chat["id"])
	if chat.get("relay"):
		mochi.bridge.rename(chat["relay"], name)

# Received a leave event - a member left the chat
def event_leave(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return

	member = content_text(e, "member", "")
	if not mochi.text.valid(member, "entity"):
		return

	# Verify the event is from the member who is leaving
	if e.header("from") != member:
		return

	leave_apply(chat, member, e.header("to"))

def leave_apply(chat, member, me):
	"""A member's leaving of a chat, on their own word: as heard live
	(event_leave), or where their server answers a lost span of their stream
	that the chat is no longer theirs (history_span)."""
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], member)
	if chat.get("relay"):
		mochi.bridge.leave(chat["relay"], member)
	bridge_depart(chat, member)
	# A conversation carried for a member who has gone from it is closed.
	if chat.get("kind") == "bridge" and chat.get("relay") and not chat_peers(chat["id"], me):
		mochi.bridge.close(chat["relay"])
		chat_delete_local(chat["id"])
		return
	# Every member originates their own stream, so each remaining host has to
	# revoke the leaver from ITS OWN broadcast log. Doing this only where the
	# removal is initiated would leave every other member's history replayable.
	mochi.broadcast.subscriber.remove(chat["id"], member)
	chat_fire("members", "leave", chat["id"] + "/" + member)

# Received a member/add event - someone added a new member
def event_member_add(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return

	sender = e.header("from")

	# Verify sender is a member of the chat
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return

	member_add_apply(chat, sender, content_text(e, "member", ""), content_text(e, "name", ""), content_text(e, "relay", ""), e.header("to"))

def member_add_apply(chat, sender, member, name, relay, me):
	"""A member's addition of another to a chat, as heard live
	(event_member_add) or in a lost span's history (history_events)."""
	# A person from Matrix is added by the member who relays them, and named
	# with them (phase 24).
	if relay and (relay != sender or not bridge_person(member)):
		return
	if not relay and not mochi.text.valid(member, "entity"):
		return

	# A name that will not do stands in for itself rather than leaving the
	# member out of this copy, from which every message they sent would then
	# be dropped.
	name = member_label(member, name)

	# A member we already hold is a replayed or duplicate add - nothing to do.
	# It is also the only way the sender's name could reach an existing row:
	# the roster name is what every message and notification from that member
	# is labelled with, and action_member_add refuses to re-add a member, so no
	# honest sender produces an add for one.
	if mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], member):
		return

	# The cap holds on the way in too, or a peer could grow a roster past it one
	# add at a time. A refusal leaves our roster short, repairable by resync.
	count = mochi.db.row("select count(*) as members from members where chat=?", chat["id"])
	if count and count["members"] >= _MEMBERS_MAXIMUM:
		return

	mochi.db.execute("insert or ignore into members ( chat, member, name, relay, joined ) values ( ?, ?, ?, ?, ? )", chat["id"], member, name, relay, mochi.time.now())
	mochi.db.execute("delete from pruned where chat=? and member=?", chat["id"], member)
	# A chat that grows past two is a group, as on a server from before pairs
	# took no one else (chat_pair).
	if mochi.db.row("select count(*) as members from members where chat=?", chat["id"])["members"] > 2:
		mochi.db.execute("update chats set pair=0 where id=? and pair=1", chat["id"])
	if relay:
		mochi.db.execute("update chats set updated=? where id=?", mochi.time.now(), chat["id"])
		chat_fire("members", "insert", chat["id"] + "/" + member)
		return
	bridge_seat(chat, member, name)
	# The member/add broadcast goes to the EXISTING members, so the joiner is
	# absent from the very event that admits them and core would refuse them a
	# resync of this host's stream until some later message included them.
	mochi.broadcast.subscriber.add(chat["id"], member)
	mochi.db.execute("update chats set updated=? where id=?", mochi.time.now(), chat["id"])
	chat_fire("members", "insert", chat["id"] + "/" + member)
	# Tell the joiner where this member's stream stands, so its copy starts
	# there: everything after it is sent to the joiner, nothing before it is
	# the joiner's. Core answers a joiner who asks from 0 the same way, a
	# resync later; this spares it the asking.
	if hasattr(mochi.broadcast, "head"):
		head = mochi.broadcast.head(chat["id"])
		if head > 0:
			mochi.message.send({"from": me, "to": member, "service": "chat", "event": "head"}, {"id": chat["id"], "sequence": head})

# Received a head event: a member of a chat this user has joined says where
# its own stream stood when it heard of the joining. The member's stream on
# this server starts there. Only the sender's own stream moves, so a member can
# silence no one but itself.
def event_head(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return
	sender = e.header("from")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return
	sequence = content_number(e, "sequence", 0)
	if sequence > 0 and e.header("peer") and hasattr(mochi.broadcast, "head"):
		mochi.broadcast.advance(e.header("peer"), chat["id"], sequence, sender)

# removed_mark records that another member removed us: the chat stays, read
# only, the open page learns at once, and the user is told. occurrence names
# the removal - its remover and its sequence in their stream - so a second
# removal from the same chat, after being added again, is told as well; a
# removal that names none (from a server before it, or heard with no
# sequence) is named by when it is taken. Only a chat still active is
# marked, so a copy of a removal already taken tells no one again.
def removed_mark(chat, occurrence=""):
	mochi.db.execute("update chats set status='removed', updated=? where id=?", mochi.time.now(), chat["id"])
	# A member put out of a group whose room they relay closes it, and the
	# people from Matrix they relayed go from their copy.
	if chat.get("relay"):
		mochi.bridge.close(chat["relay"])
		mochi.db.execute("delete from members where chat=? and relay!=''", chat["id"])
		mochi.db.execute("update chats set relay='' where id=?", chat["id"])
	chat_fire("chats", "removed", chat["id"])
	notify("member/removed", chat["id"], mochi.app.label("notifications.title.removed"), mochi.app.label("notifications.body.removed"), "/chat/" + chat["id"], chat["name"], event_id="removed:" + chat["id"] + ":" + (occurrence or str(mochi.time.now())))

# Received a member/remove event - someone removed a member
def event_member_remove(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return

	sender = e.header("from")

	# Verify sender is a member of the chat
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], sender):
		return

	member_remove_apply(chat, content_text(e, "member", ""), e.header("to"))

def member_remove_apply(chat, member, me, occurrence=""):
	"""A member's removal of another from a chat, as heard live
	(event_member_remove) or in a lost span's history (history_events).
	occurrence names the removal where it is ours (removed_mark)."""
	if not mochi.text.valid(member, "entity") and not mochi.db.exists("select 1 from members where chat=? and member=? and relay!=''", chat["id"], member):
		return

	# Our own removal must arrive as `removed`; converge on that handler's state
	# rather than deleting our own row, which strands the chat - dropped from the
	# list, 403 on every read, and refused by delete, with no resync able to
	# repair it.
	if member == me:
		removed_mark(chat, occurrence)
		return

	relayed = mochi.db.row("select relay from members where chat=? and member=?", chat["id"], member)
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], member)
	# The room of a group this member relays loses them too: a person from
	# Matrix is put out of it, a Mochi member's stand-in leaves.
	if chat.get("relay"):
		if relayed and relayed["relay"] == me:
			mochi.bridge.remove(chat["relay"], member)
		elif mochi.text.valid(member, "entity"):
			mochi.bridge.leave(chat["relay"], member)
	bridge_depart(chat, member)
	# As in event_leave: this host's own stream must stop serving them.
	if mochi.text.valid(member, "entity"):
		mochi.broadcast.subscriber.remove(chat["id"], member)
	chat_fire("members", "delete", chat["id"] + "/" + member)

# Received a removed event - current user was removed from chat
def event_removed(e):
	chat_id = content_text(e, "id", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return

	# Verify the sender is a member (the remover). Without this, any peer that
	# knows the chat id could spoof a "removed" event and force this chat
	# read-only. Same gate as event_member_remove.
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], e.header("from")):
		return

	sequence = content_number(e, "sequence", 0)
	removed_mark(chat, e.header("from") + ":" + str(sequence) if sequence > 0 else "")

# List members of a chat
def action_members(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	# Same rule as action_view, action_messages, action_search and
	# serve_attachment: a member, or a chat we left but can still read back.
	# Without the second arm the settings page 403s its member list on a chat
	# whose view call on the same page succeeds.
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return

	members = mochi.db.rows("select member as id, name, relay, role from members where chat=?", chat["id"])
	return {"data": {"members": members}}

# Rename a chat
def action_rename(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	if not chat_write_allowed(a, chat):
		return

	# "display", the rule every member's server receives a rename under
	# (event_rename): one it would drop is refused here, where the user sees
	# why, rather than leaving the members with different names for good.
	name = a.input("name")
	if not mochi.text.valid(name, "display"):
		a.error.label(400, "errors.invalid_chat_name")
		return

	# A two-member chat's name is each side's own label for it: the other
	# member's side is titled after this user, and a rename here changes this
	# side alone, sending nothing (event_rename ignores one too).
	if chat_pair(chat["id"]):
		mochi.db.execute("update chats set name=? where id=?", name, chat["id"])
		chat_fire("chats", "rename", chat["id"])
		return {"data": {"success": True}}

	# After the name the chat has, even one set in this second, so this rename
	# wins on every member's server that saw that one (event_rename). Stamped
	# in the statement that writes it, so a rename heard meanwhile is not
	# stamped past; one heard since that comes after it leaves nothing to send.
	now = mochi.time.now()
	me = a.user.identity.id
	mochi.db.execute("update chats set name=?, renamed=max(?, renamed+1), renamer=?, updated=max(updated, ?) where id=?", name, now, me, now, chat["id"])
	kept = mochi.db.row("select renamed from chats where id=? and renamer=? and name=?", chat["id"], me, name)
	if not kept:
		return {"data": {"success": True}}
	stamp = kept["renamed"]

	# Notify other members, the stamp as `updated`, which receivers order
	# renames by.
	members = mochi.db.rows("select member from members where chat=?", chat["id"])
	member_ids = [m["member"] for m in members]
	broadcast_chat(chat["id"], a.user.identity.id, member_ids, "rename", {"id": chat["id"], "name": name, "updated": stamp}, exclude=a.user.identity.id)
	if chat.get("relay"):
		mochi.bridge.rename(chat["relay"], name)

	chat_fire("chats", "rename", chat["id"])
	return {"data": {"success": True}}

def chat_pair(chat_id):
	"""Whether a chat is between two people: its own name is each side's
	label for it, and it does not grow into a group (action_member_add). As
	recorded when it was made, not counted: a group left with two, or relayed
	to another network, is a group still."""
	return mochi.db.exists("select 1 from chats where id=? and pair=1", chat_id)

def roster_pair(flag, roster):
	"""Whether a chat another member's server announces is between two
	people: as that server says, or, where it is from before it said, as its
	roster reads, two Mochi members and no one relayed."""
	if type(flag) == "bool":
		return flag
	if type(flag) == "int":
		return flag == 1
	return len(roster) == 2 and not [m for m in roster if m.get("relay") or not mochi.text.valid(m["id"], "entity")]

# Leave a chat
def action_leave(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	if chat["status"] != "active":
		a.error.label(400, "errors.already_left_this_chat")
		return

	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], a.user.identity.id):
		a.error.label(403, "errors.not_a_member_of_this_chat")
		return

	delete_local = a.input("delete") == "true"

	# A room on a linked account is left there too (phase 23).
	if chat.get("account") and chat.get("room"):
		account = chat_account(chat)
		if account and account["network"] in LINKED_CHAT:
			mochi.account.room.leave(account["id"], chat["room"])
	# The member relaying a group's people from Matrix takes them along, and
	# the room is closed (phase 24).
	if chat.get("relay"):
		bridge_close(chat, a.user.identity.id)

	# Remove self from members
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], a.user.identity.id)

	# Check if any members remain
	remaining = mochi.db.rows("select member from members where chat=?", chat["id"])

	if len(remaining) == 0:
		# Last member left: purge local content (keeps a 'deleted' tombstone)
		chat_delete_local(chat["id"])
	else:
		# Notify remaining members. The actor's own row was already
		# deleted above, so `remaining` excludes them — no `exclude` arg.
		remaining_ids = [m["member"] for m in remaining]
		broadcast_chat(chat["id"], a.user.identity.id, remaining_ids, "leave", {"id": chat["id"], "member": a.user.identity.id})
		chat_fire("members", "leave", chat["id"] + "/" + a.user.identity.id)

		if delete_local:
			chat_delete_local(chat["id"])
		else:
			# Mark chat as left; kept read-only in the list.
			mochi.db.execute("update chats set status='left', updated=? where id=?", mochi.time.now(), chat["id"])
			chats_changed()

	return {"data": {"success": True}}

# Delete a chat locally (for left chats)
def action_delete(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	# The rule every read applies: a member, or a chat we left or were removed
	# from. action_leave deletes the caller's own roster row before stamping
	# the chat left, so a roster-only gate refused every left chat, which then
	# stayed in the list with no way to remove it.
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return

	# Only allow deleting a chat we've already left or been removed from.
	if chat["status"] == "active":
		a.error.label(400, "errors.delete_only_left_chat")
		return

	# Delete locally
	chat_delete_local(chat["id"])

	return {"data": {"success": True}}

# Add a member to a chat
def action_member_add(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	if not chat_write_allowed(a, chat):
		return
	if chat.get("account"):
		a.error.label(400, "errors.members_fixed")
		return
	# A chat between two people stays one: its name is each side's own label
	# for the other, which a third member could share with neither. The
	# clients start a group of the three, with a name of its own, instead.
	# One the other member left or was put out of takes them, or another,
	# back: still two.
	pair = chat_pair(chat["id"])
	if pair and mochi.db.row("select count(*) as members from members where chat=?", chat["id"])["members"] >= 2:
		a.error.label(400, "errors.pair_members_fixed")
		return

	member_id = a.input("member")
	# A person from Matrix, by their address (phase 24).
	person = bridge_person(member_id)
	if person and chat.get("kind") != "bridge":
		return bridge_add(a, chat, person)
	if not mochi.text.valid(member_id, "entity"):
		a.error.label(400, "errors.invalid_member_id")
		return

	# Check if already a member
	if mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], member_id):
		a.error.label(400, "errors.already_member")
		return

	# The same cap action_create applies, so a chat can't grow past it one
	# member at a time.
	count = mochi.db.row("select count(*) as members from members where chat=?", chat["id"])
	if count and count["members"] >= _MEMBERS_MAXIMUM:
		a.error.label(400, "errors.too_many_members", maximum=_MEMBERS_MAXIMUM)
		return

	# Friends may always be added; a non-friend only if their chat_policy
	# allows (verified by probing their server).
	member = chat_member_allowed(a.user.identity.id, member_id)
	if member.get("error"):
		a.error.label(member["status"], member["error"])
		return

	# As every member's server takes it (member_label).
	member_name = member_label(member_id, member["name"])

	# Add new member
	mochi.db.execute("insert into members ( chat, member, name, joined ) values ( ?, ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name, joined=excluded.joined", chat["id"], member_id, member_name, mochi.time.now())
	mochi.db.execute("delete from pruned where chat=? and member=?", chat["id"], member_id)
	# As in event_member_add: the notification below excludes the joiner, so
	# record them explicitly or this host's stream will refuse them a resync.
	mochi.broadcast.subscriber.add(chat["id"], member_id)
	mochi.db.execute("update chats set updated=? where id=?", mochi.time.now(), chat["id"])

	bridge_seat(chat, member_id, member_name)

	# Get all current members for the new event, a person from Matrix with
	# the member who relays them, each name as every member's server takes it.
	all_members = [{"id": m["id"], "name": member_label(m["id"], m["name"]), "relay": m["relay"]} for m in mochi.db.rows("select member as id, name, relay from members where chat=?", chat["id"]) or []]

	# Notify existing members about the addition. The new member's id is
	# excluded by the SQL filter; the sender's id is excluded via the
	# broadcast helper's `exclude` arg.
	existing_members = mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], member_id)
	existing_member_ids = [m["member"] for m in existing_members]
	since = broadcast_chat(chat["id"], a.user.identity.id, existing_member_ids, "member/add", {"id": chat["id"], "member": member_id, "name": member_name}, exclude=a.user.identity.id)

	# Single-recipient bootstrap with the roster as stream body: broadcast.send
	# carries no body and the receiver has no stream state yet. A member added
	# back picks up this host's stream from the addition: what was sent while
	# they were away, their own removal among it, is not theirs to replay.
	# A chat between two is titled after the adder on the other side, as when
	# it was made (action_create).
	title = member_label(a.user.identity.id, a.user.identity.name) if pair else chat["name"]
	mochi.message.send({"from": a.user.identity.id, "to": member_id, "service": "chat", "event": "new"}, {"id": chat["id"], "name": title, "since": since or 0, "pair": pair}, all_members)

	chat_fire("members", "insert", chat["id"] + "/" + member_id)
	return {"data": {"success": True, "member": {"id": member_id, "name": member_name}}}

# Remove a member from a chat
def action_member_remove(a):
	if not mochi.text.valid(a.input("chat"), "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return
	chat = mochi.db.row("select * from chats where id=?", a.input("chat"))
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return

	if not chat_write_allowed(a, chat):
		return
	if chat.get("account"):
		a.error.label(400, "errors.members_fixed")
		return

	member_id = a.input("member")
	relayed = mochi.db.row("select relay from members where chat=? and member=? and relay!=''", chat["id"], member_id) if member_id else None
	if not mochi.text.valid(member_id, "entity") and not relayed:
		a.error.label(400, "errors.invalid_member_id")
		return

	# Cannot remove self (use leave for that)
	if member_id == a.user.identity.id:
		a.error.label(400, "errors.use_leave_to_remove_yourself")
		return

	# Check if target is actually a member
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], member_id):
		a.error.label(404, "errors.member_not_found_in_this_chat")
		return

	# Remove the member
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], member_id)
	# Stop serving them replay of this host's stream. The other members revoke
	# from theirs when they handle the member/remove event below.
	mochi.broadcast.subscriber.remove(chat["id"], member_id)
	mochi.db.execute("update chats set updated=? where id=?", mochi.time.now(), chat["id"])

	# Notify remaining members. The removed member's row is already gone
	# from `members`, so `remaining` excludes them; the sender is excluded
	# via the broadcast helper's `exclude` arg.
	remaining = mochi.db.rows("select member from members where chat=?", chat["id"])
	remaining_ids = [m["member"] for m in remaining]
	sequence = broadcast_chat(chat["id"], a.user.identity.id, remaining_ids, "member/remove", {"id": chat["id"], "member": member_id}, exclude=a.user.identity.id)

	# A person from Matrix is put out of the room by the member who relays
	# them, here or on hearing of it; a Mochi member's stand-in leaves it.
	if relayed:
		if relayed["relay"] == a.user.identity.id and chat.get("relay"):
			mochi.bridge.remove(chat["relay"], member_id)
		elif relayed["relay"] not in remaining_ids:
			broadcast_chat(chat["id"], a.user.identity.id, [relayed["relay"]], "member/remove", {"id": chat["id"], "member": member_id})
		chat_fire("members", "delete", chat["id"] + "/" + member_id)
		return {"data": {"success": True}}
	if chat.get("relay"):
		mochi.bridge.leave(chat["relay"], member_id)
	bridge_depart(chat, member_id)

	# Send removed event to the removed member. Single recipient with no
	# stream to sequence against — stays on raw mochi.message.send. It
	# carries the removal's sequence in the remover's stream, which tells
	# this removal from another of the same member from the same chat
	# (removed_mark).
	mochi.message.send({"from": a.user.identity.id, "to": member_id, "service": "chat", "event": "removed"}, {"id": chat["id"], "sequence": sequence})

	chat_fire("members", "delete", chat["id"] + "/" + member_id)
	return {"data": {"success": True}}


# === Signals, threads and conversations on other networks (the federation plan, phase 22) ===
#
# Typing, delivery receipts, displayed markers and presence go between Mochi
# members over P2P as short-lived events, each as the sender's switches allow.
# A conversation may instead belong to one of the user's hosted fediverse
# accounts: its other members are people on that network by their own ids, and
# its messages are direct Notes sent and received through the account.

# How long a typing indicator stands without a fresh one, and how long a
# receipt waits for an offline member before it is no longer worth sending.
TYPING_WINDOW = 8
RECEIPT_EXPIRES = 86400

# The sharing switches beside the policy, each on until the user turns it off.
SWITCHES = ("presence", "receipts", "typing")

# The networks chat holds conversations on through an account, and the
# messaging address schemes (vCard IMPP) that name a person on each.
CHAT_NETWORKS = ("fediverse",)
ADDRESS_SCHEMES = {"acct": "fediverse", "xmpp": "xmpp", "matrix": "matrix"}

# The most people a conversation on another network is had with at once, and
# the most new conversations one person there may start with the user in a
# day.
DIRECT_MAXIMUM = 20
DIRECT_DAILY = 5

PUBLIC = ("https://www.w3.org/ns/activitystreams#Public", "as:Public", "Public")

def chat_schema_federation():
	"""The columns and table of phase 22, at creation and by the migration
	alike: the account a conversation is on and the kind of object its
	network takes; a message's thread and its id on another network; and each
	member's delivered and displayed watermarks."""
	column_add("chats", "account", "text not null default ''")
	column_add("chats", "kind", "text not null default ''")
	column_add("messages", "thread", "text not null default ''")
	column_add("messages", "remote", "text not null default ''")
	mochi.db.execute("create index if not exists messages_thread on messages( chat, thread )")
	mochi.db.execute("create index if not exists messages_remote on messages( remote )")
	mochi.db.execute("create table if not exists receipts ( chat text not null, member text not null, delivered integer not null default 0, displayed integer not null default 0, primary key ( chat, member ) )")

def chat_switch(preference, name):
	"""Whether a sharing switch is on; each is on until turned off."""
	return preference.get("chat_" + name) != "0"

def chat_peers(chat_id, me):
	"""The other members a Mochi event goes to: Mochi identities alone, since a
	conversation on another network is had through its account."""
	return [m["member"] for m in mochi.db.rows("select member from members where chat=? and member!=?", chat_id, me) or [] if mochi.text.valid(m["member"], "entity")]

def chat_member_of(a, chat_id):
	"""The chat an action names, when the caller is a member of it, else None
	having answered."""
	if not mochi.text.valid(chat_id, "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return None
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return None
	failure = chat_read_check(chat, a.user.identity.id)
	if failure:
		fail(a, failure)
		return None
	return chat

def chat_shared(me, other):
	"""Whether two people are members of an active conversation together."""
	return mochi.db.exists("select 1 from members a join members b on a.chat=b.chat join chats c on c.id=a.chat where a.member=? and b.member=? and c.status='active'", me, other)

# --- Typing ---

def action_typing(a):
	"""Tell the other members the user is typing, where the user's switch
	allows and the conversation is a Mochi one. The client calls it at most
	every few seconds while the user types."""
	chat = chat_member_of(a, a.input("chat"))
	if not chat or not chat_write_allowed(a, chat):
		return
	if not chat_switch(a.user.preference, "typing"):
		return {"data": {"sent": False}}
	# A linked XMPP or Matrix conversation is told through its account; other
	# networks have no typing.
	if chat.get("account"):
		account = chat_account(chat)
		target = linked_target(chat) if account and account["network"] in LINKED_CHAT else ""
		if target:
			mochi.account.typing(account["id"], target)
		return {"data": {"sent": bool(target)}}
	now = mochi.time.now()
	for peer in chat_peers(chat["id"], a.user.identity.id):
		mochi.message.send({"from": a.user.identity.id, "to": peer, "service": "chat", "event": "typing"}, {"chat": chat["id"], "at": now}, expires=TYPING_WINDOW)
	return {"data": {"sent": True}}

def event_typing(e):
	"""A member is typing: shown on the conversation's open tabs while fresh."""
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return
	member = mochi.db.row("select member, name from members where chat=? and member=?", chat_id, e.header("from"))
	if not member:
		return
	at = content_number(e, "at", 0)
	now = mochi.time.now()
	if at < now - TYPING_WINDOW or at > now + TYPING_WINDOW:
		return
	chat_websocket(chat["key"], {"event": "typing", "member": member["member"], "name": member["name"], "at": at})

# --- Receipts ---

def receipt_send(me, peer, chat_id, delivered=0, displayed=0):
	"""Tell a member how far this user has received or read a conversation."""
	data = {"chat": chat_id}
	if delivered:
		data["delivered"] = delivered
	if displayed:
		data["displayed"] = displayed
	mochi.message.send({"from": me, "to": peer, "service": "chat", "event": "receipt"}, data, expires=RECEIPT_EXPIRES)

def event_receipt(e):
	"""A member's delivered or displayed watermark: their copy holds, or they
	have read, every message up to that time. Each only moves forward, and
	read implies received."""
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat_active(chat):
		return
	member = e.header("from")
	if not mochi.db.exists("select 1 from members where chat=? and member=?", chat_id, member):
		return
	limit = mochi.time.now() + 86400
	delivered = min(max(content_number(e, "delivered", 0), 0), limit)
	displayed = min(max(content_number(e, "displayed", 0), 0), limit)
	if not delivered and not displayed:
		return
	delivered = max(delivered, displayed)
	mochi.db.execute("insert into receipts ( chat, member, delivered, displayed ) values ( ?, ?, ?, ? ) on conflict ( chat, member ) do update set delivered=max(delivered, excluded.delivered), displayed=max(displayed, excluded.displayed)", chat_id, member, delivered, displayed)
	chat_fire("receipts", "update", chat_id + "/" + member)

def chat_receipts(chat, me):
	"""Each other member's watermarks, as the conversation shows its ticks:
	one entry for every member but the user who can acknowledge - each Mochi
	member, or in a conversation on another network each of its people - with
	none received or read where nothing is acknowledged yet, so a tick that
	says every member has the message counts them all. A person from Matrix
	a group's relaying member carries acknowledges nothing, and is not
	counted."""
	rows = mochi.db.rows("select m.member, m.name, coalesce(r.delivered, 0) as delivered, coalesce(r.displayed, 0) as displayed from members m left join receipts r on r.chat=m.chat and r.member=m.member where m.chat=? and m.member!=?", chat["id"], me) or []
	if chat.get("account"):
		return rows
	return [r for r in rows if mochi.text.valid(r["member"], "entity")]

# --- Presence ---

def action_presence(a):
	"""Whether another member of a Mochi conversation is online, and when they
	were last seen, as they share it: the other member of a one-to-one
	conversation, or the member named. Seeing others' presence does not depend
	on sharing one's own."""
	chat = chat_member_of(a, a.input("chat"))
	if not chat:
		return
	if chat.get("account"):
		# A linked XMPP or Matrix conversation's other member shows what
		# their network last said of them.
		account = chat_account(chat)
		other = linked_target(chat) if account and account["network"] in LINKED_CHAT and not chat.get("room") else ""
		if account and account["network"] == "matrix" and chat.get("room"):
			people = [m["member"] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if not mochi.text.valid(m["member"], "entity")]
			other = people[0] if len(people) == 1 else ""
		row = mochi.db.row("select status, message, seen from presence where account=? and member=?", account["id"], other) if other else None
		if not row:
			return {"data": {"member": other, "status": "", "message": "", "seen": 0}}
		return {"data": {"member": other, "status": row["status"], "message": row["message"], "seen": row["seen"]}}
	member = a.input("member", "") or ""
	if not member:
		peers = chat_peers(chat["id"], a.user.identity.id)
		member = peers[0] if len(peers) == 1 else ""
	if not mochi.text.valid(member, "entity") or member == a.user.identity.id or not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], member):
		a.error.label(400, "errors.invalid_member_id")
		return
	answer = mochi.remote.request(member, "chat", "presence", {"chat": chat["id"]})
	if type(answer) != "dict" or answer.get("error"):
		answer = {}
	status = answer.get("status", "")
	if type(status) != "string" or status not in ("online", "away", "busy", "offline"):
		return {"data": {"member": member, "status": "offline", "message": "", "seen": 0}}
	message = answer.get("message", "")
	return {"data": {"member": member, "status": status, "message": text_cut(message if type(message) == "string" else "", 200), "seen": content_integer(answer.get("seen", 0), 0)}}

def event_presence(e):
	"""Answer a person's question whether the user is online: a friend or a
	member of a conversation with the user is told, unless the user has turned
	sharing off; anyone else, and everyone then, sees the user offline."""
	asker = e.header("from")
	me = e.header("to")
	known = bool(mochi.service.call("friends", "get", me, asker)) or chat_shared(me, asker)
	if not known or not chat_switch(e.user.preference, "presence"):
		e.stream.write({"status": "offline", "message": "", "seen": 0})
		return
	presence = mochi.presence.get() or {}
	e.stream.write({"status": presence.get("status", "offline"), "message": presence.get("message", ""), "seen": presence.get("seen", 0)})

# --- Threads ---

def thread_root(chat_id, thread):
	"""Whether a message may start a thread: one of the conversation's own,
	not itself in a thread, not deleted."""
	return mochi.text.valid(thread, "id") and mochi.db.exists("select 1 from messages where id=? and chat=? and thread=''", thread, chat_id) and not mochi.db.exists("select 1 from deletions where message=?", thread)

# How many of a thread's replies its root's bubble shows: the newest.
THREAD_SHOWN = 3

def thread_counts(chat_id, roots):
	"""How many replies each root has and when the latest came, over all of
	them, and the newest THREAD_SHOWN of them, oldest first, shown in the
	root's own bubble. A client says how many earlier ones there are (replies
	less the answers) and opens the thread for them. One statement, so the
	count and the answers agree with each other, and only the answers kept are
	read whole: a page of a conversation with long threads carried every reply
	of every one."""
	out = {}
	for start in range(0, len(roots), _LIST_BATCH):
		batch = roots[start:start + _LIST_BATCH]
		places = ", ".join(["?" for _ in batch])
		for m in mochi.db.rows("select m.*, w.counted, w.newest from (select id, row_number() over (partition by thread order by created desc, id desc) as place, count(*) over (partition by thread) as counted, max(created) over (partition by thread) as newest from messages where chat=? and thread in (" + places + ") and id not in (select message from deletions where chat=?)) w join messages m on m.chat=? and m.id=w.id where w.place<=? order by m.created, m.id", chat_id, *(batch + [chat_id, chat_id, THREAD_SHOWN])) or []:
			held = out.setdefault(m["thread"], {"replies": m["counted"], "latest": m["newest"], "answers": []})
			m.pop("counted")
			m.pop("newest")
			held["answers"].append(m)
	answers = [m for held in out.values() for m in held["answers"]]
	attachments = attachment_list_many(["chat/" + chat_id + "/" + m["id"] for m in answers], chat_id)
	for m in answers:
		m["deleted"] = False
		m["attachments"] = attachments.get("chat/" + chat_id + "/" + m["id"], [])
		m["quote"] = message_quote_of(m)
	return out

def thread_summary(chat_id, thread):
	"""A root's thread as a page of messages carries it - how many replies,
	when the latest came, and the newest of them - for a frame that changed
	it. A client sets what it holds of the root to this rather than counting
	the change itself, so a frame sent twice, or about a reply it never held,
	leaves it right."""
	return thread_counts(chat_id, [thread]).get(thread) or {"replies": 0, "latest": 0, "answers": []}

# --- Accounts ---

def hosted_accounts():
	"""The user's hosted fediverse accounts, which conversations on that
	network are had through."""
	return [account for account in (mochi.account.list("network") or []) if account.get("hosted") and account.get("type") in CHAT_NETWORKS and account.get("url")]

def chat_account(chat):
	"""The account a conversation is on, with its network, or None for a Mochi
	one or where the account is gone."""
	if not chat or not chat.get("account"):
		return None
	account = mochi.account.get(chat["account"])
	network = account_network(account)
	if not network:
		return None
	account["network"] = network
	return account

def address_network(address):
	"""The network a messaging address (vCard IMPP) names a person on, by its
	scheme, or ''."""
	scheme, _, rest = str(address or "").strip().partition(":")
	return ADDRESS_SCHEMES.get(scheme.lower(), "") if rest else ""

def function_reachable(context, address):
	"""The user's accounts chat can message a messaging address through, as
	{id, identifier}, for a contact's message action: a fediverse address
	through a hosted fediverse or linked Mastodon account, an XMPP or Matrix
	one through a hosted or linked account there; none where the user has no
	such account."""
	reaches = REACHES.get(address_network(address), ())
	return [{"id": account["id"], "identifier": account.get("identifier", "")} for account in chat_accounts() if account["network"] in reaches]

def remote_resolve(address):
	"""A person on another network by their address or id, as a member row:
	(id, name), or None."""
	value = str(address or "").strip()
	if value.lower().startswith("acct:"):
		value = value[5:]
	found = mochi.account.resolve(value)
	if not found or found.get("network") not in CHAT_NETWORKS or found.get("type") not in ("person", "service", "application") or not remote_ok(found.get("id", "")):
		return None
	name = text_cut(str(found.get("name", "") or found.get("address", "") or found["id"]).strip(), 200)
	if not mochi.text.valid(name, "display"):
		name = text_cut(str(found.get("address", "") or found["id"]), 200)
	return (found["id"], name)

def remote_ok(value):
	"""An id on another network: a web address within length."""
	value = str(value or "")
	return bool(value) and len(value) <= 2000 and (value.startswith("https://") or value.startswith("http://"))

def chat_create_remote(a, identifier, name, addresses):
	result, failure = remote_create(identifier, name, addresses, a.user.identity.id, a.user.identity.name, "")
	if failure:
		fail(a, failure)
		return
	return {"data": result}

def remote_create(identifier, name, addresses, user_id, user_name, kind):
	"""A conversation on one of the user's hosted accounts, by its id, with
	people on its network, by their addresses; the existing one-to-one
	conversation with the same person where there is one. kind is the object a
	new one sends: ChatMessage, as Lemmy's private messages are, else a direct
	Note. Answers ({id, name, members}, None) or (None, failure)."""
	account = mochi.account.get(identifier) if identifier else None
	if not account or not any([h["id"] == account["id"] for h in hosted_accounts()]):
		return None, (400, "errors.invalid_account")
	people = []
	for address in addresses:
		person = remote_resolve(address)
		if not person:
			return None, (404, "errors.person_not_found_on_network")
		if person[0] != account["url"] and person[0] not in [p[0] for p in people]:
			people.append(person)
	# No one but the account itself: not a conversation.
	if not people:
		return None, (400, "errors.cannot_chat_with_yourself")
	if len(people) > DIRECT_MAXIMUM:
		return None, (400, "errors.too_many_members", {"maximum": DIRECT_MAXIMUM})
	chat = remote_conversation(account["id"], [p[0] for p in people])
	if chat:
		return {"id": chat["id"], "name": chat["name"], "members": []}, None
	if len(people) == 1:
		name = people[0][1]
	if not mochi.text.valid(name, "display"):
		return None, (400, "errors.invalid_chat_name")
	chat = remote_chat_make(account, name, kind, user_id, user_name, people, user_id)
	return {"id": chat, "name": name, "members": [{"id": p[0], "name": p[1]} for p in people]}, None


def remote_conversation(account, people):
	"""The active conversation on an account with exactly these people, or
	None. A room counts only where it is marked one-to-one: a group room whose
	other members happen to be the same people is not the conversation with
	them."""
	wanted = sorted(people)
	candidates = mochi.db.rows("select c.id, c.name from chats c join members m on m.chat=c.id where c.account=? and c.status='active' and m.member=? and (c.room='' or c.kind='direct') order by c.updated desc", account, wanted[0]) or []
	for chat in candidates:
		others = sorted([m["member"] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if not mochi.text.valid(m["member"], "entity")])
		if others == wanted:
			return chat
	return None

def remote_chat_make(account, name, kind, me, my_name, people, starter):
	"""Make a conversation on an account, the user and the people its members,
	each marked joined now, kept as started now by starter - the person whose
	note made it, or the user - which bounds how many a person starts a day
	(direct_received): being named in a conversation another started is not
	starting one."""
	chat = mochi.uid()
	now = mochi.time.now()
	mochi.db.execute("insert into chats ( id, name, key, updated, account, kind, pair, starter, started ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ? )", chat, name, mochi.random.alphanumeric(16), now, account["id"], kind, 1 if len(people) == 1 else 0, starter, now)
	mochi.db.execute("insert or ignore into members ( chat, member, name, joined ) values ( ?, ?, ?, ? )", chat, me, my_name, now)
	for person in people:
		mochi.db.execute("insert or ignore into members ( chat, member, name, joined ) values ( ?, ?, ?, ? )", chat, person[0], person[1], now)
	chats_changed()
	return chat

def remote_note(chat, account, message):
	"""A message as the object the network takes: a direct Note addressed to
	the conversation's other members and mentioning them, in reply to the
	conversation's record before it; a ChatMessage where the conversation came
	as one, as Lemmy's private messages do. None with no one to address.
	Formatted text goes as plain text (message_outward), as to every other
	network."""
	body = message_outward(message.get("body", ""), message.get("formatted"))
	people = [m["member"] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if remote_ok(m["member"]) and m["member"] != account["url"]]
	# An object addressed to no one is public, so with no one left to write
	# to nothing is written.
	if not people:
		return None
	html = mochi.text.fediverse(body or "")["html"]
	if chat.get("kind") == "ChatMessage":
		note = {"type": "ChatMessage", "content": html, "mediaType": "text/html", "to": people[:1]}
	else:
		note = {"type": "Note", "content": html, "mediaType": "text/html", "to": people, "cc": [], "tag": [{"type": "Mention", "href": p} for p in people]}
		before = mochi.db.row("select remote from messages where chat=? and remote!='' and id!=? and created<=? order by created desc limit 1", chat["id"], message["id"], message["created"])
		if before:
			note["inReplyTo"] = before["remote"]
	note["source"] = {"content": body or "", "mediaType": "text/plain"}
	return note

def remote_type(name, data):
	"""The media type a file is uploaded through an account as, which its
	copy is then served under: one established, never the uploading
	browser's word. A raster image's by its bytes' signature (an SVG, which
	can carry script, is not one); an audio or video file's by its name's
	extension, where that names a container; anything else a download."""
	sniffed = attachment_sniff(data)
	if sniffed.startswith("image/") and sniffed != "image/svg+xml":
		return sniffed
	named = mochi.file.type(name)
	if named.startswith("audio/") or named.startswith("video/"):
		return named
	return "application/octet-stream"

def remote_description(att):
	"""What a file is described as on another network, where the description
	becomes its alt text: the description it came with (direct_files_save),
	else its caption, but never a caption that is a player's marker - the
	`voice:<seconds>[:<peaks>]` and `audio:<seconds>` a client writes for its
	own player - which describes nothing."""
	description = att.get("description", "")
	if type(description) == "string" and description:
		return description
	caption = att.get("caption", "")
	if type(caption) != "string" or caption.startswith("voice:") or caption.startswith("audio:"):
		return ""
	return caption

def remote_documents(account, attachments, unsent=None):
	"""The message's files uploaded through the account, as (attachment id,
	document the Note lists) in the attachments' order, each under the type
	remote_type establishes and described as remote_description says; one
	that does not upload goes into unsent (unsent_entry)."""
	uploads = []
	for att in attachments or []:
		data = mochi.file.read(attachment_filename(att["id"], att["name"]), mochi.file.maximum())
		kind = remote_type(att["name"], data) if data != None else ""
		uploaded = mochi.account.upload(account["id"], data, kind, name=att["name"], description=remote_description(att)) if data != None and not development_refused(att["name"]) else None
		if uploaded and type(uploaded.get("data")) == "dict":
			uploads.append((att["id"], uploaded["data"]))
		elif unsent != None:
			unsent.append(unsent_entry(att, uploaded))
	return uploads

def unsent_entry(attachment, uploaded):
	"""A file whose upload failed, and why in the user's language where core
	says (mochi.account.upload), for unsent_text to word."""
	failed = uploaded.get("error") if uploaded and type(uploaded.get("error")) == "dict" else {}
	return {"name": attachment.get("name", "") or "file", "reason": str(failed.get("message", "") or "")}

def unsent_text(entry):
	"""What a message went without, in the user's language."""
	if entry["reason"]:
		return mochi.app.label("messages.unsent_because", name=entry["name"], reason=entry["reason"])
	return mochi.app.label("messages.unsent", name=entry["name"])

def remote_send(chat, message_id, body, attachments, unsent=None, unencrypted=False, refused=None):
	"""Send a message of a conversation on another network through its
	account, and keep its record; a file that does not go goes into unsent,
	and a message refused for want of encryption says so in refused.
	unencrypted is the user's choice to send it so where encryption can no
	longer be had. Answers False where it could not go."""
	account = chat_account(chat)
	if not account:
		return False
	if account["network"] != "fediverse":
		message = mochi.db.row("select * from messages where id=?", message_id)
		if account["network"] == "mastodon":
			return mastodon_send(chat, account, message, attachments, unsent)
		return linked_send(chat, account, message, attachments, unsent, unencrypted, refused)
	note = remote_note(chat, account, {"id": message_id, "body": body, "created": mochi.time.now(), "formatted": message_formatted(message_id)})
	if not note:
		return False
	uploads = remote_documents(account, attachments, unsent)
	if uploads:
		note["attachment"] = [document for _, document in uploads]
	result = mochi.account.object.create(account["id"], note, key="chat|" + message_id)
	if not result or not result.get("id"):
		return False
	mochi.db.execute("update messages set remote=? where id=?", str(result["id"]), message_id)
	remote_keep(message_id, str(result["id"]), uploads)
	return True

def remote_keep(message_id, remote, uploads):
	"""Keep the address each of a message's files went with, which the account
	serves it at, and the document it went as, by the attachment it is
	(remote_documents): named wherever the message is read, and listed again
	when the message is edited. A file's new upload takes the place of the
	one it went as before."""
	for attachment, document in uploads:
		link = document.get("url")
		if type(link) != "string" or not link or len(link) > REMOTE_MAXIMUM:
			continue
		encoded = json.encode(document)
		mochi.db.execute("delete from links where message=? and attachment=?", message_id, attachment)
		mochi.db.execute("insert or ignore into links ( message, remote, url, payload, attachment ) values ( ?, ?, ?, ?, ? )", message_id, remote, link, encoded if len(encoded) <= PAYLOAD_MAXIMUM else "", attachment)

def remote_files(message_id):
	"""The documents a message's files went as to the fediverse, as
	remote_keep kept them: (by attachment, and those kept before documents
	were kept by attachment, in the order they went). A document kept too
	large to list again, or not read back, is none. Kept by attachment, its
	file goes up again at the next edit (remote_edit); among those kept
	before, which name no attachment, the edit lists the others alone and
	the file drops from the copy."""
	kept = {}
	earlier = []
	for link in mochi.db.rows("select attachment, payload from links where message=? order by rowid", message_id) or []:
		document = json.decode(link["payload"], None) if link["payload"] else None
		if type(document) != "dict" or type(document.get("url")) != "string":
			continue
		if link["attachment"]:
			kept[link["attachment"]] = document
		else:
			earlier.append(document)
	return kept, earlier

def remote_edit(chat, message):
	account = chat_account(chat)
	if account and account["network"] != "fediverse":
		if message.get("remote"):
			linked_edit(chat, account, message)
		return
	note = remote_note(chat, account, message) if account and message.get("remote") else None
	if note:
		# The new version is the whole object, so a message's files go again
		# with its new text: a server takes an edit without them as their
		# removal. Each file goes as the document it went as; one with none,
		# sent before documents were kept or whose upload failed, is uploaded
		# again and kept once it goes, so a file that keeps failing costs its
		# own upload alone and no other is uploaded twice. Documents kept
		# before they were kept by attachment go as they are, and none is
		# uploaded beside them: they name no attachment, so a file among them
		# with no document kept drops from the edit.
		kept, documents = remote_files(message["id"])
		if not documents:
			attachments = attachment_list("chat/" + chat["id"] + "/" + message["id"]) or []
			missing = [att for att in attachments if att["id"] not in kept]
			uploads = remote_documents(account, missing)
			remote_keep(message["id"], message["remote"], uploads)
			for attachment, document in uploads:
				kept[attachment] = document
			documents = [kept[att["id"]] for att in attachments if kept.get(att["id"])]
		if documents:
			note["attachment"] = documents
		mochi.account.object.update(account["id"], message["remote"], note)

def remote_delete(chat, message_id, remote):
	account = chat_account(chat)
	if account and account["network"] != "fediverse":
		linked_delete(chat, account, message_id, remote)
	elif account and remote:
		mochi.account.object.delete(account["id"], remote)

# --- Direct messages arriving ---

def listed(value):
	if value == None:
		return []
	if type(value) in ("list", "tuple"):
		return list(value)
	return [value]

def object_id(value):
	if type(value) == "dict":
		return str(value.get("id", "") or "")
	return str(value or "")

def host_of(url):
	rest = str(url or "").split("://", 1)
	return rest[1].split("/", 1)[0].lower() if len(rest) == 2 else ""

def direct_addressed(account, activity, object):
	"""Whether a Note is a direct message to the account: addressed to it and
	to neither the public nor anyone's followers, nor posted in a community
	(which names its audience). A ChatMessage always is."""
	addresses = []
	for source in (activity, object):
		for key in ("to", "cc", "bto", "bcc"):
			addresses += [object_id(x) for x in listed(source.get(key))]
	if object.get("type") == "ChatMessage":
		return account["url"] in addresses
	if activity.get("audience") or object.get("audience"):
		return False
	for address in addresses:
		if address in PUBLIC or address.endswith("/followers"):
			return False
	return account["url"] in addresses

def direct_people(account, actor, activity, object):
	"""Who a direct message is between, besides the user: the sender and
	everyone else it is addressed to."""
	people = [actor]
	for source in (activity, object):
		for key in ("to", "cc"):
			for address in [object_id(x) for x in listed(source.get(key))]:
				if remote_ok(address) and address != account["url"] and address not in people:
					people.append(address)
	return people[:DIRECT_MAXIMUM]

def html_text(html):
	"""A message's HTML as the plain text chat keeps: tags gone, blocks and
	breaks as new lines, entities decoded."""
	text = str(html or "")
	for tag in ("<br>", "<br/>", "<br />", "</p>", "</div>", "</li>"):
		text = text.replace(tag, tag + "\n")
	out = []
	inside = False
	for c in text.elems():
		if inside:
			if c == ">":
				inside = False
		elif c == "<":
			inside = True
		else:
			out.append(c)
	text = "".join(out)
	for entity, value in (("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&apos;", "'"), ("&nbsp;", " "), ("&amp;", "&")):
		text = text.replace(entity, value)
	while "\n\n\n" in text:
		text = text.replace("\n\n\n", "\n\n")
	return text.strip()

def direct_accepted(account, actor):
	"""Whether a person may start a conversation with the user on the account:
	anyone where the user's policy is anyone, else someone the account follows."""
	if (mochi.user.preference.get("chat_policy") or "friends") == "anyone":
		return True
	return bool(mochi.account.following(account["id"], actor=actor))

def function_activitypub_receive(context, account, activities):
	"""The activities core's engine queued for a hosted account: a direct
	message becomes a message of the conversation it belongs to, made where
	the person may start one; an edit or deletion of one follows it."""
	# A community's group account is the forum's, not the person's.
	account = mochi.account.get(account)
	if not account or not account.get("hosted") or account.get("kind") == "group" or account.get("type") not in CHAT_NETWORKS or not account.get("url"):
		return None
	identity = chat_identity()
	if not identity:
		return None
	for item in activities or []:
		if type(item) != "dict":
			continue
		actor = str(item.get("actor", "") or "")
		kind = str(item.get("type", "") or "")
		activity = item.get("activity")
		if type(activity) != "dict" or not remote_ok(actor) or host_of(actor) != host_of(object_id(activity.get("id"))):
			continue
		object = activity.get("object")
		if kind == "Create" and type(object) == "dict" and object.get("type") in ("Note", "ChatMessage"):
			direct_received(account, identity, actor, activity, object)
		elif kind == "Update" and type(object) == "dict":
			direct_updated(actor, object)
		elif kind == "Delete":
			direct_deleted(actor, object_id(object))
	return None

def direct_received(account, identity, actor, activity, object):
	remote = object_id(object.get("id"))
	if not remote_ok(remote) or host_of(remote) != host_of(actor) or object_id(object.get("attributedTo")) not in ("", actor):
		return
	if not direct_addressed(account, activity, object) or mochi.db.exists("select 1 from messages where remote=?", remote):
		return
	people = direct_people(account, actor, activity, object)
	chat = remote_conversation(account["id"], people)
	if not chat:
		if not direct_accepted(account, actor):
			mochi.log.info("Chat dropping a direct message from %s: the policy does not take it", actor)
			return
		# The sender chooses who else a note is addressed to, so a stream of
		# notes each to a fresh set of addresses would each make a conversation:
		# a person starts at most DIRECT_DAILY a day with the user. Counted by
		# who started each, so notes naming someone else use up nothing of
		# theirs.
		started = mochi.db.row("select count(*) as chats from chats where account=? and starter=? and started>?", account["id"], actor, mochi.time.now() - 86400)
		if started and started["chats"] >= DIRECT_DAILY:
			mochi.log.info("Chat dropping a direct message from %s: it has started %d conversations today", actor, started["chats"])
			return
		# Only the sender is looked up on their network: the others it names
		# stand under their addresses until they write here themselves, so a
		# note costs one lookup whoever it names.
		resolved = [remote_resolve(actor) or (actor, actor)] + [(p, p) for p in people if p != actor]
		name = resolved[0][1] if len(resolved) == 1 else text_cut(", ".join([r[1] for r in resolved]), 200)
		if not mochi.text.valid(name, "display"):
			name = text_cut(actor, 200)
		kind = "ChatMessage" if object.get("type") == "ChatMessage" else ""
		chat = mochi.db.row("select * from chats where id=?", remote_chat_make(account, name, kind, identity["id"], identity.get("name", ""), resolved, actor))
	else:
		chat = mochi.db.row("select * from chats where id=?", chat["id"])
	member = mochi.db.row("select member, name from members where chat=? and member=?", chat["id"], actor)
	if not member:
		return
	# A person named by their address when another's note made the
	# conversation is looked up once they write in it.
	if member["name"] == actor:
		found = remote_resolve(actor)
		if found and found[1] != actor:
			mochi.db.execute("update members set name=? where chat=? and member=?", found[1], chat["id"], actor)
			member["name"] = found[1]
	body = html_text(object.get("content", ""))
	for attachment in listed(object.get("attachment")):
		link = object_id(attachment.get("url")) if type(attachment) == "dict" else ""
		if type(attachment) == "dict" and type(attachment.get("url")) == "string":
			link = attachment["url"]
		if remote_ok(link):
			body = (body + "\n" + link).strip()
	if not body or not mochi.text.valid(body, "text"):
		return
	body = message_cut(body)
	created = mochi.time.parse(str(object.get("published", "") or "")) or mochi.time.now()
	now = mochi.time.now()
	if created > now + 86400 or created < now - 31536000:
		created = now
	id = mochi.uid()
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, remote, arrival ) values ( ?, ?, ?, ?, ?, ?, ?, ? )", id, chat["id"], actor, member["name"], body, created, remote, message_arrival(chat["id"]))
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])
	chat_fire("messages", "insert", id)
	notify("message", chat["id"], mochi.app.label("notifications.title.message"), message_notice(member["name"], body, 0), "/chat/" + chat["id"], chat["name"], event_id="message:" + id)

# The time of an edit to a message last edited at previous: now, or one past
# previous where that is later, so each edit is newer than the one before.
# Members and clients keep an edit only when it is newer than what they hold,
# and times are whole seconds, so a second edit within the same second was
# dropped everywhere but the editor's own host.
def edit_time(previous):
	return max(mochi.time.now(), (previous or 0) + 1)

def direct_updated(actor, object):
	"""A sender's edit of a direct message they sent."""
	message = mochi.db.row("select * from messages where remote=? and member=?", object_id(object.get("id")), actor)
	if not message or mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		return
	body = html_text(object.get("content", ""))
	if not body or not mochi.text.valid(body, "text"):
		return
	body = message_cut(body)
	mochi.db.execute("update messages set body=?, edited=?, plain=? where id=?", body, edit_time(message["edited"]), message_plain(body, message.get("formatted")), message["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message["id"])

def direct_deleted(actor, remote):
	"""A sender's deletion of a direct message they sent."""
	message = mochi.db.row("select * from messages where remote=? and member=?", remote, actor) if remote_ok(remote) else None
	if message:
		message_delete_apply(message["chat"], message["id"], actor, mochi.time.now())

# === Conversations on linked accounts (the federation plan, phase 23) ===
#
# A conversation may belong to one of the user's linked accounts on another
# network: an XMPP or Matrix account's one-to-one conversations and rooms, and
# a Mastodon account's direct messages. A hosted Matrix account's rooms and a
# hosted XMPP account's conversations come from core's own engines in the same
# events (phases 24 and 25), so they are held the same way. The account's session in core hands
# what it hears to function_linked_receive as conversation events, and what
# the user does goes out through the account. A room keeps its id on its
# network in the room column; a one-to-one XMPP or Mastodon conversation is
# known by its people. Typing, receipts and presence follow the user's
# switches as on Mochi. A conversation its network encrypts is decrypted and
# encrypted by core, which holds the account's device (phase 27): its messages
# come here readable, those whose keys have not yet come as encrypted with no
# text, filled in once the keys come (decrypted).
# Who may write is the account's server's to decide, so chat's policy does
# not apply; an invitation to a room waits for the user to accept or decline.
# A hosted account's server is this one, so the policy applies there: core's
# XMPP engine asks function_linked_accept before taking a stranger's message.

# The networks a linked account holds conversations on, and those of them with
# typing, read markers and presence.
LINKED_NETWORKS = ("xmpp", "matrix", "mastodon")
LINKED_CHAT = ("xmpp", "matrix")

# The accounts that reach a person on each network an address names.
REACHES = {"fediverse": ("fediverse", "mastodon"), "xmpp": ("xmpp",), "matrix": ("matrix",)}

# How long another network's typing stands with no word that it stopped.
TYPING_HELD = 30

# The longest id a network gives a message or a conversation, and the most
# files a message brings.
REMOTE_MAXIMUM = 2000
FILES_MAXIMUM = 10

def column_add(table, column, ddl):
	if not any([c["name"] == column for c in mochi.db.table(table)]):
		mochi.db.execute("alter table " + table + " add column " + column + " " + ddl)

def chat_schema_linked():
	"""The columns and tables of phase 23, at creation and by the migration
	alike: a conversation's id on its network where it is a room, and whether
	the network encrypts it; whether a message came encrypted; a message's
	further ids on its network (its files, and the id a room gave it); and the
	presence each person on another network last showed."""
	column_add("chats", "room", "text not null default ''")
	column_add("chats", "encrypted", "integer not null default 0")
	column_add("messages", "encrypted", "integer not null default 0")
	mochi.db.execute("create index if not exists chats_room on chats( account, room )")
	mochi.db.execute("create table if not exists parts ( message text not null, remote text not null, kind text not null default 'file', primary key ( message, remote ) )")
	mochi.db.execute("create index if not exists parts_remote on parts( remote )")
	mochi.db.execute("create table if not exists presence ( account text not null, member text not null, status text not null default 'offline', message text not null default '', seen integer not null default 0, primary key ( account, member ) )")

def chat_schema_matrix():
	"""The columns of phase 24, at creation and by the migration alike: a
	reaction's id on Matrix, so withdrawing it there withdraws it here; and
	for a group with people from Matrix, the member whose server relays each
	of them and, on that member's own copy, the room it relays through."""
	column_add("reactions", "remote", "text not null default ''")
	column_add("members", "relay", "text not null default ''")
	column_add("chats", "relay", "text not null default ''")
	mochi.db.execute("create index if not exists reactions_remote on reactions( remote )")
	mochi.db.execute("create index if not exists chats_relay on chats( relay )")

def chat_schema_xmpp():
	"""The columns and table of phase 26, at creation and by the migration
	alike: an XMPP message's encrypted content as it came, kept for a hosted
	account's archive to give its other devices; a member's role in a room on
	another network; and the address each file of a message came or went
	with there, by the id of the message it went in, for the archive."""
	column_add("messages", "payload", "text not null default ''")
	column_add("members", "role", "text not null default ''")
	mochi.db.execute("create table if not exists links ( message text not null, remote text not null default '', url text not null, primary key ( message, url ) )")

def chat_schema_names():
	"""The columns of a group's name, at creation and by the migration alike:
	when the name was set, as its renames order it, and by whom, which breaks
	a tie between renames made in the same second without either having seen
	the other."""
	column_add("chats", "renamed", "integer not null default 0")
	column_add("chats", "renamer", "text not null default ''")

def chat_schema_warning():
	"""The warning a message from a Matrix conversation is shown with, at
	creation and by the migration alike: "distrusted" where it was read from
	a device the user distrusted, "mismatched" from one whose keys are not
	those it was sent with, "unknown" or "forwarded" where its key came from
	no device known to be the sender's (WARNINGS), else empty."""
	column_add("messages", "warning", "text not null default ''")

def chat_schema_history():
	"""The column and tables a span a member's stream lost is fetched again
	with, at creation and by the migration alike: when this server learned
	each member joined, which bounds the history it gives them; the messages
	each sequence of the user's own stream named, which a member that lost a
	span of it asks for; and the spans that could not be fetched, which the
	conversation shows where they were found."""
	column_add("members", "joined", "integer not null default 0")
	mochi.db.execute("create table if not exists sent ( chat text not null, sequence integer not null, message text not null default '', primary key ( chat, sequence, message ) )")
	mochi.db.execute("create table if not exists gaps ( chat text not null, member text not null, created integer not null, primary key ( chat, member, created ) )")

def chat_schema_events():
	"""The columns of schema 24, at creation and by the migration alike: the
	event of each sequence of the user's own stream that changed the chat's
	name or roster, and what it carried and when (sent_record), which a
	member that lost the sequence is answered with (event_history)."""
	column_add("sent", "kind", "text not null default ''")
	column_add("sent", "content", "text not null default ''")

def chat_schema_documents():
	"""The column of a message's file kept as the document it went as to the
	fediverse, at creation and by the migration alike: the attachment it is,
	so an edit uploads again only the files that have none (remote_edit)."""
	column_add("links", "attachment", "text not null default ''")

def chat_schema_spans():
	"""The table of the spans members' streams lost that are still to be
	asked for, at creation and by the migration alike: the sequence the
	asking has reached, the requests it has made, whether every answer so far
	was whole, and when it was last asked, which orders the scheduled runs."""
	mochi.db.execute("create table if not exists spans ( chat text not null, member text not null, first integer not null, last integer not null, next integer not null, requests integer not null default 0, whole integer not null default 1, created integer not null, asked integer not null default 0, primary key ( chat, member, first ) )")

def chat_schema_arrival():
	"""The columns and table of schema 22, at creation and by the migration
	alike: each message's place in the order its chat's messages arrived
	here (message_arrival), and the read watermark in that order; and the
	members pruned from a chat when their host could not be reached
	(error_message_timeout), who are told so if they write to it again."""
	column_add("messages", "arrival", "integer not null default 0")
	column_add("chat_read", "arrival", "integer not null default 0")
	mochi.db.execute("create index if not exists messages_arrival on messages( chat, arrival )")
	mochi.db.execute("create table if not exists pruned ( chat text not null, member text not null, created integer not null, primary key ( chat, member ) )")

def chat_schema_formatted():
	"""The column of schema 28, at creation and by the migration alike:
	whether a message was written in the web composer's formatting, which the
	web shows and notifications and other networks go without (text_plain). A
	message from before it, or from a client or network with no formatting,
	is plain text whatever * or _ it holds."""
	column_add("messages", "formatted", "integer not null default 0")

def chat_schema_plain():
	"""The column of schema 29, at creation and by the migration alike: a
	formatted message's text as it is read (message_plain), which search
	reads in place of its body, so a search finds a literal * the composer
	wrote escaped, or words a marker stands between. Each formatted message
	held already is read once here."""
	column_add("messages", "plain", "text not null default ''")
	for row in mochi.db.rows("select id, body from messages where formatted=1 and body!='' and plain=''") or []:
		mochi.db.execute("update messages set plain=? where id=?", message_plain(row["body"], 1), row["id"])

def chat_schema_quotes():
	"""The table of schema 27, at creation and by the migration alike: the
	received messages whose quotes are still to be read, with the chat and
	member each came from, by which a member's waiting messages are bounded
	(quote_schedule)."""
	mochi.db.execute("create table if not exists quotes ( message text not null primary key, chat text not null, member text not null, created integer not null )")
	mochi.db.execute("create index if not exists quotes_member on quotes( chat, member )")

def chat_schema_retry():
	"""The columns of schema 26, at creation and by the migration alike: how
	many times running a lost span's member could not be reached, and when
	the first of those was, by which the span waits to be asked again and is
	kept as a gap only once HISTORY_PATIENCE has gone (history_span)."""
	column_add("spans", "failures", "integer not null default 0")
	column_add("spans", "failed", "integer not null default 0")

def chat_schema_starter():
	"""The columns of schema 25, at creation and by the migration alike: who
	started a conversation on an account - the person whose note made it, or
	the user - and when, which bounds how many a person starts a day
	(direct_received). One made before names no one."""
	column_add("chats", "starter", "text not null default ''")
	column_add("chats", "started", "integer not null default 0")

def chat_schema_pair():
	"""The column of schema 23, at creation and by the migration alike:
	whether a chat is between two people (chat_pair), each side naming it for
	the other and taking no one else, or a group, whose name is shared and
	which takes members however few are left in it. Kept from when the chat
	was made, and travelling with its roster to the other members."""
	column_add("chats", "pair", "integer not null default 0")

def chat_schema_encryption():
	"""The column of phase 27, at creation and by the migration alike: the
	encrypted content a file went as to an XMPP conversation, which a hosted
	account's archive gives its other devices."""
	column_add("links", "payload", "text not null default ''")

# The largest encrypted content kept with a message.
PAYLOAD_MAXIMUM = 65536

# A reaction's emoji on Matrix, as chat's web client shows each, and the
# reactions read back by their emoji.
REACTION_EMOJI = {"like": "👍", "dislike": "👎", "laugh": "😂", "amazed": "😮", "love": "😍", "sad": "😢", "angry": "😡", "agree": "🤝", "disagree": "🙅"}
REACTION_NAMES = dict([(emoji, name) for name, emoji in REACTION_EMOJI.items()] + [("❤", "love"), ("😆", "laugh"), ("😮", "amazed"), ("😲", "amazed"), ("😠", "angry")])

def reaction_name(emoji):
	"""The reaction an emoji on Matrix is, or '' for one chat has none for."""
	return REACTION_NAMES.get(str(emoji or "").replace("\ufe0f", "").strip(), "")

# --- Accounts ---

def account_network(account):
	"""The network an account holds conversations on, or ''."""
	if not account:
		return ""
	if account.get("hosted"):
		if account.get("type") in ("matrix", "xmpp"):
			return account["type"]
		return "fediverse" if account.get("type") in CHAT_NETWORKS and account.get("url") and account.get("kind") != "group" else ""
	return account.get("type", "") if account.get("type") in LINKED_NETWORKS else ""

def chat_accounts():
	"""The accounts conversations are had through, each with its network: the
	user's hosted fediverse, Matrix and XMPP accounts and their linked XMPP,
	Matrix and Mastodon accounts, as enabled."""
	out = []
	seen = {}
	social = [account for account in (mochi.account.list("social") or []) if account.get("type") == "mastodon"]
	engines = [account for account in (mochi.account.list("network") or []) if account.get("hosted") and account.get("type") in ("matrix", "xmpp")]
	for account in hosted_accounts() + engines + list(mochi.account.list("chat") or []) + social:
		network = account_network(account)
		if network and account["id"] not in seen and account.get("enabled", 1) != 0:
			seen[account["id"]] = True
			account["network"] = network
			out.append(account)
	return out

# The provider an existing account on a network is linked through, where it
# is not the network's own name.
LINKED_THROUGH = {"fediverse": "mastodon"}

def networks_offered(names):
	"""Of the networks named, those the server offers the user an account on:
	it hosts accounts there, or an existing one there may be linked. New chat
	shows a way to set one up on each the user has no account on."""
	hosted = mochi.account.networks() or []
	linkable = [p.get("type") for p in (mochi.account.providers() or []) if p.get("link")]
	return [n for n in names if n in hosted or LINKED_THROUGH.get(n, n) in linkable]

def account_entry(account):
	"""An account as the client lists it."""
	return {"id": account["id"], "identifier": account.get("identifier", ""), "network": account["network"]}

def chat_identity():
	"""The user's own identity, for a function core calls with no action."""
	for e in mochi.entity.owned() or []:
		if e.get("class") == "person":
			return e
	return None

def linked_person(network, address):
	"""A person on a linked account's network by an address as typed or as a
	messaging address gives it - xmpp:name@host, @name:host or
	matrix:u/name:host, acct:name@host - in the form chat keeps; None where it
	is not one."""
	value = str(address or "").strip().split("?")[0]
	lower = value.lower()
	if network == "xmpp":
		if lower.startswith("xmpp:"):
			value = value[5:]
		if value.count("@") != 1 or "/" in value or " " in value or len(value) > 500 or value.startswith("@") or value.endswith("@"):
			return None
		return "xmpp:" + value.lower()
	if network == "matrix":
		if lower.startswith("matrix:u/"):
			value = "@" + value[9:]
		if not value.startswith("@") or value.count(":") < 1 or " " in value or len(value) > 255:
			return None
		return value
	if network == "mastodon":
		if lower.startswith("acct:"):
			value = value[5:]
		value = value.lstrip("@")
		if value.count("@") != 1 or " " in value or len(value) > 300 or value.endswith("@"):
			return None
		return "acct:" + value.lower()
	return None

def linked_typed(network, address):
	"""A person as the user typed them for an account on the network: as
	linked_person reads them, and on Matrix also name@host or @name@host, the
	only person either can mean there. Not for an address whose network is
	unknown, where name@host is an XMPP one."""
	person = linked_person(network, address)
	if person or network != "matrix":
		return person
	value = str(address or "").strip()
	if value.startswith("@"):
		value = value[1:]
	if value.count("@") != 1:
		return None
	name, host = value.split("@")
	if not name or not host or ":" in name:
		return None
	return linked_person(network, "@" + name + ":" + host)

def linked_room_address(network, address):
	"""A Matrix room's address (#alias:host, !id:host, or a matrix: address of
	either), or None. An XMPP room's address looks like a person's, so it is
	told apart by asking."""
	if network != "matrix":
		return None
	value = str(address or "").strip().split("?")[0]
	lower = value.lower()
	if lower.startswith("matrix:r/"):
		value = "#" + value[9:]
	elif lower.startswith("matrix:roomid/"):
		value = "!" + value[14:]
	if (value.startswith("#") or value.startswith("!")) and ":" in value and " " not in value and len(value) <= 255:
		return value
	return None

def linked_self(account):
	"""The account as chat knows its people."""
	identifier = str(account.get("identifier", "") or "")
	if account.get("network") == "xmpp":
		return "xmpp:" + identifier.lower()
	if account.get("network") == "mastodon":
		return "acct:" + identifier.lstrip("@").lower()
	return identifier

def linked_chat_make(account, name, room, me, my_name, people, status="active"):
	"""Make a conversation on a linked account: the user and the people its
	members, a room keeping its id."""
	chat = mochi.uid()
	mochi.db.execute("insert into chats ( id, name, key, updated, account, kind, room, status, pair ) values ( ?, ?, ?, ?, ?, '', ?, ?, ? )", chat, text_cut(name, 200), mochi.random.alphanumeric(16), mochi.time.now(), account["id"], room, status, 1 if not room and len(people) == 1 else 0)
	mochi.db.execute("insert or ignore into members ( chat, member, name ) values ( ?, ?, ? )", chat, me, my_name)
	for person in people:
		mochi.db.execute("insert or ignore into members ( chat, member, name ) values ( ?, ?, ? )", chat, person[0], text_cut(person[1], 200))
	chats_changed()
	return mochi.db.row("select * from chats where id=?", chat)

def linked_join(a, account, address):
	"""Join a room by its address, its conversation readied first. The join
	brings the occupants' presences at once, each with their role, and
	linked_member keeps only those of a conversation it finds, so one made
	after the join would lose them. The readied conversation is 'joining': it
	keeps the room's members, and nothing else finds it - not the user's list,
	which has the user only once joined, and not the messages, receipts and
	typing linked_find places, so an XMPP address that turns out to be a
	person's has its messages reach the one-to-one conversation meanwhile. A
	room the network names otherwise (a Matrix alias's id), or one a sync or a
	message made a conversation for meanwhile, is joined under that
	conversation. One readied by an earlier attempt that never finished is
	taken up again. Answers what the join answered and the conversation, or
	the answer and None when the join failed, with what was readied undone."""
	me = a.user.identity.id
	my_name = a.user.identity.name
	# The room's conversation, where there is one. A one-to-one conversation
	# with the address (a person's, or a room once taken for one) is left to
	# its own messages, and the room readied beside it.
	held = linked_room_chat(account, address)
	readied = None
	left = None
	present = False
	if held:
		# A room left or invited to is taken back for the join, so its members
		# are kept.
		if held["status"] != "active":
			left = held["status"]
			present = mochi.db.exists("select 1 from members where chat=? and member=?", held["id"], me)
			linked_rejoin(held, me, my_name)
	else:
		readied = mochi.db.row("select * from chats where account=? and room=? and status='joining' order by updated desc limit 1", account["id"], address)
		if not readied:
			readied = {"id": mochi.uid()}
			mochi.db.execute("insert into chats ( id, name, key, updated, account, kind, room, status ) values ( ?, ?, ?, ?, ?, '', ?, 'joining' )", readied["id"], text_cut(address, 200), mochi.random.alphanumeric(16), mochi.time.now(), account["id"], address)
	joined = mochi.account.room.join(account["id"], address)
	if not joined or not joined.get("conversation"):
		if readied:
			linked_unready(readied["id"])
		elif left:
			mochi.db.execute("update chats set status=? where id=?", left, held["id"])
			if not present:
				mochi.db.execute("delete from members where chat=? and member=?", held["id"], me)
		return joined, None
	if not readied:
		return joined, mochi.db.row("select * from chats where id=?", held["id"])
	conversation = str(joined["conversation"])
	name = str(joined.get("name", "") or "")
	other = linked_room_chat(account, conversation)
	if other and other["id"] != readied["id"]:
		# Joined under a conversation already here: it takes the members the
		# join brought.
		for m in mochi.db.rows("select member, name, role from members where chat=?", readied["id"]) or []:
			mochi.db.execute("insert into members ( chat, member, name, role ) values ( ?, ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name, role=excluded.role", other["id"], m["member"], m["name"], m["role"])
		linked_unready(readied["id"])
		if other["status"] != "active":
			linked_rejoin(other, me, my_name)
		return joined, mochi.db.row("select * from chats where id=?", other["id"])
	if not mochi.db.exists("select 1 from chats where id=?", readied["id"]):
		# Readied by another attempt that has since failed and undone it.
		return joined, other or linked_chat_make(account, name or address, conversation, me, my_name, [])
	mochi.db.execute("update chats set room=?, updated=? where id=?", conversation, mochi.time.now(), readied["id"])
	if name:
		mochi.db.execute("update chats set name=? where id=?", text_cut(name, 200), readied["id"])
	linked_rejoin(readied, me, my_name)
	return joined, mochi.db.row("select * from chats where id=?", readied["id"])

def linked_unready(chat):
	"""A conversation readied for a join that did not happen, gone. One a sync
	has meanwhile shown the account to be in is kept."""
	if mochi.db.exists("select 1 from chats where id=? and status='joining'", chat):
		mochi.db.execute("delete from members where chat=?", chat)
		mochi.db.execute("delete from chats where id=?", chat)

def chat_create_linked(a, account, name, addresses):
	"""A conversation on a linked account: a room joined by its address, a
	one-to-one conversation with one person (the one there is, where there is
	one), or a new room with several."""
	network = account["network"]
	me = a.user.identity.id
	if not addresses:
		a.error.label(400, "errors.cannot_chat_with_yourself")
		return
	# A room, joined by its address.
	if len(addresses) == 1 and network in LINKED_CHAT:
		address = linked_room_address(network, addresses[0])
		if not address and network == "xmpp":
			address = linked_person(network, addresses[0])
		joined, chat = linked_join(a, account, address) if address else (None, None)
		if chat:
			return {"data": {"id": chat["id"], "name": chat["name"], "members": []}}
		# A room that would not have the account is no person to talk to.
		if joined and joined.get("refused"):
			a.error.label(502, "errors.join_failed")
			return
		if linked_room_address(network, addresses[0]):
			a.error.label(404, "errors.person_not_found_on_network")
			return
	people = []
	for address in addresses:
		person = linked_typed(network, address)
		if not person:
			a.error.label(404, "errors.person_not_found_on_network")
			return
		if person != linked_self(account) and person not in people:
			people.append(person)
	# No one but the account itself: not a conversation.
	if not people:
		a.error.label(400, "errors.cannot_chat_with_yourself")
		return
	if len(people) > DIRECT_MAXIMUM:
		a.error.label(400, "errors.too_many_members", maximum=DIRECT_MAXIMUM)
		return
	if len(people) == 1:
		existing = remote_conversation(account["id"], people)
		if existing:
			return {"data": {"id": existing["id"], "name": existing["name"], "members": []}}
	elif not mochi.text.valid(name, "display"):
		a.error.label(400, "errors.invalid_chat_name")
		return
	if network == "mastodon":
		named = []
		for person in people:
			found = mochi.account.resolve(person[5:])
			if not found or found.get("network") != "fediverse":
				a.error.label(404, "errors.person_not_found_on_network")
				return
			label = str(found.get("name", "") or "").strip()
			named.append((person, label if mochi.text.valid(label, "display") else person[5:]))
		chat = linked_chat_make(account, named[0][1] if len(named) == 1 else name, "", me, a.user.identity.name, named)
		return {"data": {"id": chat["id"], "name": chat["name"], "members": [{"id": p[0], "name": p[1]} for p in named]}}
	made = mochi.account.room.create(account["id"], [p[len("xmpp:"):] if network == "xmpp" else p for p in people], name=name if len(people) > 1 else "")
	if not made or not made.get("conversation"):
		a.error.label(404, "errors.person_not_found_on_network")
		return
	named = []
	for p in listed(made.get("people")):
		label = str(p.get("name", "") or "")
		named.append((str(p["id"]), label if mochi.text.valid(label, "display") else str(p["id"])))
	room = str(made["conversation"]) if network == "matrix" or made.get("room") else ""
	label = named[0][1] if len(named) == 1 else name
	# The account's sync may bring the new room before its answer does, and
	# make the conversation for it first.
	chat = mochi.db.row("select * from chats where account=? and room=?", account["id"], room) if room else None
	if chat:
		mochi.db.execute("update chats set name=? where id=?", text_cut(label, 200), chat["id"])
		for person in named:
			mochi.db.execute("insert or ignore into members ( chat, member, name ) values ( ?, ?, ? )", chat["id"], person[0], text_cut(person[1], 200))
	else:
		chat = linked_chat_make(account, label, room, me, a.user.identity.name, named)
	# A room made for one person is the one-to-one conversation with them.
	if room and len(named) == 1:
		mochi.db.execute("update chats set kind='direct' where id=?", chat["id"])
	return {"data": {"id": chat["id"], "name": text_cut(label, 200), "members": [{"id": p[0], "name": p[1]} for p in named]}}

def linked_rejoin(chat, me, my_name):
	"""A conversation the user left that its network still carries is theirs
	again."""
	mochi.db.execute("update chats set status='active' where id=?", chat["id"])
	mochi.db.execute("insert or ignore into members ( chat, member, name ) values ( ?, ?, ? )", chat["id"], me, my_name)
	chats_changed()

def linked_find(account, conversation):
	"""The conversation on an account an id names: a room by its id, else a
	one-to-one conversation by its person."""
	conversation = str(conversation or "")
	if not conversation:
		return None
	room = linked_room_chat(account, conversation)
	if room:
		return room
	found = remote_conversation(account["id"], [conversation])
	return mochi.db.row("select * from chats where id=?", found["id"]) if found else None

def linked_room_chat(account, room):
	"""The conversation on an account for a room by its id, the active one
	first. One readied for a join still under way is not yet anyone's."""
	return mochi.db.row("select * from chats where account=? and room=? and status!='joining' order by status='active' desc, updated desc limit 1", account["id"], room)

def linked_target(chat):
	"""A conversation's id on its network: a room's, else its one person's."""
	if chat.get("room"):
		return chat["room"]
	people = [m["member"] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if not mochi.text.valid(m["member"], "entity")]
	return people[0] if len(people) == 1 else ""

def linked_message_of(account, remote):
	"""A message of a conversation on an account by its id on the network, or
	by one of its further ids."""
	remote = str(remote or "")
	if not remote:
		return None
	found = mochi.db.row("select m.* from messages m join chats c on c.id=m.chat where c.account=? and m.remote=?", account["id"], remote)
	if found:
		return found
	return mochi.db.row("select m.* from parts p join messages m on m.id=p.message join chats c on c.id=m.chat where c.account=? and p.remote=?", account["id"], remote)

def linked_remote(chat_id, message_id):
	"""The id on the network of a message of a conversation, or ''."""
	if not message_id:
		return ""
	row = mochi.db.row("select remote from messages where id=? and chat=?", message_id, chat_id)
	return row["remote"] if row else ""

def linked_local(chat_id, remote):
	"""The message of a conversation a network id names, its own or one of its
	further ids - in an XMPP room the id the room gave it - or None."""
	if not remote:
		return None
	found = mochi.db.row("select id, thread from messages where chat=? and remote=?", chat_id, remote)
	if found:
		return found
	return mochi.db.row("select m.id, m.thread from parts p join messages m on m.id=p.message where m.chat=? and p.remote=?", chat_id, remote)

def linked_reference(chat, account, message_id):
	"""The id a message is named by on its network when replying or reacting
	to it: in an XMPP room the id the room gave it, else its own."""
	if account["network"] == "xmpp" and chat.get("room") and message_id:
		row = mochi.db.row("select remote from parts where message=? and kind='archive'", message_id)
		if row:
			return row["remote"]
	return linked_remote(chat["id"], message_id)

# --- What arrives ---

def function_linked_receive(context, account, network, events):
	"""The events a linked account's session heard: messages, their edits and
	withdrawals, typing, receipts, presence, rooms and their members, and
	invitations, each in its conversation."""
	account = mochi.account.get(account)
	if not account or account.get("type") != network or network not in LINKED_NETWORKS or account_network(account) != network:
		return None
	account["network"] = network
	identity = chat_identity()
	if not identity:
		return None
	# The text the user's own messages went out as, by id, for the echoes of
	# the batch (linked_received).
	sent = {}
	for event in events or []:
		if type(event) != "dict":
			continue
		kind = str(event.get("kind", "") or "")
		if kind == "session":
			if network in LINKED_CHAT:
				mochi.account.presence(account["id"], chat_switch(mochi.user.preference, "presence"))
		elif kind == "message":
			linked_received(account, identity, event, sent)
		elif kind == "decrypted":
			linked_decrypted(account, identity, event)
		elif kind == "edit":
			linked_edited(account, identity, event)
		elif kind == "delete":
			linked_withdrawn(account, identity, event)
		elif kind == "reaction":
			linked_reacted(account, identity, event)
		elif kind == "sent":
			linked_sent(account, event)
		elif kind == "typing":
			linked_typing(account, event)
		elif kind == "receipt":
			linked_receipt(account, event)
		elif kind == "presence":
			linked_presence(account, event)
		elif kind == "room":
			linked_room(account, identity, event)
		elif kind == "member":
			linked_member(account, event)
		elif kind == "invite":
			linked_invite(account, identity, event)
		elif kind == "named":
			linked_named(account, event)
		elif kind == "verification":
			linked_verification(account, event)
	return None

def function_linked_accept(context, account, network, person):
	"""Whether someone on another network may write to one of the user's
	hosted accounts, which core's engine asks before taking a message from
	someone not among the account's contacts: chat's acceptance rule."""
	account = mochi.account.get(account)
	identity = chat_identity()
	if not account or not account.get("hosted") or account_network(account) != network or not identity:
		return False
	return invite_accepted(mochi.user.preference, identity["id"], str(person or ""))

def function_linked_archive(context, account, network, conversation, start, end, after, before, last, maximum):
	"""A page of a hosted XMPP account's archive, which core's engine answers a
	client's archive query from (phase 26): the messages of the account's
	one-to-one conversations, or of the one with a person, between two times;
	from the message an archive id names or up to it, either inclusive, else
	the latest where last and the earliest otherwise. Each with its id in the
	archive, its id on the network, the person, whether the account sent it,
	its text as it stands, when, the message it replies to, its encrypted
	content and its files; with whether more lie beyond the page and whether
	the message named was found. A withdrawn message is left out."""
	account = mochi.account.get(account)
	identity = chat_identity()
	if not account or not account.get("hosted") or account_network(account) != "xmpp" or network != "xmpp" or not identity:
		return None
	me = identity["id"]
	maximum = min(maximum, 250) if type(maximum) == "int" and maximum >= 0 else 50
	person = linked_person("xmpp", conversation) if conversation else None
	chats = {}
	for c in mochi.db.rows("select id from chats where account=? and room=''", account["id"]) or []:
		others = [m["member"] for m in mochi.db.rows("select member from members where chat=? and member!=?", c["id"], me) or []]
		if len(others) == 1 and (not person or others[0] == person):
			chats[c["id"]] = others[0]
	mark = str(after or before or "")
	if not chats:
		return {"messages": [], "more": False, "found": not mark}
	where = "chat in (" + ",".join(["?"] * len(chats)) + ") and id not in (select message from deletions) and (body!='' or payload!='' or id in (select message from links))"
	values = list(chats.keys())
	if type(start) == "int" and start > 0:
		where += " and created>=?"
		values.append(start)
	if type(end) == "int" and end > 0:
		where += " and created<=?"
		values.append(end)
	anchor = None
	if mark:
		anchor = mochi.db.row("select m.chat, m.created, m.rowid as place from parts p join messages m on m.id=p.message where p.kind='archive' and p.remote=?", mark) or mochi.db.row("select chat, created, rowid as place from messages where id=?", mark)
		if not anchor or anchor["chat"] not in chats:
			return {"messages": [], "more": False, "found": False}
	order = "asc"
	if after:
		where += " and (created>? or (created=? and rowid>=?))"
		values += [anchor["created"], anchor["created"], anchor["place"]]
	elif before:
		where += " and (created<? or (created=? and rowid<=?))"
		values += [anchor["created"], anchor["created"], anchor["place"]]
		order = "desc"
	elif last == True:
		order = "desc"
	extra = 1 if anchor else 0
	rows = mochi.db.rows("select rowid as place, * from messages where " + where + " order by created " + order + ", rowid " + order + " limit ?", *(values + [maximum + extra + 1])) or []
	more = len(rows) > maximum + extra
	rows = rows[:maximum + extra]
	if order == "desc":
		rows = reversed(rows)
	return {"messages": [linked_archive_entry(chats[m["chat"]], me, m) for m in rows], "more": more, "found": True}

def linked_archive_entry(person, me, message):
	"""A message as a hosted XMPP account's archive gives it."""
	archive = mochi.db.row("select remote from parts where message=? and kind='archive'", message["id"])
	reply = linked_remote(message["chat"], message["reply"]) if message.get("reply") else ""
	files = [{"id": link["remote"], "url": link["url"], "payload": link["payload"]} for link in mochi.db.rows("select remote, url, payload from links where message=? order by rowid", message["id"]) or []]
	return {"archive": archive["remote"] if archive else message["id"], "id": message["remote"], "person": person, "own": message["member"] == me, "body": message_outward(message["body"], message.get("formatted")), "created": message["created"], "reply": reply, "payload": message.get("payload", "") or "", "files": files}

def linked_name(value, fallback):
	"""A name an event gives, where it is one to show."""
	name = text_cut(str(value or "").strip(), 200)
	return name if name and mochi.text.valid(name, "display") else text_cut(str(fallback), 200)

def linked_body(account, chat, event):
	"""A message's text: a Mastodon status's HTML as text, without the
	mentions of the conversation's people it begins with."""
	if account["network"] != "mastodon":
		return str(event.get("body", "") or "")
	text = html_text(event.get("html", ""))
	people = ["@" + m["member"][len("acct:"):] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if m["member"].startswith("acct:")] + ["@" + linked_self(account)[len("acct:"):]]
	short = [p.split("@")[1] for p in people if p.count("@") == 2]
	for _ in range(DIRECT_MAXIMUM + 1):
		words = text.split(" ", 1)
		head = words[0].lower()
		if head in [p.lower() for p in people] or head.lstrip("@") in short:
			text = words[1].strip() if len(words) > 1 else ""
		else:
			break
	return text

# The warnings core reads a Matrix message with: from a device the user
# distrusted, one whose keys do not match, no device known to be the
# sender's, and a key passed on by no device of theirs.
WARNINGS = ("distrusted", "mismatched", "unknown", "forwarded")

def linked_warning(event):
	"""The warning a message from another network is shown with, or empty."""
	warning = str(event.get("warning", "") or "")
	return warning if warning in WARNINGS else ""

# How many of the account's own messages from the last ten minutes, still
# without their network id, an echo is matched against, newest first.
ECHO_CANDIDATES = 50

def linked_received(account, identity, event, sent=None):
	"""A message: kept in its conversation, which is made where it is new, and
	the user told; one the user sent from elsewhere is theirs."""
	network = account["network"]
	remote = str(event.get("id", "") or "")[:REMOTE_MAXIMUM]
	if not remote or linked_message_of(account, remote):
		return
	own = event.get("own") == True
	sender = str(event.get("from", "") or "")[:REMOTE_MAXIMUM]
	me = identity["id"]
	if network == "mastodon":
		people = []
		for p in listed(event.get("people")):
			person = linked_person("mastodon", str(p))
			if person and person != linked_self(account) and person not in people:
				people.append(person)
		people = people[:DIRECT_MAXIMUM]
		if not people:
			return
		found = remote_conversation(account["id"], people)
		chat = mochi.db.row("select * from chats where id=?", found["id"]) if found else None
		if not chat:
			named = [(p, linked_name(event.get("name"), p[5:]) if p == sender else p[5:]) for p in people]
			chat = linked_chat_make(account, named[0][1] if len(named) == 1 else ", ".join([n[1] for n in named]), "", me, identity.get("name", ""), named)
	else:
		conversation = str(event.get("conversation", "") or "")[:REMOTE_MAXIMUM]
		if not conversation:
			return
		chat = linked_find(account, conversation)
		if not chat:
			if network == "matrix" or event.get("room") == True:
				chat = linked_chat_make(account, linked_name(event.get("name"), conversation), conversation, me, identity.get("name", ""), [])
			else:
				chat = linked_chat_make(account, linked_name(event.get("name"), conversation[len("xmpp:"):]), "", me, identity.get("name", ""), [(conversation, linked_name(event.get("name"), conversation[len("xmpp:"):]))])
	if chat["status"] == "invited":
		return
	if chat["status"] != "active":
		linked_rejoin(chat, me, identity.get("name", ""))
	member = me if own else sender
	if not own:
		if not sender:
			return
		mochi.db.execute("insert or ignore into members ( chat, member, name ) values ( ?, ?, ? )", chat["id"], sender, linked_name(event.get("name"), sender))
	name = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)
	name = name["name"] if name else ""
	encrypted = event.get("encrypted") == True
	# How it came: 0 readable, 1 encrypted, 2 encrypted before the account's
	# device was made, 3 encrypted for other devices only, 4 from a device
	# whose key changed from the one the user decided on, 5 from a device the
	# user distrusted. The last four are not read here.
	sealed = 1 if encrypted else 0
	if encrypted and network == "xmpp":
		sealed = {"before": 2, "excluded": 3, "changed": 4, "distrusted": 5}.get(event.get("unreadable"), 1)
	body = message_cut(linked_body(account, chat, event))
	if body and not mochi.text.valid(body, "text"):
		return
	created = event.get("created", 0)
	now = mochi.time.now()
	if type(created) != "int" or created > now + 86400 or created < now - 31536000 * 20:
		created = now
	# What this account sent from here, coming back before its id was kept:
	# as it went out, plain where the composer formatted it. A batch reads
	# each candidate's text once (sent), however many of its own come back.
	if own and body:
		for echo in mochi.db.rows("select id, body, formatted from messages where chat=? and member=? and remote='' and created>=? order by created desc limit ?", chat["id"], me, now - 600, ECHO_CANDIDATES) or []:
			outward = sent.get(echo["id"]) if sent != None else None
			if outward == None:
				outward = message_outward(echo["body"], echo["formatted"])
				if sent != None:
					sent[echo["id"]] = outward
			if message_returned(body, outward, network):
				mochi.db.execute("update messages set remote=? where id=?", remote, echo["id"])
				return
	id = mochi.uid()
	files = [f for f in listed(event.get("files")) if type(f) == "dict"][:FILES_MAXIMUM]
	body = linked_fetched(account, chat, id, remote, files, body)
	if not body and not files and not encrypted:
		return
	thread = ""
	root = linked_local(chat["id"], str(event.get("thread", "") or ""))
	if root and not root["thread"]:
		thread = root["id"]
	reply = linked_local(chat["id"], str(event.get("reply", "") or ""))
	# An XMPP message's encrypted content as it came, for a hosted account's
	# archive (phase 26).
	payload = str(event.get("payload", "") or "") if encrypted and network == "xmpp" else ""
	if len(payload) > PAYLOAD_MAXIMUM:
		payload = ""
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, remote, encrypted, thread, payload, warning, arrival ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? )", id, chat["id"], member, name, body, created, reply["id"] if reply else None, remote, sealed, thread, payload, linked_warning(event), message_arrival(chat["id"]))
	if network == "xmpp":
		for f in files:
			link = str(f.get("url", "") or "")
			if remote_ok(link):
				mochi.db.execute("insert or ignore into links ( message, remote, url ) values ( ?, '', ? )", id, link[:REMOTE_MAXIMUM])
	archive = str(event.get("archive", "") or "")[:REMOTE_MAXIMUM]
	if archive and archive != remote:
		mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'archive' )", id, archive)
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])
	# An XMPP person encrypts conversation by conversation, so a one-to-one
	# conversation is encrypted while their latest message is.
	if network == "xmpp" and not chat.get("room") and not own and bool(chat.get("encrypted")) != encrypted:
		mochi.db.execute("update chats set encrypted=? where id=?", 1 if encrypted else 0, chat["id"])
	chat_fire("messages", "insert", id)
	# History from before the account's device was made, which can never be
	# read here, is not news.
	if not own and sealed != 2:
		# A message whose keys have not yet come has no text to show.
		kept = len(attachment_list("chat/" + chat["id"] + "/" + id, chat["id"]) or [])
		notify("message", chat["id"], mochi.app.label("notifications.title.message"), message_notice(name, body, kept, sealed=not body and not files), "/chat/" + chat["id"], chat["name"], event_id="message:" + id)

def linked_fetched(account, chat, id, remote, files, body):
	"""The files a message came with, fetched through the account and kept as
	the message's attachments; the address of one that could not be is added
	to its text, which is answered. The message is named by its id on the
	network, so a file it carried encrypted opens with its own key."""
	object = "chat/" + chat["id"] + "/" + id
	for f in files:
		link = str(f.get("url", "") or "")
		if not remote_ok(link):
			continue
		fetched = mochi.account.media(account["id"], link, event=remote)
		kept = None
		if fetched and fetched.get("status") == 200 and fetched.get("data"):
			kept = attachment_create(object, text_cut(str(f.get("name", "") or "file"), 200), fetched["data"], content_type=str(fetched.get("type", "") or f.get("type", "") or "").split(";")[0], description=text_cut(str(f.get("description", "") or ""), 1000))
		if not kept:
			body = message_cut((body + "\n" + link).strip())
	return body

def linked_decrypted(account, identity, event):
	"""A message that came encrypted before its keys did, now that they have
	come: its text and its files, where it is still waiting for them."""
	message = linked_message_of(account, event.get("id"))
	if not message or not message.get("encrypted") or message["body"] or mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		return
	if mochi.db.exists("select 1 from attachments where object=?", "chat/" + message["chat"] + "/" + message["id"]):
		return
	chat = mochi.db.row("select * from chats where id=?", message["chat"])
	if not chat:
		return
	body = message_cut(linked_body(account, chat, event))
	if body and not mochi.text.valid(body, "text"):
		return
	files = [f for f in listed(event.get("files")) if type(f) == "dict"][:FILES_MAXIMUM]
	body = linked_fetched(account, chat, message["id"], message["remote"], files, body)
	if not body and not files:
		return
	mochi.db.execute("update messages set body=?, warning=?, plain=? where id=?", body, linked_warning(event), message_plain(body, message.get("formatted")), message["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message["id"])

def linked_verification(account, event):
	"""A Matrix account's emoji verification changed, as core tells it: the
	user's open pages are told to read the verifications again, rather than
	asking every few seconds. A frame of its own, like typing, since chat
	keeps no row for it."""
	flow = str(event.get("flow", "") or "")
	phase = str(event.get("phase", "") or "")
	if not flow or phase not in ("requested", "ready", "compare", "confirmed", "done", "cancelled"):
		return
	chat_websocket(USER_KEY, {"event": "verification", "account": account["id"], "flow": flow, "phase": phase})

def linked_sender(identity, event):
	"""Who an event says acted: the user where it was them."""
	return identity["id"] if event.get("own") == True else str(event.get("from", "") or "")

def linked_edited(account, identity, event):
	"""A new version of a message, from whoever sent it. An XMPP message that
	came encrypted is changed only by a version that came encrypted too: one
	in the clear is anyone's on the way. Core says how each came."""
	message = linked_message_of(account, event.get("id"))
	if not message or mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		return
	sender = linked_sender(identity, event)
	if sender and message["member"] != sender:
		return
	if account["network"] == "xmpp" and message.get("encrypted") and event.get("encrypted") == False:
		return
	chat = mochi.db.row("select * from chats where id=?", message["chat"])
	body = message_cut(linked_body(account, chat, event))
	if not body or not mochi.text.valid(body, "text") or body == message["body"]:
		return
	# The user's own message comes back from the network as the text it went
	# as (message_outward), trimmed on Mastodon: that is no new version, and
	# taking it would lose the formatting kept here. Another's is theirs as
	# it comes.
	if event.get("own") == True and message_returned(body, message_outward(message["body"], message.get("formatted")), account["network"]):
		return
	# The warning is the new version's: the text shown is the one it came
	# with. A version written on the network is its plain text.
	mochi.db.execute("update messages set body=?, edited=?, warning=?, formatted=0, plain='' where id=?", body, edit_time(message["edited"]), linked_warning(event), message["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message["id"])

def linked_withdrawn(account, identity, event):
	"""A message withdrawn: by whoever sent it, or in a room by the room's
	moderation, which core marks (moderated) where the room said so from its
	own address, or on Matrix where the room's rules allowed its sender; or a
	reaction withdrawn, by the id it has on Matrix."""
	remote = str(event.get("id", "") or "")
	reacted = mochi.db.row("select r.chat, r.message, r.member from reactions r join chats c on c.id=r.chat where c.account=? and r.remote=?", account["id"], remote) if remote else None
	if reacted:
		message_reaction_set(reacted["chat"], reacted["message"], reacted["member"], "", None)
		return
	message = linked_message_of(account, event.get("id"))
	if not message:
		return
	chat = mochi.db.row("select * from chats where id=?", message["chat"])
	sender = linked_sender(identity, event)
	moderated = event.get("moderated")
	if moderated == True:
		# The room's own word, for a message of that room alone.
		if not chat.get("room") or chat["room"] != str(event.get("conversation", "") or ""):
			return
	elif moderated == None:
		# A core that does not yet say which withdrawals are moderation: the
		# rule before it did.
		if sender and message["member"] != sender and not chat.get("room"):
			return
	elif sender and message["member"] != sender:
		return
	message_delete_apply(message["chat"], message["id"], sender or message["member"], mochi.time.now())

def linked_reacted(account, identity, event):
	"""A reaction to a message: kept as one of chat's with the id it has on its
	network. A reaction chat has no name for is passed over; on XMPP, where a
	person's reactions to a message come whole, none withdraws theirs."""
	message = linked_message_of(account, event.get("id"))
	given = str(event.get("reaction", "") or "")
	reaction = reaction_name(given)
	if not message:
		return
	member = linked_sender(identity, event)
	row = mochi.db.row("select name from members where chat=? and member=?", message["chat"], member)
	if not row:
		return
	if not given and account["network"] == "xmpp":
		message_reaction_set(message["chat"], message["id"], member, row["name"], None)
		return
	if not reaction:
		return
	if message_reaction_set(message["chat"], message["id"], member, row["name"], reaction):
		mochi.db.execute("update reactions set remote=? where chat=? and message=? and member=?", str(event.get("event", "") or "")[:REMOTE_MAXIMUM], message["chat"], message["id"], member)

def linked_sent(account, event):
	"""The id a room gave a message the user sent, by which the room knows it.
	The room's copy can come back before the send has kept the message's own
	id, so the message is also found by the key chat sent it under."""
	chat = linked_find(account, event.get("conversation"))
	archive = str(event.get("archive", "") or "")[:REMOTE_MAXIMUM]
	if not chat or not archive:
		return
	remote = str(event.get("id", "") or "")
	message = linked_local(chat["id"], remote) or linked_keyed(chat["id"], remote)
	if message:
		mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'archive' )", message["id"], archive)

def linked_keyed(chat_id, remote):
	"""The message of a conversation an id names that chat sent it under -
	chat| and the message's id, then a file's - which XMPP keeps as the
	message's id; or None."""
	keyed = remote.split("|")
	if len(keyed) < 2 or keyed[0] != "chat" or not mochi.text.valid(keyed[1], "id"):
		return None
	return mochi.db.row("select id, thread from messages where chat=? and id=?", chat_id, keyed[1])

def linked_typing(account, event):
	"""Someone typing in a conversation, or stopped: shown on its open tabs."""
	chat = linked_find(account, event.get("conversation"))
	member = str(event.get("from", "") or "")
	if not chat_active(chat) or not member:
		return
	row = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)
	chat_websocket(chat["key"], {"event": "typing", "member": member, "name": row["name"] if row else member, "at": mochi.time.now(), "typing": event.get("typing") != False, "held": TYPING_HELD})

def linked_receipt(account, event):
	"""How far a member has received or read a conversation, by the message
	they name."""
	chat = linked_find(account, event.get("conversation"))
	member = str(event.get("from", "") or "")
	if not chat_active(chat) or not member:
		return
	message = linked_message_of(account, event.get("id"))
	if not message or message["chat"] != chat["id"]:
		return
	at = message["created"]
	displayed = at if event.get("displayed") == True else 0
	mochi.db.execute("insert into receipts ( chat, member, delivered, displayed ) values ( ?, ?, ?, ? ) on conflict ( chat, member ) do update set delivered=max(delivered, excluded.delivered), displayed=max(displayed, excluded.displayed)", chat["id"], member, at, displayed)
	chat_fire("receipts", "update", chat["id"] + "/" + member)

def linked_presence(account, event):
	"""The presence someone on the account's network shows, kept for the
	conversations with them."""
	member = str(event.get("from", "") or "")[:REMOTE_MAXIMUM]
	status = str(event.get("status", "") or "")
	if not member or status not in ("online", "away", "busy", "offline"):
		return
	message = text_cut(str(event.get("message", "") or ""), 200)
	mochi.db.execute("insert into presence ( account, member, status, message, seen ) values ( ?, ?, ?, ?, ? ) on conflict ( account, member ) do update set status=excluded.status, message=excluded.message, seen=excluded.seen", account["id"], member, status, message, mochi.time.now())

def linked_room(account, identity, event):
	"""What a sync says of a room: made where it is new and named as other
	clients name it, renamed, marked encrypted, joined, or left."""
	conversation = str(event.get("conversation", "") or "")[:REMOTE_MAXIMUM]
	if not conversation:
		return
	chat = mochi.db.row("select * from chats where account=? and room=? order by status='active' desc, updated desc limit 1", account["id"], conversation)
	me = identity["id"]
	if event.get("left") == True:
		if chat and chat["status"] == "invited":
			chat_delete_local(chat["id"])
		elif chat and chat["status"] == "active":
			mochi.db.execute("delete from members where chat=? and member=?", chat["id"], me)
			mochi.db.execute("update chats set status='left', updated=? where id=?", mochi.time.now(), chat["id"])
			chat_fire("members", "leave", chat["id"] + "/" + me)
		return
	heroes = [h for h in listed(event.get("heroes")) if type(h) == "dict" and h.get("id")]
	name = str(event.get("name", "") or "").strip()
	if not name and heroes:
		name = ", ".join([linked_name(h.get("name"), h["id"]) for h in heroes])
	if not chat:
		chat = linked_chat_make(account, linked_name(name, conversation), conversation, me, identity.get("name", ""), [(str(h["id"]), linked_name(h.get("name"), h["id"])) for h in heroes])
	elif chat["status"] != "active":
		linked_rejoin(chat, me, identity.get("name", ""))
	if name and event.get("name") and text_cut(name, 200) != chat["name"]:
		mochi.db.execute("update chats set name=? where id=?", text_cut(name, 200), chat["id"])
		chat_fire("chats", "rename", chat["id"])
	if event.get("encrypted") == True and not chat.get("encrypted"):
		mochi.db.execute("update chats set encrypted=1 where id=?", chat["id"])
	# A room its network marks one-to-one is the conversation with its person.
	if event.get("direct") == True and chat.get("kind") != "direct":
		mochi.db.execute("update chats set kind='direct' where id=?", chat["id"])

def linked_member(account, event):
	"""Someone joining or leaving a room, with the role they have there: kept
	in its conversation, or in the one readied while the account joins it."""
	chat = mochi.db.row("select * from chats where account=? and room=? and status in ('active', 'joining') order by status='active' desc, updated desc limit 1", account["id"], str(event.get("conversation", "") or ""))
	member = str(event.get("id", "") or "")[:REMOTE_MAXIMUM]
	if not chat or not member or mochi.text.valid(member, "entity"):
		return
	if event.get("left") == True:
		mochi.db.execute("delete from members where chat=? and member=?", chat["id"], member)
		return
	name = linked_name(event.get("name"), member)
	role = linked_role(event)
	mochi.db.execute("insert into members ( chat, member, name, role ) values ( ?, ?, ?, ? ) on conflict ( chat, member ) do update set name=excluded.name, role=excluded.role", chat["id"], member, name, role)

def linked_role(event):
	"""The role someone has in a room as chat shows it: owner, admin,
	moderator, visitor, or '' for anyone else."""
	affiliation = str(event.get("affiliation", "") or "")
	role = str(event.get("role", "") or "")
	if affiliation in ("owner", "admin"):
		return affiliation
	if role in ("moderator", "visitor"):
		return role
	return ""

def linked_invite(account, identity, event):
	"""An invitation to a room: a conversation waiting for the user, who is
	told."""
	conversation = str(event.get("conversation", "") or "")[:REMOTE_MAXIMUM]
	inviter = str(event.get("from", "") or "")[:REMOTE_MAXIMUM]
	if not conversation or not inviter:
		return
	if mochi.db.exists("select 1 from chats where account=? and room=? and status in ('active', 'invited')", account["id"], conversation):
		return
	# A hosted account's invitations are Mochi's to police: chat's policy
	# applies, and one from someone the user does not know is passed over
	# unseen (phase 24). One core marks as a friend's, sent from the friend's
	# account on this server, is from someone the user knows. A linked
	# account's server polices its own.
	if account.get("hosted") and event.get("friend") != True and not invite_accepted(mochi.user.preference, identity["id"], inviter):
		return
	name = linked_name(event.get("name"), conversation)
	chat = linked_chat_make(account, name, conversation, identity["id"], identity.get("name", ""), [(inviter, inviter)], status="invited")
	# An invitation to a one-to-one room, which accepting marks as one.
	if event.get("direct") == True:
		mochi.db.execute("update chats set kind='direct' where id=?", chat["id"])
	notify("invite", chat["id"], mochi.app.label("notifications.title.invite"), mochi.app.label("notifications.body.invite", name=name), "/chat/" + chat["id"], name, event_id="invite:" + account["id"] + ":" + conversation)

def linked_named(account, event):
	"""The name a room gave once asked, which its invitation, delivered
	without waiting for it, did not carry: the invitation still waiting for
	the user takes it."""
	conversation = str(event.get("conversation", "") or "")[:REMOTE_MAXIMUM]
	name = linked_name(event.get("name"), "")
	if not conversation or not name:
		return
	chat = mochi.db.row("select * from chats where account=? and room=? and status='invited'", account["id"], conversation)
	if not chat or name == chat["name"]:
		return
	mochi.db.execute("update chats set name=? where id=?", name, chat["id"])
	chat_fire("chats", "rename", chat["id"])

# --- What goes out ---

def linked_mentions(chat):
	"""A Mastodon conversation's people as a status names them."""
	return " ".join(["@" + m["member"][len("acct:"):] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if m["member"].startswith("acct:")])

def mastodon_send(chat, account, message, attachments, unsent=None):
	"""A message of a Mastodon conversation, as a direct status naming its
	people, in reply to the conversation's latest."""
	mentions = linked_mentions(chat)
	if not mentions:
		return False
	media = []
	for att in attachments or []:
		data = mochi.file.read(attachment_filename(att["id"], att["name"]), mochi.file.maximum())
		uploaded = mochi.account.upload(account["id"], data, str(att.get("type", "") or att.get("content_type", "") or ""), name=att["name"], description=remote_description(att)) if data != None else None
		if uploaded and uploaded.get("id"):
			media.append(str(uploaded["id"]))
		elif unsent != None:
			unsent.append(unsent_entry(att, uploaded))
	status = {"status": (mentions + " " + message_outward(message["body"], message.get("formatted"))).strip(), "visibility": "direct"}
	before = mochi.db.row("select remote from messages where chat=? and remote!='' and id!=? and created<=? order by created desc limit 1", chat["id"], message["id"], message["created"])
	if before:
		status["in_reply_to_id"] = before["remote"]
	if media:
		status["media_ids"] = media
	result = mochi.account.object.create(account["id"], status, key="chat|" + message["id"])
	if not result or not result.get("id"):
		return False
	mochi.db.execute("update messages set remote=? where id=?", str(result["id"]), message["id"])
	return True

def upload_chooses():
	"""Whether core's mochi.account.upload takes unencrypted and decides by it
	where a file goes in the clear. It came in the same core as
	mochi.account.picture, which is what can be seen of it."""
	return hasattr(mochi.account, "picture")

def linked_send(chat, account, message, attachments, unsent=None, unencrypted=False, refused=None):
	"""A message of an XMPP or Matrix conversation: its text, then each file
	as one more message, the first kept as the message's id there and the
	rest as its further ids. An XMPP conversation that was encrypted and can
	no longer be encrypted to everyone in it refuses the message, which
	refused is told of, unless the user chose to send it unencrypted: its
	files then go up unencrypted too, where core finds the conversation can
	no longer be encrypted."""
	target = linked_target(chat)
	if not target:
		return False
	clear = unencrypted and account["network"] == "xmpp"
	sent = ""
	if message["body"]:
		object = {"conversation": target, "content": message_outward(message["body"], message.get("formatted"))}
		reply = linked_reference(chat, account, message.get("reply"))
		if reply:
			object["reply"] = reply
		thread = linked_remote(chat["id"], message.get("thread"))
		if thread:
			object["thread"] = thread
		if clear:
			object["unencrypted"] = True
		result = mochi.account.object.create(account["id"], object, key="chat|" + message["id"])
		if result and result.get("refused") == "unencrypted" and refused != None:
			refused.append("unencrypted")
		if not result or not result.get("id"):
			return False
		sent = str(result["id"])
		development_hold("archive")
		linked_archived(message["id"], result, sent)
		# What it went encrypted as, for a hosted XMPP account's archive.
		if result.get("payload"):
			mochi.db.execute("update messages set encrypted=1, payload=? where id=?", str(result["payload"])[:PAYLOAD_MAXIMUM], message["id"])
	for att in attachments or []:
		data = mochi.file.read(attachment_filename(att["id"], att["name"]), mochi.file.maximum())
		kind = str(att.get("type", "") or att.get("content_type", "") or "")
		if data == None:
			uploaded = None
		elif upload_chooses():
			# Core uploads a file for an encrypted conversation encrypted, and
			# in the clear only where its message goes so: the user chose it
			# and the conversation can no longer be encrypted.
			uploaded = mochi.account.upload(account["id"], data, kind, name=att["name"], conversation=target, unencrypted=clear)
		else:
			# A core before that uploads in the clear whenever the user chose
			# to send unencrypted.
			uploaded = mochi.account.upload(account["id"], data, kind, name=att["name"], conversation="" if clear else target)
		if not uploaded or uploaded.get("error"):
			if unsent != None:
				unsent.append(unsent_entry(att, uploaded))
			uploaded = None
		object = {"conversation": target, "file": uploaded}
		if clear:
			object["unencrypted"] = True
		result = mochi.account.object.create(account["id"], object, key="chat|" + message["id"] + "|" + att["id"]) if uploaded else None
		if result and result.get("refused") == "unencrypted" and refused != None and not sent:
			refused.append("unencrypted")
		if not result or not result.get("id"):
			if not sent:
				return False
			continue
		if sent:
			mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'file' )", message["id"], str(result["id"]))
		else:
			sent = str(result["id"])
			linked_archived(message["id"], result, sent)
		# The file's address, and what it went encrypted as, for a hosted
		# XMPP account's archive (phases 26 and 27).
		if account["network"] == "xmpp" and uploaded.get("url"):
			mochi.db.execute("insert or ignore into links ( message, remote, url, payload ) values ( ?, ?, ?, ? )", message["id"], str(result["id"]), str(uploaded["url"])[:REMOTE_MAXIMUM], str(result.get("payload", "") or "")[:PAYLOAD_MAXIMUM])
	if not sent:
		return False
	mochi.db.execute("update messages set remote=? where id=?", sent, message["id"])
	return True

# --- Encryption ---
#
# Core holds the encryption device of each of the user's Matrix and XMPP
# accounts and decrypts their conversations before chat hears them (phase
# 27). Chat shows the device and the people's devices, takes the user's word
# on them, runs Matrix's emoji verification, and sets up and enters the
# account's recovery key.

def encryption_chat(a):
	"""A conversation on a Matrix or XMPP account the user may write to, with
	its account; None where it is not one, the refusal given."""
	chat_id = a.input("chat")
	if not mochi.text.valid(chat_id, "id"):
		a.error.label(400, "errors.invalid_chat_id")
		return None, None
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	if not chat:
		a.error.label(404, "errors.chat_not_found")
		return None, None
	if not chat_write_allowed(a, chat):
		return None, None
	account = mochi.account.get(chat["account"]) if chat.get("account") else None
	network = account_network(account)
	if network not in ("matrix", "xmpp"):
		a.error.label(400, "errors.encryption_unavailable")
		return None, None
	account["network"] = network
	return chat, account

def encryption_person(chat, person):
	"""Whether someone is one of a conversation's people on its network."""
	return person and mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], person)

def action_encryption(a):
	"""The account's device and the conversation's people on its network."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	status = mochi.account.encryption.status(account["id"])
	people = [{"id": m["member"], "name": m["name"]} for m in mochi.db.rows("select member, name from members where chat=?", chat["id"]) or [] if not mochi.text.valid(m["member"], "entity")]
	return {"data": {"account": account["id"], "status": status, "people": people}}

def action_encryption_devices(a):
	"""A person's devices: one of the conversation's, or the user's own."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	person = a.input("person", "")
	status = mochi.account.encryption.status(account["id"])
	own = person == status.get("address") or person == "xmpp:" + str(status.get("address", ""))
	if not own and not encryption_person(chat, person):
		a.error.label(404, "errors.member_not_found_in_this_chat")
		return
	return {"data": {"devices": mochi.account.encryption.devices(account["id"], person) or []}}

def action_encryption_trust(a):
	"""The user's word on a device of someone's."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	person = a.input("person", "")
	status = mochi.account.encryption.status(account["id"])
	own = person == status.get("address") or person == "xmpp:" + str(status.get("address", ""))
	if not own and not encryption_person(chat, person):
		a.error.label(404, "errors.member_not_found_in_this_chat")
		return
	trust = a.input("trust", "")
	if trust not in ("verified", "distrusted", "undecided"):
		a.error.label(400, "errors.invalid_preference")
		return
	# The fingerprint the user compared, which an XMPP device's word is held
	# to: one whose identity changed since is not decided on unseen.
	fingerprint = a.input("fingerprint", "")
	if fingerprint:
		result = mochi.account.encryption.trust(account["id"], person, a.input("device", ""), trust, fingerprint=fingerprint)
	else:
		result = mochi.account.encryption.trust(account["id"], person, a.input("device", ""), trust)
	if type(result) == "dict" and result.get("refused") == "changed":
		a.error.label(409, "errors.identity_changed")
		return
	return {"data": {}}

def action_encryption_verify(a):
	"""Ask to verify someone in a Matrix conversation by comparing emoji, or
	the user's own other devices."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	if account["network"] != "matrix":
		a.error.label(400, "errors.encryption_unavailable")
		return
	person = a.input("person", "")
	status = mochi.account.encryption.status(account["id"])
	if person == status.get("address"):
		asked = mochi.account.encryption.verify(account["id"], person)
	elif not encryption_person(chat, person) or not chat.get("room"):
		a.error.label(404, "errors.member_not_found_in_this_chat")
		return
	else:
		asked = mochi.account.encryption.verify(account["id"], person, room=chat["room"])
	# Core's device verifies once it holds the account's cross-signing keys.
	if asked.get("recovery"):
		a.error.label(409, "errors.recovery_needed")
		return
	return {"data": asked}

def action_encryption_setup(a):
	"""Set up a Matrix account's cross-signing and key backup: the recovery
	key, shown once, or that the account's password is wanted."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	if account["network"] != "matrix":
		a.error.label(400, "errors.encryption_unavailable")
		return
	return {"data": mochi.account.encryption.setup(account["id"], password=a.input("password", ""))}

def action_encryption_recover(a):
	"""Take a Matrix account's recovery key set up on another client."""
	chat, account = encryption_chat(a)
	if not chat:
		return
	if account["network"] != "matrix":
		a.error.label(400, "errors.encryption_unavailable")
		return
	key = a.input("key", "")
	if not key or len(key) > 200:
		a.error.label(400, "errors.recovery_refused")
		return
	result = mochi.account.encryption.recover(account["id"], key)
	# Read before refused, which core also gives with them for one release.
	if result.get("missing"):
		a.error.label(409, "errors.recovery_missing")
		return
	if result.get("failed"):
		a.error.label(502, "errors.recovery_failed", reason=text_cut(str(result["failed"]), 500))
		return
	if result.get("refused"):
		a.error.label(400, "errors.recovery_refused")
		return
	return {"data": result}

def action_encryption_verifications(a):
	"""The verifications under way on the user's Matrix accounts, each with
	its account and the name of the person it is with."""
	out = []
	for account in chat_accounts():
		if account.get("network") != "matrix":
			continue
		for v in mochi.account.encryption.verifications(account["id"]) or []:
			v["account"] = account["id"]
			member = mochi.db.row("select name from members where member=? and name!='' limit 1", v.get("person", ""))
			v["name"] = member["name"] if member else ""
			out.append(v)
	return {"data": {"verifications": out}}

def action_encryption_act(a):
	"""A step of a verification on one of the user's Matrix accounts."""
	identifier = a.input("account", "")
	account = None
	for candidate in chat_accounts():
		if candidate["id"] == identifier and candidate.get("network") == "matrix":
			account = candidate
	if not account:
		a.error.label(400, "errors.invalid_account")
		return
	action = a.input("action", "")
	if action not in ("accept", "start", "confirm", "mismatch", "cancel"):
		a.error.label(400, "errors.invalid_preference")
		return
	if mochi.account.encryption.act(account["id"], a.input("flow", ""), action).get("recovery"):
		a.error.label(409, "errors.recovery_needed")
		return
	return {"data": {}}

def linked_archived(message_id, result, remote):
	"""The id a hosted XMPP account's archive gave a message chat sent, kept
	among its further ids, as the archive gives it back (phase 26)."""
	archive = str(result.get("archive", "") or "")[:REMOTE_MAXIMUM]
	if archive and archive != remote:
		mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'archive' )", message_id, archive)

def linked_edit(chat, account, message):
	"""A new version of a message the user sent, on its network."""
	if account["network"] == "mastodon":
		mochi.account.object.update(account["id"], message["remote"], {"status": (linked_mentions(chat) + " " + message_outward(message["body"], message.get("formatted"))).strip()})
		return
	target = linked_target(chat)
	if target:
		mochi.account.object.update(account["id"], message["remote"], {"conversation": target, "content": message_outward(message["body"], message.get("formatted"))})

def linked_delete(chat, account, message_id, remote):
	"""A message the user sent withdrawn from its network, with its files: in
	an XMPP room by the ids the room gave them."""
	if account["network"] == "mastodon":
		mochi.account.object.delete(account["id"], remote)
		return
	target = linked_target(chat)
	if not target:
		return
	ids = [remote] + [p["remote"] for p in mochi.db.rows("select remote from parts where message=? and kind='file'", message_id) or []]
	if account["network"] == "xmpp" and chat.get("room"):
		ids = [p["remote"] for p in mochi.db.rows("select remote from parts where message=? and kind='archive'", message_id) or []]
	for id in ids:
		if id:
			mochi.account.object.delete(account["id"], id, conversation=target)

def linked_react(chat, account, me, message_id, reaction, previous):
	"""The user's reaction to a message of a Matrix or XMPP conversation, there
	too: on Matrix the one before withdrawn and the new one sent, its id kept;
	on XMPP, where a person's reactions to a message go whole, the new one
	replacing the one before, and none withdrawing it. In an XMPP room the
	message is named by the id the room gave it."""
	target = linked_target(chat)
	remote = linked_reference(chat, account, message_id)
	if not target or not remote:
		return
	emoji = REACTION_EMOJI.get(reaction or "", "")
	if previous and (account["network"] != "xmpp" or not emoji):
		mochi.account.object.delete(account["id"], previous, conversation=target)
	if not emoji:
		return
	result = mochi.account.object.create(account["id"], {"conversation": target, "reaction": emoji, "message": remote}, key="chat|react|" + message_id + "|" + mochi.uid())
	if result and result.get("id"):
		mochi.db.execute("update reactions set remote=? where chat=? and message=? and member=?", str(result["id"]), chat["id"], message_id, me)

def linked_read(chat, user_id, preference, read):
	"""Tell a linked conversation how far the user has read it, up to the
	latest message from someone else: its members where the user's switch
	allows, else the server alone where the network has that."""
	account = chat_account(chat)
	if not account or account["network"] not in LINKED_CHAT:
		return
	target = linked_target(chat)
	latest = mochi.db.row("select remote from messages where chat=? and member!=? and remote!='' and created<=? order by created desc limit 1", chat["id"], user_id, read)
	if target and latest:
		mochi.account.read(account["id"], target, latest["remote"], shared=chat_switch(preference, "receipts"))

def linked_presence_share(user, shared):
	"""Tell each linked chat account whether the user's presence is shared."""
	for account in chat_accounts():
		if account["network"] in LINKED_CHAT:
			mochi.account.presence(account["id"], shared)

# --- Invitations ---

def action_accept(a):
	"""Accept an invitation to a room: the account joins it."""
	chat = chat_member_of(a, a.input("chat"))
	if not chat:
		return
	if chat["status"] != "invited":
		a.error.label(400, "errors.not_invited")
		return
	account = chat_account(chat)
	person = ""
	if chat.get("kind") == "direct":
		people = [m["member"] for m in mochi.db.rows("select member from members where chat=?", chat["id"]) or [] if not mochi.text.valid(m["member"], "entity")]
		person = people[0] if len(people) == 1 else ""
	if not account or not mochi.account.room.join(account["id"], chat["room"], person=person):
		a.error.label(502, "errors.join_failed")
		return
	mochi.db.execute("update chats set status='active', updated=? where id=?", mochi.time.now(), chat["id"])
	chats_changed()
	return {"data": {"id": chat["id"]}}

def action_decline(a):
	"""Decline an invitation to a room."""
	chat = chat_member_of(a, a.input("chat"))
	if not chat:
		return
	if chat["status"] != "invited":
		a.error.label(400, "errors.not_invited")
		return
	account = chat_account(chat)
	if account:
		mochi.account.room.leave(account["id"], chat["room"])
	chat_delete_local(chat["id"])
	return {"data": {"declined": True}}

# === Groups with people from Matrix and XMPP (the federation plan, phases
# 24 and 26) ===
#
# A Mochi group chat takes people from Matrix or XMPP by their addresses
# (decision 39), from one network at a time. It stays a Mochi chat among its
# Mochi members, and the server of the member who brought the first of them
# in relays between it and a room made for them - on Matrix with every Mochi
# member seated as a stand-in under their own name, on XMPP on that server's
# room service with every Mochi member an occupant under their name. That member's copy keeps the room in chats.relay; every copy keeps,
# for each person from Matrix, the member who relays them in members.relay,
# and takes what that person says only from that member. The relaying member
# passes on what the Mochi members do there and what the people from Matrix
# do here. The room is not end-to-end encrypted, which the chat shows.
#
# A person from Matrix who starts a conversation with a member's stand-in
# reaches that member as a chat request, under the member's own policy, and
# the relaying member carries the conversation in a copy of their own that
# their chat list does not show (kind 'bridge').

def bridge_relayer(chat_id):
	"""The member who relays a chat's people from Matrix, or ''."""
	row = mochi.db.row("select relay from members where chat=? and relay!='' limit 1", chat_id)
	return row["relay"] if row else ""

def bridge_person(value):
	"""A person from Matrix or XMPP by an address, as a member is known by:
	@name:host, or xmpp:name@host; or None."""
	if mochi.text.valid(str(value or ""), "entity"):
		return None
	return linked_person("matrix", value) or linked_person("xmpp", value)

def bridge_network(value):
	"""The network a person a group takes, or the room it relays through, is
	on: XMPP or Matrix."""
	return "xmpp" if str(value or "").startswith("xmpp:") else "matrix"

def bridge_reference(chat, message_id):
	"""The id a message of a relayed group is named by in its room when
	reacting or replying to it: on XMPP the id the room gave it, else its
	own."""
	if message_id and bridge_network(chat.get("relay")) == "xmpp":
		row = mochi.db.row("select remote from parts where message=? and kind='archive'", message_id)
		if row:
			return row["remote"]
	return bridge_remote(chat["id"], message_id)

def bridge_member_ok(chat_id, member, relay):
	"""Whether a member from Matrix is one the relaying member named relays."""
	return relay and mochi.db.exists("select 1 from members where chat=? and member=? and relay=?", chat_id, member, relay)

def bridge_add(a, chat, person):
	"""Add a person from Matrix to a group: the room made the first time, with
	every member seated, else the person invited to it; the other members
	learn of them as relayed by this member."""
	me = a.user.identity.id
	if mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], person):
		a.error.label(400, "errors.already_member")
		return
	count = mochi.db.row("select count(*) as members from members where chat=?", chat["id"])
	if count and count["members"] >= _MEMBERS_MAXIMUM:
		a.error.label(400, "errors.too_many_members", maximum=_MEMBERS_MAXIMUM)
		return
	network = bridge_network(person)
	relayer = bridge_relayer(chat["id"])
	# A group is relayed to one network.
	if relayer and bridge_network(mochi.db.row("select member from members where chat=? and relay!='' limit 1", chat["id"])["member"]) != network:
		a.error.label(400, "errors.bridge_network")
		return
	if relayer and relayer != me:
		row = mochi.db.row("select name from members where chat=? and member=?", chat["id"], relayer)
		a.error.label(400, "errors.bridge_xmpp_other_member" if network == "xmpp" else "errors.bridge_other_member", name=row["name"] if row else relayer)
		return
	if not mochi.bridge.available(network=network):
		a.error.label(400, "errors.bridge_xmpp_unavailable" if network == "xmpp" else "errors.bridge_unavailable")
		return
	if chat.get("relay"):
		found = mochi.bridge.invite(chat["relay"], person)
	else:
		seated = [{"entity": m["member"], "name": m["name"]} for m in mochi.db.rows("select member, name from members where chat=? and member!=?", chat["id"], me) or [] if mochi.text.valid(m["member"], "entity")]
		made = mochi.bridge.create(chat["id"], chat["name"], [person], members=seated)
		found = None
		if made and made.get("room"):
			mochi.db.execute("update chats set relay=? where id=?", str(made["room"]), chat["id"])
			people = listed(made.get("people"))
			found = people[0] if people else None
	if not found:
		a.error.label(404, "errors.person_not_found_on_network")
		return
	name = linked_name(found.get("name"), person)
	mochi.db.execute("insert into members ( chat, member, name, relay ) values ( ?, ?, ?, ? )", chat["id"], person, name, me)
	mochi.db.execute("update chats set updated=? where id=?", mochi.time.now(), chat["id"])
	others = [m["member"] for m in mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], person) or []]
	broadcast_chat(chat["id"], me, others, "member/add", {"id": chat["id"], "member": person, "name": name, "relay": me}, exclude=me)
	chat_fire("members", "insert", chat["id"] + "/" + person)
	return {"data": {"success": True, "member": {"id": person, "name": name}}}

def bridge_remote(chat_id, message_id):
	"""A message's id in the relayed room, or ''."""
	return linked_remote(chat_id, message_id) if message_id else ""

def bridge_bytes(attachment):
	"""An attachment's bytes, fetched from its member's server, as the user,
	where this one holds only its description."""
	row = attachment_row(attachment["id"])
	if not row:
		return None
	if not row.get("entity"):
		return mochi.file.read(attachment_filename(attachment["id"], row["name"]), mochi.file.maximum())
	me = chat_identity()
	if not me or not attachment_fetch(attachment["id"], me["id"]):
		return None
	return mochi.cache.read(attachment_cache_name(attachment["id"]))

def bridge_forward(chat, message_id, member, body, reply, thread, attachments):
	"""A Mochi member's message, passed to the relayed room as their stand-in:
	its text, as plain text where it was formatted (message_outward), then
	each file, the first kept as its id there and the rest as its further
	ids."""
	room = chat["relay"]
	sent = ""
	if body:
		object = {"content": message_outward(body, message_formatted(message_id))}
		if bridge_reference(chat, reply):
			object["reply"] = bridge_reference(chat, reply)
		if bridge_remote(chat["id"], thread):
			object["thread"] = bridge_remote(chat["id"], thread)
		result = mochi.bridge.send(room, member, object, key=message_id)
		sent = str(result["id"]) if result and result.get("id") else ""
	for att in attachments or []:
		data = bridge_bytes(att)
		uploaded = mochi.bridge.upload(room, data, str(att.get("type", "") or att.get("content_type", "") or ""), name=att.get("name", "")) if data != None else None
		result = mochi.bridge.send(room, member, {"file": uploaded}, key=message_id + "|" + att["id"]) if uploaded else None
		if not result or not result.get("id"):
			continue
		if sent:
			mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'file' )", message_id, str(result["id"]))
		else:
			sent = str(result["id"])
	if sent:
		mochi.db.execute("update messages set remote=? where id=?", sent, message_id)

def bridge_edit(chat, message_id, member, body):
	"""A Mochi member's edit, passed to the relayed room, as plain text where
	it is formatted."""
	remote = bridge_remote(chat["id"], message_id)
	if remote:
		mochi.bridge.update(chat["relay"], member, remote, {"content": message_outward(body, message_formatted(message_id))})

def bridge_delete(chat, message_id, member, remote):
	"""A Mochi member's withdrawn message, withdrawn in the relayed room with
	its files."""
	ids = [remote] + [p["remote"] for p in mochi.db.rows("select remote from parts where message=? and kind='file'", message_id) or []]
	for id in ids:
		if id:
			mochi.bridge.delete(chat["relay"], member, id)

def bridge_react(chat, member, message_id, reaction, previous):
	"""A Mochi member's reaction, passed to the relayed room: on Matrix the one
	before withdrawn and the new one sent, its id kept; on XMPP, where a
	person's reactions to a message go whole, the new one replacing the one
	before, and none withdrawing it."""
	remote = bridge_reference(chat, message_id)
	if not remote:
		return
	emoji = REACTION_EMOJI.get(reaction or "", "")
	if previous and (bridge_network(chat["relay"]) != "xmpp" or not emoji):
		mochi.bridge.delete(chat["relay"], member, previous)
	if not emoji:
		return
	result = mochi.bridge.send(chat["relay"], member, {"reaction": emoji, "message": remote}, key=message_id + "|react|" + mochi.uid())
	if result and result.get("id"):
		mochi.db.execute("update reactions set remote=? where chat=? and message=? and member=?", str(result["id"]), chat["id"], message_id, member)

def bridge_seat(chat, member, name):
	"""A Mochi member joining a relayed group is seated in its room."""
	if chat.get("relay") and mochi.text.valid(member, "entity"):
		mochi.bridge.member(chat["relay"], member, name)

def bridge_close(chat, me):
	"""The relaying member leaving: the people from Matrix leave the group with
	them, the other members dropping them on hearing the leave, and the room
	is closed."""
	mochi.db.execute("delete from members where chat=? and relay=?", chat["id"], me)
	mochi.bridge.close(chat["relay"])
	mochi.db.execute("update chats set relay='' where id=?", chat["id"])

def bridge_depart(chat, member):
	"""A member gone from a group, by leaving or being put out: the people
	from Matrix they relayed go with them."""
	for row in mochi.db.rows("select member from members where chat=? and relay=?", chat["id"], member) or []:
		mochi.db.execute("delete from members where chat=? and member=?", chat["id"], row["member"])
		chat_fire("members", "delete", chat["id"] + "/" + row["member"])

# --- What arrives from the room ---

def function_bridge_receive(context, room, events):
	"""What the people from Matrix did in a room this server relays: each
	passed to the group's Mochi members, or an invitation to a member's
	stand-in passed on as a chat request."""
	identity = chat_identity()
	if not identity:
		return None
	room = str(room or "")
	chat = mochi.db.row("select * from chats where relay=? and status='active'", room) if room else None
	for event in events or []:
		if type(event) != "dict":
			continue
		kind = str(event.get("kind", "") or "")
		if kind == "invite" and event.get("left") == True:
			bridge_uninvited(identity, room, event)
		elif kind == "invite":
			bridge_invited(identity, room, event)
		elif not chat:
			continue
		elif kind == "message":
			bridge_received(chat, identity, event)
		elif kind == "edit":
			bridge_edited(chat, identity, event)
		elif kind == "delete":
			bridge_withdrawn(chat, identity, event)
		elif kind == "reaction":
			bridge_reacted(chat, identity, event)
		elif kind == "member" and event.get("left") == True:
			bridge_departed(chat, identity, str(event.get("id", "") or ""))
	return None

def bridge_peers(chat, me):
	"""The Mochi members a relayed member's doing is passed to."""
	return chat_peers(chat["id"], me)

def bridge_received(chat, identity, event):
	"""A message from a person from Matrix: kept as theirs and passed to the
	Mochi members, its files fetched through the relaying server."""
	me = identity["id"]
	sender = str(event.get("from", "") or "")
	remote = str(event.get("id", "") or "")[:REMOTE_MAXIMUM]
	if not remote or not bridge_member_ok(chat["id"], sender, me):
		return
	if mochi.db.exists("select 1 from messages where chat=? and remote=?", chat["id"], remote):
		return
	name = mochi.db.row("select name from members where chat=? and member=?", chat["id"], sender)["name"]
	body = message_cut(str(event.get("body", "") or ""))
	if body and not mochi.text.valid(body, "text"):
		return
	created = event.get("created", 0)
	now = mochi.time.now()
	if type(created) != "int" or created > now + 86400 or created < now - 31536000 * 20:
		created = now
	id = mochi.uid()
	object = "chat/" + chat["id"] + "/" + id
	for f in [f for f in listed(event.get("files")) if type(f) == "dict"][:FILES_MAXIMUM]:
		fetched = mochi.bridge.media(chat["relay"], str(f.get("url", "") or ""))
		if fetched and fetched.get("status") == 200 and fetched.get("data"):
			attachment_create(object, text_cut(str(f.get("name", "") or "file"), 200), fetched["data"], content_type=str(fetched.get("type", "") or f.get("type", "") or "").split(";")[0])
	if not body and not attachment_list(object, chat["id"]):
		return
	reply = linked_local(chat["id"], str(event.get("reply", "") or ""))
	root = linked_local(chat["id"], str(event.get("thread", "") or ""))
	thread = root["id"] if root and not root["thread"] else ""
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, remote, thread, arrival ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ?, ? )", id, chat["id"], sender, name, body, created, reply["id"] if reply else None, remote, thread, message_arrival(chat["id"]))
	# On XMPP the id the room gave it, which reactions and withdrawals name.
	archive = str(event.get("archive", "") or "")[:REMOTE_MAXIMUM]
	if archive and archive != remote:
		mochi.db.execute("insert or ignore into parts ( message, remote, kind ) values ( ?, ?, 'archive' )", id, archive)
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])
	chat_fire("messages", "insert", id)
	attachments = attachment_list(object, chat["id"]) or []
	data = {"chat": chat["id"], "message": id, "member": sender, "created": created, "body": body}
	if reply:
		data["reply"] = reply["id"]
	if thread:
		data["thread"] = thread
	if attachments:
		data["attachments"] = [{"id": attachment["id"], "name": attachment["name"], "size": attachment["size"], "content_type": attachment.get("type", ""), "rank": attachment.get("rank", 0), "created": attachment.get("created", created), "caption": attachment.get("caption", ""), "description": attachment.get("description", "")} for attachment in attachments]
	broadcast_chat(chat["id"], me, bridge_peers(chat, me), "bridge/message", data)
	if chat.get("kind") != "bridge":
		notify("message", chat["id"], mochi.app.label("notifications.title.message"), message_notice(name, body, len(attachments)), "/chat/" + chat["id"], chat["name"], event_id="message:" + id)

def bridge_message(chat, remote):
	"""A message of a relayed group by its id in the room, its own or the one
	the room gave it, or None."""
	found = linked_local(chat["id"], str(remote or ""))
	return mochi.db.row("select * from messages where id=?", found["id"]) if found else None

def bridge_edited(chat, identity, event):
	"""A person from Matrix or XMPP's edit of their message, passed on."""
	sender = str(event.get("from", "") or "")
	message = bridge_message(chat, event.get("id"))
	body = message_cut(str(event.get("body", "") or ""))
	if not message or message["member"] != sender or not body or not mochi.text.valid(body, "text") or body == message["body"]:
		return
	if mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		return
	now = edit_time(message["edited"])
	mochi.db.execute("update messages set body=?, edited=?, plain=? where id=?", body, now, message_plain(body, message.get("formatted")), message["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message["id"])
	broadcast_chat(chat["id"], identity["id"], bridge_peers(chat, identity["id"]), "bridge/edit", {"chat": chat["id"], "message": message["id"], "member": sender, "body": body, "edited": now})

def bridge_withdrawn(chat, identity, event):
	"""A person from Matrix withdrawing a message or a reaction, passed on."""
	me = identity["id"]
	remote = str(event.get("id", "") or "")
	if not remote:
		return
	reacted = mochi.db.row("select message, member from reactions where chat=? and remote=?", chat["id"], remote)
	if reacted:
		message_reaction_set(chat["id"], reacted["message"], reacted["member"], "", None)
		if not mochi.text.valid(reacted["member"], "entity"):
			broadcast_chat(chat["id"], me, bridge_peers(chat, me), "bridge/react", {"message": reacted["message"], "member": reacted["member"], "reaction": None})
		return
	message = bridge_message(chat, remote)
	if not message or mochi.text.valid(message["member"], "entity"):
		return
	message_delete_apply(chat["id"], message["id"], message["member"], mochi.time.now())
	broadcast_chat(chat["id"], me, bridge_peers(chat, me), "bridge/delete", {"chat": chat["id"], "message": message["id"], "member": message["member"]})

def bridge_reacted(chat, identity, event):
	"""A person from Matrix or XMPP's reaction, kept with its id there and
	passed on; on XMPP, where a person's reactions to a message come whole,
	none withdraws theirs."""
	me = identity["id"]
	sender = str(event.get("from", "") or "")
	given = str(event.get("reaction", "") or "")
	reaction = reaction_name(given)
	message = bridge_message(chat, event.get("id"))
	if not message or not bridge_member_ok(chat["id"], sender, me):
		return
	if not given and bridge_network(chat["relay"]) == "xmpp":
		message_reaction_set(chat["id"], message["id"], sender, "", None)
		broadcast_chat(chat["id"], me, bridge_peers(chat, me), "bridge/react", {"message": message["id"], "member": sender, "reaction": None})
		return
	if not reaction:
		return
	name = mochi.db.row("select name from members where chat=? and member=?", chat["id"], sender)["name"]
	if message_reaction_set(chat["id"], message["id"], sender, name, reaction):
		mochi.db.execute("update reactions set remote=? where chat=? and message=? and member=?", str(event.get("event", "") or "")[:REMOTE_MAXIMUM], chat["id"], message["id"], sender)
		broadcast_chat(chat["id"], me, bridge_peers(chat, me), "bridge/react", {"message": message["id"], "member": sender, "reaction": reaction})

def bridge_departed(chat, identity, person):
	"""A person from Matrix leaving the room leaves the group."""
	me = identity["id"]
	if not bridge_member_ok(chat["id"], person, me):
		return
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], person)
	others = [m["member"] for m in mochi.db.rows("select member from members where chat=? and member!=?", chat["id"], me) or []]
	broadcast_chat(chat["id"], me, others, "member/remove", {"id": chat["id"], "member": person}, exclude=me)
	chat_fire("members", "delete", chat["id"] + "/" + person)

def bridge_invited(identity, room, event):
	"""A person from Matrix starting a conversation with a member's stand-in:
	a chat request to that member, carried by a copy of this member's that
	their list does not show; the user's own stand-in's conversation is the
	user's, under their own policy."""
	me = identity["id"]
	member = str(event.get("to", "") or "")
	person = bridge_person(event.get("from"))
	if not person or not mochi.text.valid(member, "entity") or mochi.db.exists("select 1 from chats where relay=?", room):
		return
	found = mochi.account.resolve(person)
	name = linked_name((found or {}).get("name") if found else event.get("name"), person)
	chat = mochi.uid()
	if member == me:
		if not invite_accepted(mochi.user.preference, me, person):
			return
		mochi.db.execute("insert into chats ( id, name, key, updated, relay ) values ( ?, ?, ?, ?, ? )", chat, name, mochi.random.alphanumeric(16), mochi.time.now(), room)
		mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? )", chat, me, identity.get("name", ""))
		mochi.db.execute("insert into members ( chat, member, name, relay ) values ( ?, ?, ?, ? )", chat, person, name, me)
		mochi.bridge.join(room, me, chat=chat)
		notify("message", chat, mochi.app.label("notifications.title.message"), mochi.app.label("notifications.body.message", author=name, excerpt=""), "/chat/" + chat, name, event_id="bridge:" + room)
		return
	known = mochi.db.row("select name from members where member=? and chat in (select chat from members where relay=?) limit 1", member, me)
	if not known:
		return
	mochi.db.execute("insert into chats ( id, name, key, updated, kind, relay ) values ( ?, ?, ?, ?, 'bridge', ? )", chat, name, mochi.random.alphanumeric(16), mochi.time.now(), room)
	mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? )", chat, member, known["name"])
	mochi.db.execute("insert into members ( chat, member, name, relay ) values ( ?, ?, ?, ? )", chat, person, name, me)
	mochi.message.send({"from": me, "to": member, "service": "chat", "event": "bridge/new"}, {"id": chat, "name": name, "person": person})

def bridge_uninvited(identity, room, event):
	"""An invitation to a member's stand-in withdrawn before it was taken: the
	conversation it started is dropped, the copy here and, for another
	member, theirs."""
	me = identity["id"]
	member = str(event.get("to", "") or "")
	chat = mochi.db.row("select * from chats where relay=? and status='active'", room)
	if not chat or not mochi.text.valid(member, "entity"):
		return
	if member != me:
		if chat.get("kind") != "bridge":
			return
		mochi.message.send({"from": me, "to": member, "service": "chat", "event": "bridge/withdrawn"}, {"id": chat["id"]})
	chat_delete_local(chat["id"])

def event_bridge_withdrawn(e):
	"""The member relaying a person from Matrix telling the user the person
	withdrew the conversation before it was taken: dropped where nothing was
	said in it, else the person leaves it."""
	chat = mochi.db.row("select * from chats where id=? and status='active'", content_text(e, "id", ""))
	if not chat:
		return
	person = mochi.db.row("select member from members where chat=? and relay=?", chat["id"], e.header("from"))
	if not person:
		return
	if not mochi.db.exists("select 1 from messages where chat=?", chat["id"]):
		chat_delete_local(chat["id"])
		return
	mochi.db.execute("delete from members where chat=? and member=?", chat["id"], person["member"])
	chat_fire("members", "delete", chat["id"] + "/" + person["member"])

def event_bridge_new(e):
	"""A person from Matrix starting a conversation with the user through the
	member whose server relays them: taken under the user's policy, the
	relaying member then told to join."""
	me = e.header("to")
	relay = e.header("from")
	chat = content_text(e, "id", "")
	name = content_text(e, "name", "")
	person = bridge_person(content_text(e, "person", ""))
	if not mochi.text.valid(chat, "id") or not mochi.text.valid(name, "display") or not person:
		return
	if mochi.db.exists("select 1 from chats where id=?", chat):
		return
	# The member relays the person into a group with the user, and the user's
	# policy takes them.
	if not mochi.db.exists("select 1 from members where member=? and relay=?", person, relay) or not invite_accepted(e.user.preference, me, person):
		return
	mine = mochi.db.row("select name from members where member=? limit 1", me)
	mochi.db.execute("insert into chats ( id, name, key, updated ) values ( ?, ?, ?, ? )", chat, name, mochi.random.alphanumeric(16), mochi.time.now())
	mochi.db.execute("insert into members ( chat, member, name ) values ( ?, ?, ? )", chat, me, mine["name"] if mine else "")
	mochi.db.execute("insert into members ( chat, member, name, relay ) values ( ?, ?, ?, ? )", chat, person, name, relay)
	mochi.message.send({"from": me, "to": relay, "service": "chat", "event": "bridge/accept"}, {"id": chat})
	notify("message", chat, mochi.app.label("notifications.title.message"), mochi.app.label("notifications.body.message", author=name, excerpt=""), "/chat/" + chat, name, event_id="bridge:" + chat)

def event_bridge_accept(e):
	"""The member a person from Matrix wrote to took the conversation: their
	stand-in joins the room."""
	chat = mochi.db.row("select * from chats where id=? and kind='bridge'", content_text(e, "id", ""))
	if not chat or not chat.get("relay") or not mochi.db.exists("select 1 from members where chat=? and member=?", chat["id"], e.header("from")):
		return
	mochi.bridge.join(chat["relay"], e.header("from"), chat=chat["id"])

def bridge_event_chat(e):
	"""The active chat a relayed event names, or None."""
	chat_id = content_text(e, "chat", "")
	if not mochi.text.valid(chat_id, "id"):
		return None
	chat = mochi.db.row("select * from chats where id=?", chat_id)
	return chat if chat_active(chat) else None

def event_bridge_message(e):
	"""A message from a person from Matrix, from the member who relays them."""
	chat = bridge_event_chat(e)
	member = content_text(e, "member", "")
	if not chat or not bridge_member_ok(chat["id"], member, e.header("from")):
		return
	id = content_text(e, "message", "")
	if not mochi.text.valid(id, "id") or mochi.db.exists("select 1 from messages where id=?", id):
		return
	created = content_number(e, "created", None)
	now = mochi.time.now()
	if created == None or created > now + FUTURE or created < now - 31536000 * 20:
		return
	body = content_text(e, "body", "")
	if not mochi.text.valid(body, "text") or message_long(body):
		return
	reply = content_text(e, "reply", "")
	if reply and not mochi.db.exists("select 1 from messages where id=? and chat=?", reply, chat["id"]):
		reply = ""
	# Held to a root of this chat, as a member's own message is (thread_held).
	thread = thread_held(chat["id"], content_text(e, "thread", ""), id)
	name = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)["name"]
	mochi.db.execute("insert into messages ( id, chat, member, name, body, created, reply, thread, arrival ) values ( ?, ?, ?, ?, ?, ?, ?, ?, ? )", id, chat["id"], member, name, body, created, reply or None, thread, message_arrival(chat["id"]))
	thread_orphans(chat["id"], id, thread)
	if created > (chat.get("updated") or 0):
		mochi.db.execute("update chats set updated=? where id=?", created, chat["id"])
	attachments = e.content("attachments") or []
	if attachments:
		attachment_store(attachments, e.header("from"), "chat/" + chat["id"] + "/" + id)  # attachment-ok: bridge_member_ok holds the sender to the member it relays, and the message is new
	chat_fire("messages", "insert", id)
	files = len(attachment_list("chat/" + chat["id"] + "/" + id, chat["id"]) or [])
	notify("message", chat["id"], mochi.app.label("notifications.title.message"), message_notice(name, body, files), "/chat/" + chat["id"], chat["name"], event_id="message:" + id)

def event_bridge_edit(e):
	"""A person from Matrix's edit, from the member who relays them."""
	chat = bridge_event_chat(e)
	member = content_text(e, "member", "")
	if not chat or not bridge_member_ok(chat["id"], member, e.header("from")):
		return
	message = mochi.db.row("select * from messages where id=? and chat=?", content_text(e, "message", ""), chat["id"])
	body = content_text(e, "body", "")
	edited = content_number(e, "edited", 0)
	if not message or message["member"] != member or not body or not mochi.text.valid(body, "text") or message_long(body) or edited <= (message["edited"] or 0):
		return
	if mochi.db.exists("select 1 from deletions where message=?", message["id"]):
		return
	mochi.db.execute("update messages set body=?, edited=?, plain=? where id=?", body, edited, message_plain(body, message.get("formatted")), message["id"])
	chat_ensure_commit_hook()
	mochi.db.commit.fire("messages", "update", message["id"])

def event_bridge_delete(e):
	"""A person from Matrix's withdrawn message, from the member who relays
	them."""
	chat = bridge_event_chat(e)
	member = content_text(e, "member", "")
	if not chat or not bridge_member_ok(chat["id"], member, e.header("from")):
		return
	message = mochi.db.row("select * from messages where id=? and chat=?", content_text(e, "message", ""), chat["id"])
	if message and message["member"] == member:
		message_delete_apply(chat["id"], message["id"], member, mochi.time.now())

def event_bridge_react(e):
	"""A person from Matrix's reaction, from the member who relays them."""
	message = mochi.db.row("select chat from messages where id=?", content_text(e, "message", ""))
	chat = mochi.db.row("select * from chats where id=?", message["chat"]) if message else None
	member = content_text(e, "member", "")
	if not chat_active(chat) or not bridge_member_ok(chat["id"], member, e.header("from")):
		return
	raw = e.content("reaction")
	if raw != None and type(raw) != "string":
		return
	result = is_reaction_valid(raw)
	if not result["valid"]:
		return
	name = mochi.db.row("select name from members where chat=? and member=?", chat["id"], member)["name"]
	message_reaction_set(chat["id"], content_text(e, "message", ""), member, name, result["reaction"])

def invite_accepted(preference, me, person):
	"""Whether someone on another network may start a conversation with the
	user: anyone where the user's policy is anyone, else someone among their
	contacts or already in a conversation with them."""
	if (preference.get("chat_policy") or "friends") == "anyone":
		return True
	if chat_shared(me, person):
		return True
	return bool(mochi.service.call("people", "contacts/known", me, person))

# Most accounts one mochi.account.directories call searches, its own maximum.
DIRECTORY_ACCOUNTS = 32

def function_directory(context, query):
	"""People on Matrix whose name or address holds a query, through the
	user's Matrix accounts, for people's search: each as {id, name, address,
	network}."""
	out = []
	seen = {}
	query = str(query or "")
	accounts = [account["id"] for account in chat_accounts() if account["network"] == "matrix"]
	# A core with mochi.account.directories searches the accounts together,
	# so a search costs its slowest account rather than all of them in turn.
	if hasattr(mochi.account, "directories"):
		answers = []
		for first in range(0, len(accounts), DIRECTORY_ACCOUNTS):
			answers.extend(mochi.account.directories(accounts[first:first + DIRECTORY_ACCOUNTS], query))
	else:
		answers = [mochi.account.directory(account, query) for account in accounts]
	for found in answers:
		for p in listed(found):
			id = str(p.get("id", "") or "")
			if not id or id in seen or not id.startswith("@"):
				continue
			seen[id] = True
			out.append({"id": id, "name": linked_name(p.get("name"), id), "address": "matrix:u/" + id[1:], "network": "matrix"})
	return out[:20]
