// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/api/types/chats'
import { dayKey, isMessage, timeline } from './gaps'

const message = (id: string, created: number) =>
  ({ id, chat: 'c1', body: id, member: 'bob', name: 'Bob', created, attachments: [] }) as ChatMessage
const gap = (member: string, created: number) => ({ member, name: member, created })

// Noon on two days in a row, in the zone the test runs in.
const first = new Date(2026, 10, 3, 12).getTime() / 1000
const second = new Date(2026, 10, 4, 12).getTime() / 1000

const shape = (days: ReturnType<typeof timeline>) =>
  Object.entries(days).map(([key, items]) => [
    key,
    items.map((item) => (isMessage(item) ? item.id : `gap:${item.member}`)),
  ])

describe('timeline', () => {
  it('places a gap after the messages that had come when it was found', () => {
    const days = timeline(
      [message('a', first), message('b', first + 10), message('c', first + 20)],
      [gap('bob', first + 10)]
    )
    expect(shape(days)).toEqual([[dayKey(first), ['a', 'b', 'gap:bob', 'c']]])
  })

  it('shows a gap found twice once, and in order of finding', () => {
    const days = timeline(
      [message('a', first)],
      [gap('carol', first + 30), gap('bob', first + 20), gap('carol', first + 30)]
    )
    expect(shape(days)).toEqual([[dayKey(first), ['a', 'gap:bob', 'gap:carol']]])
  })

  it('puts a gap under the day it was found, with or without messages that day', () => {
    const days = timeline([message('a', first)], [gap('bob', second)])
    expect(shape(days)).toEqual([
      [dayKey(first), ['a']],
      [dayKey(second), ['gap:bob']],
    ])
  })

  it('is the messages by day when there are no gaps', () => {
    const days = timeline([message('a', first), message('b', second)], [])
    expect(shape(days)).toEqual([
      [dayKey(first), ['a']],
      [dayKey(second), ['b']],
    ])
  })
})
