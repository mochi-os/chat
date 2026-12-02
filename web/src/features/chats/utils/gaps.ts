// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

import type { ChatMessage } from '@/api/chats'
import type { ChatGap } from '@/api/types/chats'

// What a day of the conversation shows: messages, and the places where
// messages a member sent could not be received.
export type TimelineItem = ChatMessage | ChatGap

// A message, not a gap: a message has an id, a gap does not.
export const isMessage = (item: TimelineItem): item is ChatMessage =>
  'id' in item

// The calendar day a time falls on where the reader is, as YYYY-MM-DD.
export function dayKey(created: number): string {
  const d = new Date(created * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// The conversation by day, oldest first. Messages are given oldest first; each
// gap follows the messages that had come when it was found, and one found
// twice (a page and the live frame) is shown once.
export function timeline(
  messages: ChatMessage[],
  gaps: ChatGap[]
): Record<string, TimelineItem[]> {
  const seen = new Set<string>()
  const ordered = gaps
    .filter((gap) => {
      const key = `${gap.member}\u0000${gap.created}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => a.created - b.created)

  const days: Record<string, TimelineItem[]> = {}
  const add = (item: TimelineItem) => {
    const key = dayKey(item.created)
    ;(days[key] ??= []).push(item)
  }
  let next = 0
  for (const message of messages) {
    while (next < ordered.length && ordered[next].created < message.created) {
      add(ordered[next++])
    }
    add(message)
  }
  ordered.slice(next).forEach(add)
  return days
}
