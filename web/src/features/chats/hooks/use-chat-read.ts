// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useEffect, useRef } from 'react'
import { usePageVisible } from '@mochi/web'

// How long a chat must sit in front of the reader, pinned to the newest
// message, before the arriving message counts as read. Long enough that a
// burst of messages produces one call rather than one each.
export const READ_SETTLE = 1000

interface ChatReadOptions {
  // The chat on the page, once loaded, and whether it may be written to.
  chatId: string | undefined
  active: boolean
  // Whether the list is pinned to the newest message: further up the history
  // an arrival is not in front of the reader.
  atBottom: boolean
  // The stamp of the newest message the page holds, sent as the read, and
  // its id, which a read is made on: a message arriving in the same second as
  // the one read before it has the same stamp, and is read all the same.
  newest: number | undefined
  newestId: string | undefined
  clear: (chatId: string) => void
  mark: (read: { chatId: string; read?: number }) => void
}

/**
 * Mark the open chat read: when it is opened, and as messages arrive while
 * the list is pinned to the newest one. Only while the page can be seen: a
 * chat open in a background tab, a minimised window or behind another
 * application reads nothing - its unread count rises, and where the user
 * shares read receipts no sender is told a message was displayed. A read held
 * back while hidden is made when the page is shown again.
 */
export function useChatRead({
  chatId,
  active,
  atBottom,
  newest,
  newestId,
  clear,
  mark,
}: ChatReadOptions) {
  const visible = usePageVisible()
  const marked = useRef<string | null>(null)

  // Keyed on id and status only: a new message bumping `updated` must not
  // re-mark the chat read.
  useEffect(() => {
    if (!chatId) {
      marked.current = null
      return
    }
    if (!active || !visible) return
    if (marked.current === chatId) return
    marked.current = chatId
    clear(chatId)
    mark({ chatId })
  }, [chatId, active, visible, clear, mark])

  // The server keeps the later watermark, so a late call cannot move it
  // backwards; the same stamp sent again takes a message that arrived after
  // the last read under it.
  useEffect(() => {
    if (!chatId || !atBottom || !newest || !active || !visible) return
    if (marked.current !== chatId) return
    const timer = window.setTimeout(() => {
      clear(chatId)
      mark({ chatId, read: newest })
    }, READ_SETTLE)
    return () => window.clearTimeout(timer)
  }, [chatId, active, visible, atBottom, newest, newestId, clear, mark])
}
