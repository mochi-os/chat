// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import {
  useMutation,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query'
import { chatsApi, type GetMessagesResponse } from '@/api/chats'
import { chatKeys } from '@/hooks/useChats'
import type { ReactionId } from '@/features/chats/constants/reactions'
import {
  patchMessageReaction,
  restoreMessageReaction,
} from '@/features/chats/utils/reactions'

interface ReactToMessageVariables {
  chatId: string
  messageId: string
  reaction: ReactionId | ''
}

// A reaction under way, marked overlapped where another on the same message
// was under way beside it at any moment.
interface Pending {
  overlapped: boolean
}

// The reactions under way on each message, by chat and message.
const pending = new Map<string, Set<Pending>>()

const pendingKey = (chatId: string, messageId: string) =>
  `${chatId}\u0000${messageId}`

export const useReactToMessageMutation = () => {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ chatId, messageId, reaction }: ReactToMessageVariables) =>
      chatsApi.reactToMessage(chatId, messageId, reaction),
    onMutate: async ({ chatId, messageId, reaction }) => {
      await queryClient.cancelQueries({ queryKey: chatKeys.messages(chatId) })
      // Counted from here, before its request is sent, so a reaction whose
      // request is under way is always seen by the next one.
      const key = pendingKey(chatId, messageId)
      const token: Pending = { overlapped: false }
      const others = pending.get(key) ?? new Set<Pending>()
      for (const other of others) {
        other.overlapped = true
        token.overlapped = true
      }
      others.add(token)
      pending.set(key, others)

      // The user's own reaction before this one, which a failure puts back.
      const held = queryClient
        .getQueryData<InfiniteData<GetMessagesResponse>>(
          chatKeys.messages(chatId)
        )
        ?.pages.flatMap((page) => page.messages)
        .find((message) => message.id === messageId)

      queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
        chatKeys.messages(chatId),
        (current) => {
          if (!current?.pages) return current
          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((message) =>
                message.id === messageId
                  ? patchMessageReaction(message, reaction)
                  : message
              ),
            })),
          }
        }
      )

      return { held: held ? (held.reaction ?? null) : undefined, token }
    },
    // Undoes the reaction alone, on the message as it now is, so an edit, a
    // deletion, a new message or another member's reaction that arrived
    // meanwhile stays. Where another reaction on the message overlapped it,
    // the reaction it would put back may be one the server never took, so
    // the last of them to finish decides: one that succeeds writes what the
    // server answered, and one that fails has the messages read again. The
    // caller reports the failure, since the message text belongs where
    // useLingui is available.
    onError: (_error, { chatId, messageId }, context) => {
      if (!context) return
      if (context.token.overlapped) {
        const others = pending.get(pendingKey(chatId, messageId))
        if (!others || others.size <= 1) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.messages(chatId),
          })
        }
        return
      }
      if (context.held === undefined) return
      const held = context.held
      queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
        chatKeys.messages(chatId),
        (current) => {
          if (!current?.pages) return current
          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((message) =>
                message.id === messageId
                  ? restoreMessageReaction(message, held)
                  : message
              ),
            })),
          }
        }
      )
    },
    onSuccess: (data, { chatId, messageId }) => {
      queryClient.setQueryData<InfiniteData<GetMessagesResponse>>(
        chatKeys.messages(chatId),
        (current) => {
          if (!current?.pages) return current
          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((message) =>
                message.id === messageId
                  ? {
                      ...message,
                      reactions: data.reactions,
                      reaction: data.reaction,
                    }
                  : message
              ),
            })),
          }
        }
      )
    },
    onSettled: (_data, _error, { chatId, messageId }, context) => {
      if (!context) return
      const key = pendingKey(chatId, messageId)
      const others = pending.get(key)
      others?.delete(context.token)
      if (others?.size === 0) pending.delete(key)
    },
  })
}
