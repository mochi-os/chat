// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import type { Quote } from '@mochi/web'

// 'active' = current member; 'left' = we left voluntarily (kept read-only);
// 'removed' = removed by another member (kept read-only); 'deleted' = hidden
// tombstone (never sent in the chat list); 'invited' = a room on a linked
// account the user is invited to and has not accepted.
type ChatStatus = 'active' | 'left' | 'removed' | 'deleted' | 'invited'

// The networks a conversation may be on besides Mochi: a hosted fediverse
// account's, and a linked XMPP, Matrix or Mastodon account's.
export type ChatNetwork = 'fediverse' | 'xmpp' | 'matrix' | 'mastodon'

// Whether a conversation is on a linked XMPP or Matrix account, which carry
// typing, read markers and presence.
export const chatLinked = (chat: Pick<Chat, 'network'>): boolean =>
  chat.network === 'xmpp' || chat.network === 'matrix'

// A missing status is treated as active so older cached rows keep working.
export const chatActive = (chat: Pick<Chat, 'status'>): boolean =>
  (chat.status ?? 'active') === 'active'

export interface Chat {
  id: string
  key: string
  name: string
  updated: number
  members: number
  other?: string // For 2-member chats: the other member's entity ID
  status?: ChatStatus
  unread?: number
  // A conversation on another network: the user's account it is had through,
  // that account's address and its network.
  account?: string
  address?: string
  network?: ChatNetwork
  // A room's id on its network.
  room?: string
  // Whether its network encrypts it, which the server does for it.
  encrypted?: number
  // 1 for a chat between two people, kept from when it was made: its name is
  // each side's own label and it takes no third member; a group, however
  // few are left in it, is 0.
  pair?: number
}

export interface MarkReadRequest {
  read?: number
}

export interface MarkReadResponse {
  read: number
}

interface ChatMember {
  id: string
  name: string
  /** For someone from Matrix or XMPP, the member whose server relays them. */
  relay?: string
  /** In a room on another network: owner, admin, moderator or visitor. */
  role?: string
}

interface ChatDetail extends Omit<Chat, 'members'> {
  members: ChatMember[]
}

export interface ChatViewResponse {
  chat: ChatDetail
  identity: string
}

export type ReactionId =
  | 'like'
  | 'dislike'
  | 'laugh'
  | 'amazed'
  | 'love'
  | 'sad'
  | 'angry'
  | 'agree'
  | 'disagree'

export type ReactionCounts = Partial<Record<ReactionId, number>>

export interface ChatMessageAttachment {
  id: string
  name: string
  size: number
  type: string
  content_type?: string
  url?: string
  thumbnail_url?: string
  created?: number
  caption?: string
}

export interface ChatMessage {
  id: string
  chat: string
  body: string
  member: string
  name: string
  created: number
  reply?: string | null
  attachments: ChatMessageAttachment[]
  reactions?: ReactionCounts
  reaction?: ReactionId | null
  deleted?: boolean
  edited?: number
  // The post on another network the message's first link quotes.
  quote?: Quote | null
  // The message a reply in a thread is under; empty on the main timeline.
  thread?: string
  // 1 where the text is written in the composer's formatting, lib/web's
  // text-format subset; 0 for text written plain, before the composer or by
  // a client without it, whose characters are shown as typed.
  formatted?: number
  // On the main timeline: how many replies the message's thread has, and
  // when the latest came.
  replies?: number
  latest?: number
  // On the main timeline: the newest few replies in the message's thread,
  // oldest first among them, shown in its bubble; replies less their number
  // is how many earlier ones the thread holds.
  answers?: ChatMessage[]
  // How it came: 0 readable; 1 encrypted, with no text or files while its
  // keys have not come; 2 encrypted before the account was added to Mochi,
  // 3 encrypted for other devices only, 4 from a device whose key changed
  // from the one the user decided on, and 5 from a device the user
  // distrusted, none of which can be read here.
  encrypted?: number
  // A Matrix message read from a device the user distrusted, from one whose
  // keys do not match those it was sent with, or whose key came from no
  // device known to be the sender's, made by one (unknown) or passed on by
  // one (forwarded): shown with the warning.
  warning?: MessageWarning
}

export type MessageWarning =
  | ''
  | 'distrusted'
  | 'mismatched'
  | 'unknown'
  | 'forwarded'

// How far a member has received and read the conversation: every message up
// to each time.
export interface ChatReceipt {
  member: string
  name: string
  delivered: number
  displayed: number
}

// Where messages a member sent could not be received: a span of their stream
// that was lost and could not be fetched again, found at `created`.
export interface ChatGap {
  member: string
  name: string
  created: number
}

interface PaginationMeta {
  total?: number
  page?: number
  limit?: number
}

export interface GetChatsResponse extends PaginationMeta {
  chats: Chat[]
}

export interface GetMessagesResponse extends PaginationMeta {
  messages: ChatMessage[]
  chat?: Chat
  more?: boolean
  // Opaque keyset cursor for the next (older) page; null on the last one.
  cursor?: string | null
  receipts?: ChatReceipt[]
  gaps?: ChatGap[]
  // On a thread's first page: the message the thread is under, null where
  // the conversation does not hold it.
  root?: ChatMessage | null
}

export interface ChatSearchResult {
  id: string
  member: string
  name: string
  body: string
  created: number
  // A reply in a thread: the message the thread is under. Empty, or absent
  // from an older server, on the main timeline.
  thread?: string
}

export interface SearchMessagesResponse {
  query: string
  results: ChatSearchResult[]
  // The messages the threads of the results that are replies are under.
  roots?: ChatMessage[]
}

export interface CreateChatRequest {
  name: string
  members: string
  // A conversation on one of the user's accounts on another network, with
  // members by their addresses there.
  account?: string
}

export interface CreateChatResponse {
  id: string
  members: ChatMember[]
  name: string
}

interface NewChatFriend {
  class: string
  id: string
  identity: string
  name: string
  chat?: string
}

// One of the user's accounts on another network a conversation can be had
// through.
export interface ChatAccount {
  id: string
  identifier: string
  network?: ChatNetwork
}

export interface GetNewChatResponse {
  friends: NewChatFriend[]
  name: string
  accounts?: ChatAccount[]
  // The networks the server offers an account on that chats are had on.
  offered?: string[]
}

type SendMessageAttachment = File | Blob

export interface SendMessageRequest {
  // The id the message takes, chosen here (mintId) and kept when it is sent
  // again: the server finishes a send it already has, never making it twice.
  id?: string
  body: string
  reply?: string
  attachments?: SendMessageAttachment[]
  mentions?: string[]
  captions?: string[]
  thread?: string
  // The user's choice to send it unencrypted where the conversation was
  // encrypted and can no longer be encrypted to everyone in it.
  unencrypted?: boolean
}

export interface SendMessageResponse {
  id: string
  unsent?: string[] // what a message on another network went without, in the user's language
}

export interface EditMessageResponse {
  id: string
  edited: number
}

export interface GetMembersResponse {
  members: ChatMember[]
}

export interface RenameRequest {
  name: string
}

export interface RenameResponse {
  success: boolean
}

export interface LeaveRequest {
  delete?: boolean
}

export interface LeaveResponse {
  success: boolean
}

export interface DeleteResponse {
  success: boolean
}

export interface AcceptResponse {
  id: string
}

export interface DeclineResponse {
  declined: boolean
}

export interface MemberAddRequest {
  member: string
}

export interface MemberAddResponse {
  success: boolean
  member: ChatMember
}

export interface MemberRemoveRequest {
  member: string
}

export interface MemberRemoveResponse {
  success: boolean
}

export interface ReactToMessageResponse {
  reactions: ReactionCounts
  reaction: ReactionId | null
}

export interface DeleteMessagesResponse {
  deleted: string[]
}

export interface ForwardMessagesResponse {
  forwarded: string[]
  destination: string
}

// Whom may start a chat with this user (the policy preference).
export type ChatPolicy = 'friends' | 'anyone'

export interface ChatPreferences {
  policy: ChatPolicy
  // What the user shares, each on until turned off.
  presence: boolean
  receipts: boolean
  typing: boolean
}

type PresenceStatus = 'online' | 'away' | 'busy' | 'offline' | ''

export interface ChatPresence {
  member: string
  status: PresenceStatus
  message: string
  seen: number
}

interface PersonSearchResult {
  id: string
  name: string
  fingerprint: string
}

export interface PersonSearchResponse {
  results: PersonSearchResult[]
}
