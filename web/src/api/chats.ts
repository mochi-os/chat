// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { createAppClient, toast, type TransferProgress } from '@mochi/web'
import endpoints from './endpoints'
import type {
  Chat,
  GetChatsResponse,
  GetMembersResponse,
  GetMessagesResponse,
  SearchMessagesResponse,
  SendMessageRequest,
  SendMessageResponse,
  EditMessageResponse,
  GetNewChatResponse,
  CreateChatRequest,
  CreateChatResponse,
  ChatViewResponse,
  RenameRequest,
  RenameResponse,
  LeaveRequest,
  LeaveResponse,
  DeleteResponse,
  AcceptResponse,
  DeclineResponse,
  MemberAddRequest,
  MemberAddResponse,
  MemberRemoveRequest,
  MemberRemoveResponse,
  MarkReadRequest,
  MarkReadResponse,
  ReactToMessageResponse,
  DeleteMessagesResponse,
  ForwardMessagesResponse,
  ChatPreferences,
  ChatPresence,
  PersonSearchResponse,
} from './types/chats'

// Re-export types for convenience
export * from './types/chats'

const client = createAppClient({ appName: 'chat' })

// What a message on another network went without, a line each, worded by the
// server in the user's language. The message is sent either way.
function sayUnsent(sent: SendMessageResponse): SendMessageResponse {
  for (const line of sent.unsent ?? []) {
    toast.warning(line)
  }
  return sent
}

const unwrapData = <T>(raw: unknown): T => {
  if (raw && typeof raw === 'object' && 'data' in raw) {
    return (raw as { data: T }).data
  }
  return raw as T
}

// A call whose address is built from a chat id is async, so an id the
// endpoint table refuses rejects the call as a failed request would, rather
// than throwing out of an effect or an event handler.
export const chatsApi = {
  list: (): Promise<GetChatsResponse> =>
    client
      .get<{ data: Chat[] }>(endpoints.chat.list)
      .then((res) => ({ chats: res.data })),

  detail: async (chatId: string) =>
    client
      .get<ChatViewResponse | { data: ChatViewResponse }>(
        endpoints.chat.detail(chatId)
      )
      .then((res) => unwrapData<ChatViewResponse>(res)),

  messages: async (
    chatId: string,
    params?: { cursor?: string; limit?: number; thread?: string }
  ) =>
    client
      .get<GetMessagesResponse | { data: GetMessagesResponse }>(
        endpoints.chat.messages(chatId),
        {
          params: {
            cursor: params?.cursor,
            limit: params?.limit,
            thread: params?.thread,
          },
        }
      )
      .then((res) => unwrapData<GetMessagesResponse>(res)),

  search: async (chatId: string, params: { q: string }) =>
    client
      .get<SearchMessagesResponse | { data: SearchMessagesResponse }>(
        endpoints.chat.search(chatId),
        { params }
      )
      .then((res) => unwrapData<SearchMessagesResponse>(res)),

  markRead: async (chatId: string, payload?: MarkReadRequest) =>
    client
      .post<MarkReadResponse | { data: MarkReadResponse }>(
        endpoints.chat.read(chatId),
        payload ?? {}
      )
      .then((res) => unwrapData<MarkReadResponse>(res)),

  sendMessage: async (
    chatId: string,
    payload: SendMessageRequest,
    onProgress?: (event: TransferProgress) => void
  ) => {
    // Check if we need to send as FormData (for attachments)
    if (payload.attachments && payload.attachments.length > 0) {
      const formData = new FormData()
      if (payload.id) formData.append('id', payload.id)
      formData.append('body', payload.body)
      // Written in the composer, whose text is in the formatting.
      formData.append('formatted', 'true')
      if (payload.reply) {
        formData.append('reply', payload.reply)
      }
      if (payload.mentions && payload.mentions.length > 0) {
        formData.append('mentions', JSON.stringify(payload.mentions))
      }
      if (payload.captions && payload.captions.length > 0) {
        formData.append('captions', JSON.stringify(payload.captions))
      }
      if (payload.thread) {
        formData.append('thread', payload.thread)
      }
      if (payload.unencrypted) {
        formData.append('unencrypted', 'true')
      }
      payload.attachments.forEach((file) => {
        formData.append('files', file)
      })

      return client
        .post<SendMessageResponse | { data: SendMessageResponse }, FormData>(
          endpoints.chat.send(chatId),
          formData,
          { timeout: 0, onUploadProgress: onProgress }
        )
        .then((res) => sayUnsent(unwrapData<SendMessageResponse>(res)))
    }

    return client
      .post<SendMessageResponse | { data: SendMessageResponse }>(
        endpoints.chat.send(chatId),
        { ...payload, formatted: true }
      )
      .then((res) => sayUnsent(unwrapData<SendMessageResponse>(res)))
  },

  editMessage: async (
    chatId: string,
    messageId: string,
    body: string
  ): Promise<EditMessageResponse> =>
    client
      .post<EditMessageResponse | { data: EditMessageResponse }>(
        endpoints.chat.messagesEdit(chatId),
        {
          chat: chatId,
          message: messageId,
          body,
          // Edited in the composer, which writes the formatting; a message
          // written plain is loaded into it escaped (editable).
          formatted: true,
        }
      )
      .then((res) => unwrapData<EditMessageResponse>(res)),

  getFriendsForNewChat: () =>
    client
      .get<{ data: GetNewChatResponse }>(endpoints.chat.new)
      .then((res) => res.data),

  personSearch: (search: string) =>
    client
      .post<{ data: PersonSearchResponse }>(endpoints.chat.personSearch, {
        search,
      })
      .then((res) => res.data),

  getPreferences: () =>
    client
      .get<{ data: ChatPreferences }>(endpoints.chat.preferencesGet)
      .then((res) => res.data),

  // The action answers {"data": {}} - there is nothing to read back, so the
  // call resolves to void rather than unknown.
  setPreferences: (changes: Partial<ChatPreferences>): Promise<void> =>
    client
      .post<{ data: Record<string, never> }>(
        endpoints.chat.preferencesSet,
        Object.fromEntries(
          Object.entries(changes).map(([key, value]) => [
            key,
            typeof value === 'boolean' ? String(value) : value,
          ])
        )
      )
      .then(() => undefined),

  // Tell the other members the user is typing; the server sends nothing where
  // the user has turned typing off.
  typing: async (chatId: string): Promise<void> =>
    client
      .post<{ data: { sent: boolean } }>(endpoints.chat.typing(chatId), {})
      .then(() => undefined),

  presence: async (chatId: string, member?: string) =>
    client
      .get<{ data: ChatPresence }>(endpoints.chat.presence(chatId), {
        params: { member },
      })
      .then((res) => res.data),

  // Making a chat on another network, and accepting an invitation to one,
  // wait on the account's server, up to a linked account's own limit for each
  // request. No limit of the client's own, since the server always answers,
  // and a shorter one reported a failure for a chat that was made.
  create: (payload: CreateChatRequest) =>
    client
      .post<CreateChatResponse | { data: CreateChatResponse }>(
        endpoints.chat.create,
        payload,
        { timeout: 0 }
      )
      .then((res) => unwrapData<CreateChatResponse>(res)),

  getMembers: async (chatId: string) =>
    client
      .get<GetMembersResponse | { data: GetMembersResponse }>(
        endpoints.chat.members(chatId)
      )
      .then((res) => unwrapData<GetMembersResponse>(res)),

  rename: async (chatId: string, payload: RenameRequest) =>
    client
      .post<RenameResponse | { data: RenameResponse }>(
        endpoints.chat.rename(chatId),
        payload
      )
      .then((res) => unwrapData<RenameResponse>(res)),

  leave: async (chatId: string, payload: LeaveRequest) =>
    client
      .post<LeaveResponse | { data: LeaveResponse }>(
        endpoints.chat.leave(chatId),
        payload
      )
      .then((res) => unwrapData<LeaveResponse>(res)),

  delete: async (chatId: string) =>
    client
      .post<DeleteResponse | { data: DeleteResponse }>(
        endpoints.chat.delete(chatId)
      )
      .then((res) => unwrapData<DeleteResponse>(res)),

  accept: async (chatId: string) =>
    client
      .post<AcceptResponse | { data: AcceptResponse }>(
        endpoints.chat.accept(chatId),
        undefined,
        { timeout: 0 }
      )
      .then((res) => unwrapData<AcceptResponse>(res)),

  decline: async (chatId: string) =>
    client
      .post<DeclineResponse | { data: DeclineResponse }>(
        endpoints.chat.decline(chatId)
      )
      .then((res) => unwrapData<DeclineResponse>(res)),

  addMember: async (chatId: string, payload: MemberAddRequest) =>
    client
      .post<MemberAddResponse | { data: MemberAddResponse }>(
        endpoints.chat.memberAdd(chatId),
        payload
      )
      .then((res) => unwrapData<MemberAddResponse>(res)),

  removeMember: async (chatId: string, payload: MemberRemoveRequest) =>
    client
      .post<MemberRemoveResponse | { data: MemberRemoveResponse }>(
        endpoints.chat.memberRemove(chatId),
        payload
      )
      .then((res) => unwrapData<MemberRemoveResponse>(res)),

  reactToMessage: async (
    chatId: string,
    messageId: string,
    reaction: string
  ): Promise<ReactToMessageResponse> =>
    client
      .post<
        ReactToMessageResponse | { data: ReactToMessageResponse },
        { chat: string; message: string; reaction: string }
      >(endpoints.chat.react(chatId), {
        chat: chatId,
        message: messageId,
        reaction: reaction || 'none',
      })
      .then((res) => unwrapData<ReactToMessageResponse>(res)),

  // Delete messages for everyone. The source chat is the URL entity; the
  // backend skips ids the caller doesn't own. messages is a JSON-encoded
  // array string sent form-encoded (same convention as photo-reorder ids).
  deleteMessages: async (
    chatId: string,
    messageIds: string[]
  ): Promise<DeleteMessagesResponse> =>
    client
      .post<DeleteMessagesResponse | { data: DeleteMessagesResponse }>(
        endpoints.chat.messagesDelete(chatId),
        new URLSearchParams({ messages: JSON.stringify(messageIds) }),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      )
      .then((res) => unwrapData<DeleteMessagesResponse>(res)),

  // Forward messages from this (source) chat into another chat. body +
  // attachments are copied as new messages authored by the caller.
  forwardMessages: async (
    chatId: string,
    messageIds: string[],
    toChat: string
  ): Promise<ForwardMessagesResponse> =>
    client
      .post<ForwardMessagesResponse | { data: ForwardMessagesResponse }>(
        endpoints.chat.messagesForward(chatId),
        new URLSearchParams({
          messages: JSON.stringify(messageIds),
          destination: toChat,
        }),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      )
      .then((res) => unwrapData<ForwardMessagesResponse>(res)),

  // Forward to a friend with no chat yet. The server validates the source
  // messages BEFORE creating anything, so an empty or refused forward cannot
  // leave an orphaned chat behind - which is what create-then-forward did.
  forwardMessagesToFriend: async (
    chatId: string,
    messageIds: string[],
    member: string
  ): Promise<ForwardMessagesResponse> =>
    client
      .post<ForwardMessagesResponse | { data: ForwardMessagesResponse }>(
        endpoints.chat.messagesForwardFriend(chatId),
        new URLSearchParams({
          messages: JSON.stringify(messageIds),
          member,
        }),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      )
      .then((res) => unwrapData<ForwardMessagesResponse>(res)),
}
