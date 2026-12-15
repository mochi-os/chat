// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useEffect, useState } from 'react'
import {
  useMutation,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
  type UseQueryOptions,
  type InfiniteData,
} from '@tanstack/react-query'
import {
  optimisticFields,
  type FieldsPlace,
  useQueryWithError,
  useInfiniteQueryWithError,
  type TransferProgress,
} from '@mochi/web'
import {
  chatsApi,
  type ChatPreferences,
  type GetChatsResponse,
  type GetMembersResponse,
  type GetMessagesResponse,
  type SendMessageRequest,
  type SendMessageResponse,
  type EditMessageResponse,
  type GetNewChatResponse,
  type CreateChatRequest,
  type CreateChatResponse,
  type ChatViewResponse,
  type RenameRequest,
  type RenameResponse,
  type LeaveRequest,
  type LeaveResponse,
  type DeleteResponse,
  type MemberAddRequest,
  type MemberAddResponse,
  type MemberRemoveRequest,
  type MemberRemoveResponse,
  type MarkReadRequest,
  type DeleteMessagesResponse,
  type ForwardMessagesResponse,
} from '@/api/chats'
import type { ChatMessage } from '@/api/types/chats'
import { USER_KEY } from '@/lib/websocket-manager'
import { useWebsocketManager } from '@/hooks/useWebsocketManager'
import { applyMessageEditLWW } from '@/features/chats/utils/message-edit-lww'

export const chatKeys = {
  all: () => ['chats'] as const,
  detail: (chatId: string) => ['chats', chatId] as const,
  messages: (chatId: string) => ['chats', chatId, 'messages'] as const,
  thread: (chatId: string, root: string) =>
    ['chats', chatId, 'thread', root] as const,
  // Every thread of a conversation, whichever is open.
  threads: (chatId: string) => ['chats', chatId, 'thread'] as const,
  presence: (chatId: string) => ['chats', chatId, 'presence'] as const,
  newChat: () => ['chats', 'new'] as const,
  preferences: () => ['chats', 'preferences'] as const,
}

// A thread's replies are held apart from the timeline, each open thread in a
// query of its own (chatKeys.thread): a change to a message reaches whichever
// of the chat's threads holds it, its root among them, as well as the
// timeline. change answers the message as it is, or as it now is.
export const patchThreadMessages = (
  queryClient: QueryClient,
  chatId: string,
  change: (message: ChatMessage) => ChatMessage
) =>
  queryClient.setQueriesData<InfiniteData<GetMessagesResponse>>(
    { queryKey: ['chats', chatId, 'thread'] },
    (current) => {
      if (!current?.pages) return current
      let found = false
      const pages = current.pages.map((page) => {
        const messages = page.messages.map((message) => {
          const next = change(message)
          if (next !== message) found = true
          return next
        })
        const root = page.root ? change(page.root) : page.root
        if (root !== page.root) found = true
        return { ...page, messages, root }
      })
      return found ? { ...current, pages } : current
    }
  )

/**
 * The message a thread is under, as the thread's first page carries it:
 * undefined while that page loads, null where the thread has none or the
 * page could not be had. A later request that fails (earlier replies, a
 * refresh) keeps the pages already held, and the root with them.
 */
export function threadRootOf(query: {
  data?: InfiniteData<GetMessagesResponse>
  isError: boolean
}): ChatMessage | null | undefined {
  if (query.data) return query.data.pages[0]?.root ?? null
  return query.isError ? null : undefined
}

export const invalidateChatsExceptChat = (
  queryClient: QueryClient,
  chatId: string
) =>
  queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === 'chats' && query.queryKey[1] !== chatId,
  })

export const useChatDetailQuery = (
  chatId?: string,
  options?: Omit<
    UseQueryOptions<
      ChatViewResponse,
      Error,
      ChatViewResponse,
      ReturnType<typeof chatKeys.detail>
    >,
    'queryKey' | 'queryFn'
  >
) =>
  useQueryWithError({
    queryKey: chatKeys.detail(chatId ?? 'unknown'),
    enabled: Boolean(chatId) && (options?.enabled ?? true),
    queryFn: () => {
      if (!chatId) {
        throw new Error('Chat ID is required')
      }
      return chatsApi.detail(chatId)
    },
    ...options,
  })

export const useChatsQuery = (
  options?: Pick<
    UseQueryOptions<
      GetChatsResponse,
      Error,
      GetChatsResponse,
      ReturnType<typeof chatKeys.all>
    >,
    'enabled' | 'staleTime' | 'gcTime' | 'refetchInterval'
  >
) =>
  useQueryWithError({
    queryKey: chatKeys.all(),
    queryFn: () => chatsApi.list(),
    ...options,
  })

/** How long a burst of list frames waits before the list is read again. */
const LIST_DEBOUNCE = 300

/**
 * Keep the chat list current from the user's own socket, which says when it
 * changed - a chat started or gone, a rename, a member, a message moving one
 * up, a read - and read it again once it opens after being down. Answers
 * whether the socket is open: only while it is not is the list read on a
 * timer.
 */
export function useChatListLive(): boolean {
  const manager = useWebsocketManager()
  const queryClient = useQueryClient()
  const [live, setLive] = useState(false)
  useEffect(() => {
    if (!manager) return undefined
    let opened = false
    let lost = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({
          queryKey: chatKeys.all(),
          exact: true,
        })
      }, LIST_DEBOUNCE)
    }
    const unsubscribe = manager.subscribe(USER_KEY, {
      chatKey: USER_KEY,
      onMessage: (event) => {
        if (event.payload.event === 'list') read()
      },
      onStatusChange: (snapshot) => {
        const ready = snapshot.status === 'ready'
        if (ready) {
          // Open again: what changed while it was down is read once.
          if (lost) read()
          opened = true
          lost = false
        } else if (opened) {
          lost = true
        }
        setLive(ready)
      },
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
      setLive(false)
    }
  }, [manager, queryClient])
  return live
}

const DEFAULT_PAGE_SIZE = 30

// The server's opaque keyset cursor carried between pages; `undefined` on the
// first page loads the newest messages.
type MessagesPageParam = string | undefined

// The cursor for the next (older) page: none when the server says the list
// is exhausted, and none when that cursor was already requested, since a
// repeated cursor would refetch the same page forever.
export function nextMessagesPage(
  lastPage: GetMessagesResponse,
  requested: readonly MessagesPageParam[]
): MessagesPageParam {
  if (!lastPage.more || !lastPage.cursor) {
    return undefined
  }
  return requested.includes(lastPage.cursor) ? undefined : lastPage.cursor
}

export const useInfiniteMessagesQuery = (chatId?: string) =>
  useInfiniteQueryWithError<
    GetMessagesResponse,
    Error,
    InfiniteData<GetMessagesResponse>,
    ReturnType<typeof chatKeys.messages>,
    MessagesPageParam
  >({
    queryKey: chatKeys.messages(chatId ?? 'unknown'),
    enabled: Boolean(chatId),
    initialPageParam: undefined,
    queryFn: ({ pageParam }) => {
      if (!chatId) {
        return Promise.resolve<GetMessagesResponse>({ messages: [] })
      }
      return chatsApi.messages(chatId, {
        cursor: pageParam,
        limit: DEFAULT_PAGE_SIZE,
      })
    },
    getNextPageParam: (lastPage, _allPages, _lastPageParam, allPageParams) =>
      nextMessagesPage(lastPage, allPageParams),
  })

// A thread's replies, the newest page first as the main timeline's are.
export const useThreadMessagesQuery = (chatId?: string, root?: string) =>
  useInfiniteQueryWithError<
    GetMessagesResponse,
    Error,
    InfiniteData<GetMessagesResponse>,
    ReturnType<typeof chatKeys.thread>,
    MessagesPageParam
  >({
    queryKey: chatKeys.thread(chatId ?? 'unknown', root ?? 'unknown'),
    enabled: Boolean(chatId && root),
    initialPageParam: undefined,
    queryFn: ({ pageParam }) =>
      chatsApi.messages(chatId!, {
        cursor: pageParam,
        limit: DEFAULT_PAGE_SIZE,
        thread: root,
      }),
    getNextPageParam: (lastPage, _allPages, _lastPageParam, allPageParams) =>
      nextMessagesPage(lastPage, allPageParams),
  })

// How often the other member's presence is asked again while a conversation
// is open.
const PRESENCE_INTERVAL = 60000

// Whether the other member of a one-to-one Mochi conversation is online, as
// they share it.
export const useChatPresenceQuery = (chatId?: string, enabled = true) =>
  useQueryWithError({
    queryKey: chatKeys.presence(chatId ?? 'unknown'),
    queryFn: () => chatsApi.presence(chatId!),
    enabled: Boolean(chatId) && enabled,
    refetchInterval: PRESENCE_INTERVAL,
    retry: false,
  })

interface SendMessageVariables extends SendMessageRequest {
  chatId: string
  /** Byte-progress callback threaded through to the attachment upload */
  onProgress?: (event: TransferProgress) => void
}

// How long the websocket gets to deliver the sender's own message before the
// send path refetches instead. The socket round trip is local to the user's
// own server, so this is generous rather than tuned.
const SOCKET_DELIVERY_GRACE = 1500

export const useSendMessageMutation = (
  options?: UseMutationOptions<
    SendMessageResponse,
    Error,
    SendMessageVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, onProgress, ...payload }) =>
      chatsApi.sendMessage(chatId, payload, onProgress),
    onSuccess: (data, variables, context, mutation) => {
      // The sender's own message normally arrives over the websocket (the
      // commit hook has no sender exclusion), and invalidating an infinite
      // query refetches every loaded page. Refetch only as a fallback when the
      // socket has not delivered within the grace period.
      window.setTimeout(() => {
        const cached = queryClient.getQueryData<
          InfiniteData<GetMessagesResponse>
        >(chatKeys.messages(variables.chatId))
        const sentId = data.id
        const delivered =
          !!sentId &&
          cached?.pages.some((page) =>
            page.messages.some((message) => message.id === sentId)
          )
        if (!delivered) {
          queryClient.invalidateQueries({
            queryKey: chatKeys.messages(variables.chatId),
          })
        }
      }, SOCKET_DELIVERY_GRACE)
      // Update the specific chat's timestamp so it sorts to top of list
      queryClient.setQueryData<GetChatsResponse>(
        chatKeys.all(),
        (old: GetChatsResponse | undefined) => {
          if (!old) return old
          return {
            ...old,
            chats: old.chats.map((chat) =>
              chat.id === variables.chatId
                ? { ...chat, updated: Math.floor(Date.now() / 1000) }
                : chat
            ),
          }
        }
      )
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface EditMessageVariables {
  chatId: string
  messageId: string
  body: string
}

export const useEditMessageMutation = (
  options?: UseMutationOptions<
    EditMessageResponse,
    Error,
    EditMessageVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onMutate, onError, onSuccess, ...restOptions } = options ?? {}

  return useMutation({
    ...restOptions,
    mutationFn: ({ chatId, messageId, body }) =>
      chatsApi.editMessage(chatId, messageId, body),
    // Every argument is forwarded verbatim. The suppressions these replace hid
    // an arity mismatch, not a version quirk: a caller's onError was handed the
    // context in the onMutate-result slot and nothing in the context slot.
    onMutate: async (variables, context) => {
      await queryClient.cancelQueries({
        queryKey: chatKeys.messages(variables.chatId),
      })
      return await onMutate?.(variables, context)
    },
    onError: async (err, variables, onMutateResult, context) => {
      await onError?.(err, variables, onMutateResult, context)
    },
    onSuccess: async (data, variables, onMutateResult, context) => {
      queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
        chatKeys.messages(variables.chatId),
        (current) => {
          if (!current?.pages) return current
          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((message) =>
                message.id === variables.messageId
                  ? applyMessageEditLWW(message, {
                      body: variables.body,
                      edited: data.edited,
                      formatted: true,
                    })
                  : message
              ),
            })),
          }
        }
      )
      patchThreadMessages(queryClient, variables.chatId, (message) =>
        message.id === variables.messageId
          ? applyMessageEditLWW(message, {
              body: variables.body,
              edited: data.edited,
              formatted: true,
            })
          : message
      )
      await onSuccess?.(data, variables, onMutateResult, context)
    },
  })
}

export const useNewChatFriendsQuery = (
  options?: Omit<
    UseQueryOptions<
      GetNewChatResponse,
      Error,
      GetNewChatResponse,
      ReturnType<typeof chatKeys.newChat>
    >,
    'queryKey' | 'queryFn'
  >
) =>
  useQueryWithError({
    queryKey: chatKeys.newChat(),
    queryFn: () => chatsApi.getFriendsForNewChat(),
    ...options,
  })

export const useChatPreferencesQuery = () =>
  useQueryWithError({
    queryKey: chatKeys.preferences(),
    queryFn: () => chatsApi.getPreferences(),
  })

export const useSetChatPreferencesMutation = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (changes: Partial<ChatPreferences>) =>
      chatsApi.setPreferences(changes),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: chatKeys.preferences() })
    },
  })
}

export const useCreateChatMutation = (
  options?: UseMutationOptions<
    CreateChatResponse,
    Error,
    CreateChatRequest,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: (payload: CreateChatRequest) => chatsApi.create(payload),
    onSuccess: (data, variables, context, mutation) => {
      // exact: chatKeys.all() is ['chats'], which prefix-matches every
      // ['chats', id, 'messages'] key - so a plain invalidate refetches every
      // loaded page of every open conversation to add one row to the list.
      queryClient.invalidateQueries({ queryKey: chatKeys.all(), exact: true })
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

export const useChatMembersQuery = (
  chatId?: string,
  options?: Omit<
    UseQueryOptions<
      GetMembersResponse,
      Error,
      GetMembersResponse,
      readonly ['chats', string, 'members']
    >,
    'queryKey' | 'queryFn'
  >
) =>
  useQueryWithError({
    queryKey: ['chats', chatId ?? 'unknown', 'members'] as const,
    enabled: Boolean(chatId) && (options?.enabled ?? true),
    queryFn: () => {
      if (!chatId) {
        throw new Error('Chat ID is required')
      }
      return chatsApi.getMembers(chatId)
    },
    ...options,
  })

interface RenameChatVariables extends RenameRequest {
  chatId: string
}

export const useRenameChatMutation = (
  options?: UseMutationOptions<
    RenameResponse,
    Error,
    RenameChatVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, ...payload }: RenameChatVariables) =>
      chatsApi.rename(chatId, payload),
    onSuccess: (data, variables, context, mutation) => {
      // The list and the one chat's detail; a rename changes neither the
      // messages nor any other chat. See the note in the create mutation.
      queryClient.invalidateQueries({ queryKey: chatKeys.all(), exact: true })
      queryClient.invalidateQueries({
        queryKey: chatKeys.detail(variables.chatId),
        exact: true,
      })
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface LeaveChatVariables extends LeaveRequest {
  chatId: string
}

export const useLeaveChatMutation = (
  options?: UseMutationOptions<
    LeaveResponse,
    Error,
    LeaveChatVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, ...payload }: LeaveChatVariables) =>
      chatsApi.leave(chatId, payload),
    onSuccess: (data, variables, context, mutation) => {
      invalidateChatsExceptChat(queryClient, variables.chatId)
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface DeleteChatVariables {
  chatId: string
}

export const useDeleteChatMutation = (
  options?: UseMutationOptions<
    DeleteResponse,
    Error,
    DeleteChatVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId }: DeleteChatVariables) => chatsApi.delete(chatId),
    onSuccess: (data, variables, context, mutation) => {
      invalidateChatsExceptChat(queryClient, variables.chatId)
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

// An invitation to a room on a linked account, accepted: the conversation
// becomes the user's, so everything about it is read again.
export const useAcceptInvitationMutation = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (chatId: string) => chatsApi.accept(chatId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: chatKeys.all() })
    },
  })
}

// An invitation declined: the conversation is gone.
export const useDeclineInvitationMutation = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (chatId: string) => chatsApi.decline(chatId),
    onSuccess: (_data, chatId) => {
      invalidateChatsExceptChat(queryClient, chatId)
    },
  })
}

interface AddMemberVariables extends MemberAddRequest {
  chatId: string
}

export const useAddMemberMutation = (
  options?: UseMutationOptions<
    MemberAddResponse,
    Error,
    AddMemberVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, ...payload }: AddMemberVariables) =>
      chatsApi.addMember(chatId, payload),
    onSuccess: (data, variables, context, mutation) => {
      queryClient.invalidateQueries({
        queryKey: ['chats', variables.chatId, 'members'],
      })
      queryClient.invalidateQueries({
        queryKey: chatKeys.detail(variables.chatId),
      })
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface RemoveMemberVariables extends MemberRemoveRequest {
  chatId: string
}

export const useRemoveMemberMutation = (
  options?: UseMutationOptions<
    MemberRemoveResponse,
    Error,
    RemoveMemberVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, ...payload }: RemoveMemberVariables) =>
      chatsApi.removeMember(chatId, payload),
    onSuccess: (data, variables, context, mutation) => {
      queryClient.invalidateQueries({
        queryKey: ['chats', variables.chatId, 'members'],
      })
      queryClient.invalidateQueries({
        queryKey: chatKeys.detail(variables.chatId),
      })
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface MarkChatReadVariables extends MarkReadRequest {
  chatId: string
  /** Clear the badge before the server answers. Only for a reader's own
   * click, which reports a refusal; the read sent as a chat opens has no
   * message to show, so it keeps waiting. Never sent to the server. */
  instant?: boolean
}

const clearUnread = (old: GetChatsResponse, chatId: string) => ({
  ...old,
  chats: old.chats.map((chat) =>
    chat.id === chatId ? { ...chat, unread: 0 } : chat
  ),
})

type ListedChat = GetChatsResponse['chats'][number]

// The badge goes back on its own chat only, so a forward, another chat's read
// or a second menu read that wrote the list meanwhile stays as it is.
const chatInList: FieldsPlace<ListedChat> = {
  filters: { queryKey: chatKeys.all(), exact: true },
  edit: (old: GetChatsResponse, id, change) => {
    let changed = false
    const chats = old.chats.map((chat) => {
      if (chat.id !== id) return chat
      const next = change(chat)
      changed ||= next !== chat
      return next
    })
    return changed ? { ...old, chats } : old
  },
}

export const useMarkChatReadMutation = () => {
  const queryClient = useQueryClient()
  const patch = optimisticFields(queryClient, {
    places: [chatInList],
    id: ({ chatId }: MarkChatReadVariables) => chatId,
    fields: ['unread'],
    apply: (chat: ListedChat) =>
      chat.unread === 0 ? chat : { ...chat, unread: 0 },
  })
  return useMutation({
    mutationFn: ({
      chatId,
      instant: _instant,
      ...payload
    }: MarkChatReadVariables) => chatsApi.markRead(chatId, payload),
    // Only a menu read touches the list on the click. The read sent as a
    // chat opens stops no fetch and waits for the server.
    onMutate: (variables) =>
      variables.instant ? patch.onMutate(variables) : undefined,
    onError: (_error, _variables, call) => patch.rollback(call),
    onSuccess: (_data, variables) => {
      // A menu read refused after this one was taken must not bring the
      // badge back: the server holds the chat as read either way.
      patch.accepted(variables)
      queryClient.setQueryData<GetChatsResponse>(chatKeys.all(), (old) =>
        old ? clearUnread(old, variables.chatId) : old
      )
    },
  })
}

// Replace the given messages in the cache with tombstones (delete-for-everyone).
const tombstoneMessagesInCache = (
  queryClient: QueryClient,
  chatId: string,
  deletedIds: string[]
) => {
  if (deletedIds.length === 0) return
  const ids = new Set(deletedIds)
  const tombstone = (message: ChatMessage): ChatMessage =>
    ids.has(message.id)
      ? {
          ...message,
          deleted: true,
          body: '',
          attachments: [],
          reactions: {},
          reaction: null,
        }
      : message
  queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
    chatKeys.messages(chatId),
    (current) => {
      if (!current?.pages) return current
      return {
        ...current,
        pages: current.pages.map((page) => ({
          ...page,
          messages: page.messages.map(tombstone),
        })),
      }
    }
  )
  patchThreadMessages(queryClient, chatId, tombstone)
}

interface DeleteMessagesVariables {
  chatId: string
  messageIds: string[]
}

export const useDeleteMessagesMutation = (
  options?: UseMutationOptions<
    DeleteMessagesResponse,
    Error,
    DeleteMessagesVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, messageIds }: DeleteMessagesVariables) =>
      chatsApi.deleteMessages(chatId, messageIds),
    onSuccess: (data, variables, context, mutation) => {
      tombstoneMessagesInCache(queryClient, variables.chatId, data.deleted)
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

interface ForwardMessagesVariables {
  chatId: string
  messageIds: string[]
  toChat: string
}

interface ForwardToFriendVariables {
  chatId: string
  messageIds: string[]
  member: string
}

// Bump the destination chat so it sorts to the top of the list; the destination
// message list itself fills in via its own websocket events.
const forwardedBump = (queryClient: QueryClient, toChat: string) =>
  queryClient.setQueryData<GetChatsResponse>(chatKeys.all(), (old) => {
    if (!old) return old
    return {
      ...old,
      chats: old.chats.map((chat) =>
        chat.id === toChat
          ? { ...chat, updated: Math.floor(Date.now() / 1000) }
          : chat
      ),
    }
  })

export const useForwardMessagesMutation = (
  options?: UseMutationOptions<
    ForwardMessagesResponse,
    Error,
    ForwardMessagesVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, messageIds, toChat }: ForwardMessagesVariables) =>
      chatsApi.forwardMessages(chatId, messageIds, toChat),
    onSuccess: (data, variables, context, mutation) => {
      forwardedBump(queryClient, data.destination)
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}

// Forwarding to a friend with no chat yet. One call, not create-then-forward:
// the server validates the source messages before it creates anything, so a
// refused forward cannot strand an empty chat.
export const useForwardToFriendMutation = (
  options?: UseMutationOptions<
    ForwardMessagesResponse,
    Error,
    ForwardToFriendVariables,
    unknown
  >
) => {
  const queryClient = useQueryClient()
  const { onSuccess, ...restOptions } = options ?? {}
  return useMutation({
    mutationFn: ({ chatId, messageIds, member }: ForwardToFriendVariables) =>
      chatsApi.forwardMessagesToFriend(chatId, messageIds, member),
    onSuccess: (data, variables, context, mutation) => {
      // A chat may have just been created, so the list needs a real refetch
      // rather than only the sort bump.
      forwardedBump(queryClient, data.destination)
      queryClient.invalidateQueries({ queryKey: chatKeys.all(), exact: true })
      onSuccess?.(data, variables, context, mutation)
    },
    ...restOptions,
  })
}
