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

export const useReactToMessageMutation = () => {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ chatId, messageId, reaction }: ReactToMessageVariables) =>
      chatsApi.reactToMessage(chatId, messageId, reaction),
    onMutate: async ({ chatId, messageId, reaction }) => {
      await queryClient.cancelQueries({ queryKey: chatKeys.messages(chatId) })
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

      return { held: held ? (held.reaction ?? null) : undefined }
    },
    // Undoes the reaction alone, on the message as it now is, so an edit, a
    // deletion, a new message or another member's reaction that arrived
    // meanwhile stays. The caller reports the failure, since the message text
    // belongs where useLingui is available.
    onError: (_error, { chatId, messageId }, context) => {
      if (context?.held === undefined) return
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
  })
}
