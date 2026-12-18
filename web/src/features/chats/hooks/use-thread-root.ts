// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useEffect, useMemo } from 'react'
import type { ChatMessage } from '@/api/chats'
import { useInfiniteMessagesQuery } from '@/hooks/useChats'

// The largest page the messages endpoint serves. A standalone thread can
// be deep in the timeline, so look through it with fewer round trips.
const ROOT_SEARCH_PAGE_SIZE = 100

/**
 * A thread's root message, found in the conversation's own timeline: the
 * server returns a thread's replies but never its root, and has no way to
 * ask for one message. Undefined while looking, null when the history is
 * exhausted or the request fails.
 */
export function useThreadRoot(
  chatId: string,
  messageId: string
): ChatMessage | null | undefined {
  const validId = /^[0-9a-z]{32}$/.test(messageId)
  const query = useInfiniteMessagesQuery(chatId, {
    enabled: validId,
    pageSize: ROOT_SEARCH_PAGE_SIZE,
  })
  const pages = query.data?.pages
  const found = useMemo(() => {
    for (const page of pages ?? []) {
      const message = page.messages.find((item) => item.id === messageId)
      if (message) return message
    }
  }, [pages, messageId])
  const searched = pages?.length ?? 0
  const { hasNextPage, isSuccess, isFetching, fetchNextPage } = query

  // Keyed on the number of pages too: a page that arrives quickly can come
  // and go without a render showing it being fetched, and then nothing else
  // here changes to ask for the next one.
  useEffect(() => {
    if (!validId || found || !isSuccess || isFetching || !hasNextPage) return
    void fetchNextPage()
  }, [
    validId,
    found,
    isSuccess,
    isFetching,
    hasNextPage,
    searched,
    fetchNextPage,
  ])

  if (!validId) return null
  if (found) return found
  if (query.isError) return null
  if (query.isPending || hasNextPage) return undefined
  return null
}
