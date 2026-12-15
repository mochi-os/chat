// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { describe, it, expect } from 'vitest'
import type { ChatMessage, GetMessagesResponse } from '@/api/chats'
import { nextMessagesPage, threadRootOf } from './useChats'

describe('nextMessagesPage', () => {
  it('follows the cursor the server hands back while more remains', () => {
    expect(
      nextMessagesPage({ messages: [], more: true, cursor: '1700000000:m1' }, [
        undefined,
      ])
    ).toBe('1700000000:m1')
  })

  it('stops on the last page, and on a page that names no cursor', () => {
    expect(
      nextMessagesPage({ messages: [], more: false, cursor: null }, [undefined])
    ).toBeUndefined()
    expect(
      nextMessagesPage({ messages: [], more: true, cursor: null }, [undefined])
    ).toBeUndefined()
  })

  it('never requests the same cursor twice, which would page forever', () => {
    expect(
      nextMessagesPage({ messages: [], more: true, cursor: '1700000000:m1' }, [
        undefined,
        '1700000000:m1',
      ])
    ).toBeUndefined()
  })
})

describe('threadRootOf', () => {
  const root = { id: 'm1', body: 'root' } as unknown as ChatMessage
  const held = (page: Partial<GetMessagesResponse>) => ({
    pages: [{ messages: [], ...page }],
    pageParams: [undefined],
  })

  it('is undefined while the first page loads', () => {
    expect(threadRootOf({ isError: false })).toBeUndefined()
  })

  it('is the root the first page carries, or null where it has none', () => {
    expect(threadRootOf({ data: held({ root }), isError: false })).toBe(root)
    expect(threadRootOf({ data: held({ root: null }), isError: false })).toBe(
      null
    )
  })

  it('is null where the first page could not be had', () => {
    expect(threadRootOf({ isError: true })).toBe(null)
  })

  it('keeps the root held when a later request fails', () => {
    expect(threadRootOf({ data: held({ root }), isError: true })).toBe(root)
  })
})
