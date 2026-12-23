// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useCallback, useEffect, useState } from 'react'
import {
  useQueryClient,
  type QueryClient,
  type InfiniteData,
} from '@tanstack/react-query'
import { useLingui } from '@lingui/react/macro'
import type { Quote } from '@mochi/web'
import type {
  ChatMessage,
  ChatMessageAttachment,
  GetMessagesResponse,
  MessageWarning,
  ReactionCounts,
  ReactionId,
} from '@/api/chats'
import {
  type ChatWebsocketMessagePayload,
  type WebsocketConnectionStatus,
} from '@/lib/websocket-manager'
import {
  chatKeys,
  invalidateChatsExceptChat,
  nextMessagesPage,
  patchThreadMessages,
} from '@/hooks/useChats'
import { useWebsocketManager } from '@/hooks/useWebsocketManager'
import { isReactionId } from '@/features/chats/constants/reactions'
import { applyMessageEditLWW } from '@/features/chats/utils/message-edit-lww'
import { typingAdd, typingClear } from '@/features/chats/utils/typing'

type NormalizedChatWebsocketMessagePayload = Omit<
  ChatWebsocketMessagePayload,
  'attachments'
> & {
  attachments?: ChatMessageAttachment[]
}

interface UseChatWebsocketResult {
  status: WebsocketConnectionStatus
  retries: number
  error?: string
  lastMessage?: NormalizedChatWebsocketMessagePayload
  forceReconnect: () => void
}

const isSameMessage = (
  incoming: ChatMessage,
  existing: ChatMessage
): boolean => {
  const incomingHasRealId = incoming.id && !incoming.id.startsWith('ws-')
  const existingHasRealId = existing.id && !existing.id.startsWith('ws-')
  if (incomingHasRealId && existingHasRealId) {
    return incoming.id === existing.id
  }
  return (
    incoming.created === existing.created &&
    incoming.body === existing.body &&
    incoming.name === existing.name
  )
}

// Websocket payloads arrive from the wire, so check each element rather than
// asserting the array's shape: one malformed entry would otherwise reach the
// renderer as a well-typed attachment and fail there instead of here.
const isAttachment = (value: unknown): value is ChatMessageAttachment => {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.size === 'number' &&
    typeof candidate.type === 'string'
  )
}

const normalizeAttachments = (
  attachments: unknown
): ChatMessageAttachment[] => {
  if (!Array.isArray(attachments)) {
    return []
  }
  return attachments.filter(isAttachment)
}

const normalizePayload = (
  payload: ChatWebsocketMessagePayload
): NormalizedChatWebsocketMessagePayload => ({
  ...payload,
  attachments: normalizeAttachments(payload.attachments),
})

const createMessageFromPayload = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  unknownSenderLabel: string
): ChatMessage => {
  const created =
    typeof payload.created === 'number'
      ? payload.created
      : Math.floor(Date.now() / 1000)
  const messageBody =
    typeof payload.body === 'string' ? payload.body : String(payload.body ?? '')
  const senderName =
    typeof payload.name === 'string' ? payload.name : unknownSenderLabel
  const senderId = typeof payload.member === 'string' ? payload.member : ''

  const replyTo =
    typeof payload.reply === 'string' && payload.reply
      ? payload.reply
      : undefined

  const thread =
    typeof payload.thread === 'string' && payload.thread
      ? payload.thread
      : undefined

  return {
    thread,
    id:
      typeof payload.id === 'string' && payload.id
        ? payload.id
        : `ws-${chatId}-${created}-${Math.random().toString(36).slice(2)}`,
    chat: chatId,
    body: messageBody,
    member: senderId,
    name: senderName,
    created,
    reply: replyTo,
    attachments: payload.attachments ?? [],
    quote: isQuote(payload.quote) ? payload.quote : null,
    // Without it a message whose keys have not come showed as an empty
    // bubble until the decrypted frame's refetch.
    encrypted: typeof payload.encrypted === 'number' ? payload.encrypted : 0,
    warning: parseWarning(payload.warning) ?? '',
    formatted: payload.formatted === 1 ? 1 : 0,
  }
}

// The warning a message comes with, where it is one the client shows.
const parseWarning = (value: unknown): MessageWarning | undefined =>
  value === 'distrusted' ||
  value === 'mismatched' ||
  value === 'unknown' ||
  value === 'forwarded' ||
  value === ''
    ? value
    : undefined

// A quote arrives as the server stored it; anything else is no quote.
const isQuote = (value: unknown): value is Quote =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Quote).url === 'string' &&
  typeof (value as Quote).network === 'string'

const parseReactionCounts = (value: unknown): ReactionCounts => {
  if (!value || typeof value !== 'object') {
    return {}
  }
  const counts: ReactionCounts = {}
  for (const [key, count] of Object.entries(value)) {
    if (isReactionId(key) && typeof count === 'number' && count > 0) {
      counts[key] = count
    }
  }
  return counts
}

const patchMessageReactionFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient,
  currentUserId?: string
) => {
  const messageId =
    typeof payload.message === 'string' ? payload.message : undefined
  if (!messageId || !chatId) {
    return
  }

  // The counts, and the viewer's own reaction where the frame says it was
  // theirs that changed: made on another device, it is not this one's
  // mutation's answer. A frame from an older chat app names no member.
  const reactionCounts = parseReactionCounts(payload.reactions)
  const mine =
    !!currentUserId &&
    typeof payload.member === 'string' &&
    payload.member === currentUserId
  const reaction: ReactionId | null =
    typeof payload.reaction === 'string' && isReactionId(payload.reaction)
      ? payload.reaction
      : null

  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) {
        return current
      }

      let found = false
      const pages = current.pages.map((page) => ({
        ...page,
        messages: page.messages.map((message) => {
          if (message.id !== messageId) {
            return message
          }
          found = true
          return mine
            ? { ...message, reactions: reactionCounts, reaction }
            : { ...message, reactions: reactionCounts }
        }),
      }))

      return found ? { ...current, pages } : current
    }
  )
  // The reaction may be on a reply in a thread the client holds: the frame
  // carries the counts, so each thread takes them in place rather than being
  // read again, which made an open thread reload on any reaction anywhere in
  // the chat.
  patchThreadMessages(queryClient, chatId, (message) =>
    message.id !== messageId
      ? message
      : mine
        ? { ...message, reactions: reactionCounts, reaction }
        : { ...message, reactions: reactionCounts }
  )
}

// How many of a thread's replies its root's bubble shows: the newest, as the
// server sends them (THREAD_SHOWN in chat.star).
const THREAD_SHOWN = 3

// Whether a root has earlier replies than its bubble shows.
const capped = (message: ChatMessage) =>
  (message.replies ?? 0) > (message.answers?.length ?? 0)

type ThreadSummary = Required<
  Pick<ChatMessage, 'replies' | 'latest' | 'answers'>
>

// A root's thread as it stands after a reply or a delete, from a frame of a
// chat app that sends it: the root takes it as it is, so a frame sent twice,
// or about a reply this page never held, leaves the root right. Undefined
// for an older chat app's frame, or one of another shape.
const threadSummary = (value: unknown): ThreadSummary | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  const summary = value as Record<string, unknown>
  if (
    typeof summary.replies !== 'number' ||
    typeof summary.latest !== 'number' ||
    !Array.isArray(summary.answers)
  )
    return undefined
  const answers = (summary.answers as unknown[]).filter(
    (answer): answer is ChatMessage =>
      typeof answer === 'object' &&
      answer !== null &&
      typeof (answer as ChatMessage).id === 'string' &&
      typeof (answer as ChatMessage).created === 'number'
  )
  return {
    replies: summary.replies,
    latest: summary.latest,
    answers: answers.map((answer) => ({
      ...answer,
      attachments: normalizeAttachments(answer.attachments),
    })),
  }
}

const markMessageDeletedFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const messageId =
    typeof payload.message === 'string' ? payload.message : undefined
  if (!messageId) {
    return
  }
  // The thread a deleted reply was in, and that thread as it now stands;
  // both absent from an older chat app's frame.
  const thread = typeof payload.thread === 'string' ? payload.thread : ''
  const summary = thread ? threadSummary(payload.root) : undefined

  // A root that shows fewer replies than it has has the next earlier one to
  // show in a deleted one's place, and a reply it does not show changes a
  // count it cannot work out: either way the page is read again.
  let reread = false
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) {
        return current
      }

      let found = false
      const pages = current.pages.map((page) => ({
        ...page,
        messages: page.messages.map((message): ChatMessage => {
          // The root, as the server now has it.
          if (summary && message.id === thread) {
            found = true
            return { ...message, ...summary }
          }
          // A reply in a root's bubble leaves it, and stops counting.
          if (message.answers?.some((answer) => answer.id === messageId)) {
            found = true
            if (capped(message)) reread = true
            const answers = message.answers.filter(
              (answer) => answer.id !== messageId
            )
            return {
              ...message,
              answers,
              replies: Math.max((message.replies ?? 1) - 1, 0),
              latest: answers.length ? answers[answers.length - 1].created : 0,
            }
          }
          // One of a root's earlier replies, which its bubble does not show.
          if (thread && message.id === thread) {
            reread = true
            return message
          }
          if (message.id !== messageId) {
            return message
          }
          found = true
          return {
            ...message,
            deleted: true,
            body: '',
            attachments: [],
            reactions: {},
            reaction: null,
          }
        }),
      }))

      return found ? { ...current, pages } : current
    }
  )
  if (reread) {
    void queryClient.invalidateQueries({ queryKey: chatKeys.messages(chatId) })
  }
  // A thread open in its panel holds the message apart from the timeline.
  patchThreadMessages(queryClient, chatId, (message) =>
    message.id === messageId
      ? {
          ...message,
          deleted: true,
          body: '',
          attachments: [],
          reactions: {},
          reaction: null,
        }
      : message
  )
}

const patchMessageEditFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const messageId =
    typeof payload.message === 'string' ? payload.message : undefined
  const body = typeof payload.body === 'string' ? payload.body : undefined
  const edited = typeof payload.edited === 'number' ? payload.edited : undefined
  const warning = parseWarning(payload.warning)
  // From a server that says; one older keeps the message as it was.
  const formatted =
    payload.formatted === 1 || payload.formatted === 0
      ? payload.formatted
      : undefined

  if (!messageId || body === undefined || edited === undefined) {
    return
  }
  const next = { body, edited, warning, formatted }

  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) return current

      let found = false
      const pages = current.pages.map((page) => ({
        ...page,
        messages: page.messages.map((message) => {
          if (message.id === messageId) {
            found = true
            return applyMessageEditLWW(message, next)
          }
          // A reply in its root's bubble.
          if (message.answers?.some((answer) => answer.id === messageId)) {
            found = true
            return {
              ...message,
              answers: message.answers.map((answer) =>
                answer.id === messageId
                  ? applyMessageEditLWW(answer, next)
                  : answer
              ),
            }
          }
          return message
        }),
      }))

      return found ? { ...current, pages } : current
    }
  )
  // A thread open in its panel holds the message apart from the timeline.
  patchThreadMessages(queryClient, chatId, (message) =>
    message.id === messageId
      ? applyMessageEditLWW(message, next)
      : message
  )
}

// A received message's quote, which the server reads after keeping the
// message: onto the message wherever it is held, in the timeline, in its
// root's bubble and in an open thread.
const patchMessageQuoteFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const messageId =
    typeof payload.message === 'string' ? payload.message : undefined
  if (!messageId || !isQuote(payload.quote)) return
  const quote = payload.quote
  const quoted = (message: ChatMessage) =>
    message.id === messageId ? { ...message, quote } : message
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) return current
      return {
        ...current,
        pages: current.pages.map((page) => ({
          ...page,
          messages: page.messages.map((message) =>
            message.answers?.some((answer) => answer.id === messageId)
              ? { ...message, answers: message.answers.map(quoted) }
              : quoted(message)
          ),
        })),
      }
    }
  )
  patchThreadMessages(queryClient, chatId, quoted)
}

// A member's delivered and displayed watermarks, onto the newest page whose
// receipts the conversation reads.
const patchReceiptFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const member = typeof payload.member === 'string' ? payload.member : ''
  const delivered =
    typeof payload.delivered === 'number' ? payload.delivered : 0
  const displayed =
    typeof payload.displayed === 'number' ? payload.displayed : 0
  if (!member) return
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages?.length) return current
      const [newest, ...rest] = current.pages
      const receipts = newest.receipts ?? []
      const existing = receipts.find((receipt) => receipt.member === member)
      const next = existing
        ? receipts.map((receipt) =>
            receipt.member === member
              ? {
                  ...receipt,
                  delivered: Math.max(receipt.delivered, delivered),
                  displayed: Math.max(receipt.displayed, displayed),
                }
              : receipt
          )
        : [...receipts, { member, name: '', delivered, displayed }]
      return { ...current, pages: [{ ...newest, receipts: next }, ...rest] }
    }
  )
}

// A span of a member's messages that could not be received, onto the newest
// page, where the conversation shows it at the time it was found. The page
// lists each gap once, as the server does.
const patchGapFromWebsocket = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const member = typeof payload.member === 'string' ? payload.member : ''
  const created = typeof payload.created === 'number' ? payload.created : 0
  if (!member || !created) return
  const name = typeof payload.name === 'string' ? payload.name : ''
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages?.length) return current
      const held = current.pages.some((page) =>
        (page.gaps ?? []).some(
          (gap) => gap.member === member && gap.created === created
        )
      )
      if (held) return current
      const [newest, ...rest] = current.pages
      const gaps = [...(newest.gaps ?? []), { member, name, created }]
      return { ...current, pages: [{ ...newest, gaps }, ...rest] }
    }
  )
}

// Replies in the order the server lists them: by time, then by id within a
// second.
const inOrder = (a: ChatMessage, b: ChatMessage) =>
  a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// A reply in a thread: counted on its root in the main timeline and shown in
// its bubble, and added to the thread where it is open, never put on the
// main timeline itself.
const addThreadReply = (
  chatId: string,
  message: ChatMessage,
  queryClient: QueryClient,
  summary?: ThreadSummary
) => {
  const root = message.thread!
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.thread(chatId, root),
    (current) => {
      if (!current?.pages?.length) return current
      const present = current.pages.some((page) =>
        page.messages.some((existing) => isSameMessage(message, existing))
      )
      if (present) return current
      const [newest, ...rest] = current.pages
      return {
        ...current,
        pages: [
          { ...newest, messages: [...newest.messages, message] },
          ...rest,
        ],
      }
    }
  )
  let reread = false
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) return current
      let found = false
      const pages = current.pages.map((page) => ({
        ...page,
        messages: page.messages.map((existing) => {
          if (existing.id !== root) return existing
          found = true
          // The thread as the server now has it, the new reply included.
          if (summary) return { ...existing, ...summary }
          const answers = existing.answers ?? []
          // One the bubble holds was counted when it was read.
          if (answers.some((answer) => isSameMessage(message, answer)))
            return existing
          // One older than every reply shown, on a root with earlier replies
          // than it shows, may be one of those, already counted: the page is
          // read again rather than guessed at.
          if (
            capped(existing) &&
            answers.length &&
            inOrder(message, answers[0]) < 0
          ) {
            reread = true
            return existing
          }
          // The bubble keeps the newest, and the count takes the new one.
          return {
            ...existing,
            replies: (existing.replies ?? 0) + 1,
            latest: Math.max(existing.latest ?? 0, message.created),
            answers: [...answers, message].sort(inOrder).slice(-THREAD_SHOWN),
          }
        }),
      }))
      return found ? { ...current, pages } : current
    }
  )
  if (reread) {
    void queryClient.invalidateQueries({ queryKey: chatKeys.messages(chatId) })
  }
}

// A deleted message is marked so in every thread the client holds, a reply
// or the thread's root, as the main timeline marks it, rather than reading
// the thread again: the delete frame already carries all there is to know,
// and the root's thread summary it brings is set on the timeline by
// markMessageDeletedFromWebsocket.
const markThreadReplyDeleted = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient
) => {
  const messageId =
    typeof payload.message === 'string' ? payload.message : undefined
  if (!messageId) return
  patchThreadMessages(queryClient, chatId, (message) =>
    message.id === messageId
      ? {
          ...message,
          deleted: true,
          body: '',
          attachments: [],
          reactions: {},
          reaction: null,
        }
      : message
  )
}

export const handleWebsocketEvent = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient,
  currentUserId?: string
): 'event' | 'message' | 'reaction' => {
  if (!chatId) {
    return 'message'
  }

  const event = payload.event as string | undefined
  if (event) {
    switch (event) {
      case 'reaction':
        patchMessageReactionFromWebsocket(
          chatId,
          payload,
          queryClient,
          currentUserId
        )
        return 'reaction'
      case 'delete':
        markMessageDeletedFromWebsocket(chatId, payload, queryClient)
        markThreadReplyDeleted(chatId, payload, queryClient)
        return 'event'
      case 'edit':
        patchMessageEditFromWebsocket(chatId, payload, queryClient)
        return 'event'
      case 'quote':
        patchMessageQuoteFromWebsocket(chatId, payload, queryClient)
        return 'event'
      case 'decrypted':
        // A message whose keys came: its text and files are read again, in
        // the timeline and in any thread holding it or under it.
        void queryClient.invalidateQueries({
          queryKey: chatKeys.messages(chatId),
        })
        void queryClient.invalidateQueries({
          queryKey: chatKeys.threads(chatId),
        })
        return 'event'
      case 'typing':
        if (
          typeof payload.member === 'string' &&
          payload.member !== currentUserId
        ) {
          if (payload.typing === false) {
            typingClear(chatId, payload.member)
          } else {
            typingAdd(
              chatId,
              payload.member,
              typeof payload.name === 'string' ? payload.name : '',
              typeof payload.held === 'number' ? payload.held : undefined
            )
          }
        }
        return 'event'
      case 'receipt':
        patchReceiptFromWebsocket(chatId, payload, queryClient)
        return 'event'
      case 'gap':
        patchGapFromWebsocket(chatId, payload, queryClient)
        return 'event'
      case 'removed':
      case 'rename':
      case 'leave':
      case 'member/add':
      case 'member/remove': {
        // We lose access to this chat when we are removed, or when the leave
        // event is our own (the server echoes our leave back to us). Refetching
        // this chat's detail/members then 403s, so refresh the list but skip
        // this chat. `removed` never carries a member and only ever targets us.
        const iLostAccess =
          event === 'removed' ||
          (event === 'leave' &&
            !!currentUserId &&
            payload.member === currentUserId)
        if (iLostAccess) {
          void invalidateChatsExceptChat(queryClient, chatId)
          return 'event'
        }
        // exact: both keys prefix-match ['chats', id, 'messages'], so a plain
        // invalidate refetched every loaded page of the open conversation to
        // learn a name or a roster changed. The members key is its own entry.
        void queryClient.invalidateQueries({
          queryKey: chatKeys.all(),
          exact: true,
        })
        void queryClient.invalidateQueries({
          queryKey: chatKeys.detail(chatId),
          exact: true,
        })
        void queryClient.invalidateQueries({
          queryKey: ['chats', chatId, 'members'],
        })
        return 'event'
      }
    }
  }

  return 'message'
}

// The frames that change what a page holds: its messages, and the members'
// receipts and gaps the newest page carries.
const CHANGES = new Set(['delete', 'edit', 'quote', 'reaction', 'receipt', 'gap'])

// Those that change what a thread's page holds, its root or replies: a
// thread carries no receipts or gaps.
const THREAD_CHANGES = new Set(['delete', 'edit', 'quote', 'reaction'])

export const appendMessageToCache = (
  chatId: string,
  payload: NormalizedChatWebsocketMessagePayload,
  queryClient: QueryClient,
  unknownSenderLabel: string,
  currentUserId?: string
) => {
  if (!chatId) {
    return
  }

  // A read of a page under way answers from before this frame, and would
  // undo it on landing: one that changes the messages starts the read again,
  // the timeline's, or a thread's, whose first page holds its root, for a
  // frame that changes a thread: a new message only where it is a reply.
  const event = typeof payload.event === 'string' ? payload.event : ''
  const reread = [
    {
      queryKey: chatKeys.messages(chatId),
      changes: !event || CHANGES.has(event),
    },
    {
      queryKey: chatKeys.threads(chatId),
      changes: event ? THREAD_CHANGES.has(event) : Boolean(payload.thread),
    },
  ]
  for (const { queryKey, changes } of reread) {
    if (changes && queryClient.isFetching({ queryKey }) > 0) {
      queueMicrotask(() => {
        void queryClient.invalidateQueries({ queryKey })
      })
    }
  }

  const eventKind = handleWebsocketEvent(
    chatId,
    payload,
    queryClient,
    currentUserId
  )
  if (eventKind === 'event' || eventKind === 'reaction') {
    return
  }

  if (typeof payload.member === 'string') typingClear(chatId, payload.member)

  const incoming = createMessageFromPayload(chatId, payload, unknownSenderLabel)
  if (incoming.thread) {
    addThreadReply(chatId, incoming, queryClient, threadSummary(payload.root))
    return
  }

  // Update infinite query data structure (pages array)
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      const incomingMessage = createMessageFromPayload(
        chatId,
        payload,
        unknownSenderLabel
      )

      if (!current || !current.pages || current.pages.length === 0) {
        // Initialize with a single page containing the message
        return {
          pages: [{ messages: [incomingMessage] }],
          pageParams: [undefined],
        }
      }

      // Check if message already exists in any page
      const alreadyExists = current.pages.some((page) =>
        page.messages.some((message) => isSameMessage(incomingMessage, message))
      )

      if (alreadyExists) {
        return current
      }

      const more =
        nextMessagesPage(
          current.pages[current.pages.length - 1],
          current.pageParams as Parameters<typeof nextMessagesPage>[1]
        ) !== undefined
      const pages = placeMessage(current.pages, incomingMessage, more)
      return pages ? { ...current, pages } : current
    }
  )
}

/**
 * The pages with a message put where it belongs by (created, id), as the
 * server lists them: one a lost span brings back is older than the newest
 * held, and goes among them, not after them. Pages are held newest first,
 * each oldest first. A message older than every one held, while older pages
 * remain to be read, is left to the page that holds it: null.
 */
export function placeMessage<
  T extends { messages: ChatMessage[] },
>(pages: T[], message: ChatMessage, more: boolean): T[] | null {
  let index = pages.findIndex(
    (page) =>
      page.messages.length > 0 && inOrder(page.messages[0], message) <= 0
  )
  if (index < 0) {
    if (more && pages.some((page) => page.messages.length > 0)) return null
    // Older than every message held, with nothing older to read: the last
    // page that holds any takes it first.
    let last = pages.length - 1
    while (last > 0 && pages[last].messages.length === 0) last--
    index = last
  }
  const held = pages[index].messages
  let at = held.findIndex((existing) => inOrder(message, existing) < 0)
  if (at < 0) at = held.length
  return pages.map((page, i) =>
    i === index
      ? { ...page, messages: [...held.slice(0, at), message, ...held.slice(at)] }
      : page
  )
}

export const useChatWebsocket = (
  chatId?: string,
  chatKey?: string,
  currentUserId?: string
): UseChatWebsocketResult => {
  const { t } = useLingui()
  const unknownSenderLabel = t`Unknown`
  const manager = useWebsocketManager()
  const queryClient = useQueryClient()
  const [snapshot, setSnapshot] = useState<{
    status: WebsocketConnectionStatus
    retries: number
    lastError?: string
  } | null>(null)
  const [lastMessage, setLastMessage] =
    useState<NormalizedChatWebsocketMessagePayload>()

  useEffect(() => {
    setLastMessage(undefined)
    setSnapshot(null)

    if (!chatId || !manager) {
      return undefined
    }

    // Whether this subscription's socket has been open, and has dropped since.
    let opened = false
    let dropped = false

    const unsubscribe = manager.subscribe(chatId, {
      chatKey,
      onMessage: (event) => {
        const normalizedPayload = normalizePayload(event.payload)
        setLastMessage(normalizedPayload)
        appendMessageToCache(
          event.chat,
          normalizedPayload,
          queryClient,
          unknownSenderLabel,
          currentUserId
        )
      },
      onStatusChange: (nextSnapshot) => {
        setSnapshot(nextSnapshot)
        if (nextSnapshot.status === 'ready') {
          // A message, an edit or a change of members while the socket was
          // down sent a frame that never arrived, and the next one to arrive
          // would be added below the gap as if nothing were missing. So the
          // conversation is asked for again: its messages, any open thread,
          // its details and members. The list of chats has a socket of its
          // own that does the same (useChatListLive).
          if (dropped) {
            void queryClient.invalidateQueries({
              queryKey: chatKeys.detail(chatId),
            })
          }
          opened = true
          dropped = false
        } else if (opened) {
          dropped = true
        }
      },
    })

    return () => {
      unsubscribe()
    }
  }, [chatId, chatKey, manager, queryClient, currentUserId, unknownSenderLabel])

  const forceReconnect = useCallback(() => {
    if (chatId && manager) {
      manager.forceReconnect(chatId)
    }
  }, [chatId, manager])

  return {
    status: snapshot?.status ?? 'idle',
    retries: snapshot?.retries ?? 0,
    error: snapshot?.lastError,
    lastMessage,
    forceReconnect,
  }
}
