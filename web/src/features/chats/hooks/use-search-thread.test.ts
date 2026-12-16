// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useSearchThread } from './use-search-thread'

type Message = { id: string; body: string }

interface Props {
  match: string | null
  thread: string | null
  loaded: Message[]
  roots: Map<string, Message>
}

function mount(initial: Props) {
  const open = vi.fn()
  const view = renderHook((props: Props) => useSearchThread({ ...props, open }), {
    initialProps: initial,
  })
  return { open, view }
}

const root = { id: 'm1', body: 'Start a thread' }
const none = new Map<string, Message>()

// A thread the reader closed on a search match stays closed as messages,
// reactions and receipts change the list, until a match is chosen again
// (#265).
describe('useSearchThread', () => {
  it('opens the thread once, and not again as the list changes', () => {
    const { open, view } = mount({ match: 'r1', thread: 'm1', loaded: [root], roots: none })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(root)
    // The reader closes the panel; a message arrives, then a reaction.
    view.rerender({ match: 'r1', thread: 'm1', loaded: [root, { id: 'm2', body: 'New' }], roots: none })
    view.rerender({ match: 'r1', thread: 'm1', loaded: [{ ...root }, { id: 'm2', body: 'New' }], roots: none })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens it again when another match is chosen, and when the first is chosen back', () => {
    const { open, view } = mount({ match: 'r1', thread: 'm1', loaded: [root], roots: none })
    view.rerender({ match: 'r2', thread: 'm1', loaded: [root], roots: none })
    expect(open).toHaveBeenCalledTimes(2)
    view.rerender({ match: 'r1', thread: 'm1', loaded: [root], roots: none })
    expect(open).toHaveBeenCalledTimes(3)
  })

  it('looks through the list for a root not yet found, then stops', () => {
    const { open, view } = mount({ match: 'r1', thread: 'm1', loaded: [], roots: none })
    expect(open).not.toHaveBeenCalled()
    view.rerender({ match: 'r1', thread: 'm1', loaded: [root], roots: none })
    expect(open).toHaveBeenCalledTimes(1)
    view.rerender({ match: 'r1', thread: 'm1', loaded: [root, { id: 'm3', body: 'More' }], roots: none })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("opens a root the search brought, and nothing for a timeline match", () => {
    const { open, view } = mount({ match: 'r1', thread: 'm1', loaded: [], roots: new Map([['m1', root]]) })
    expect(open).toHaveBeenCalledWith(root)
    view.rerender({ match: 'm9', thread: null, loaded: [root], roots: none })
    expect(open).toHaveBeenCalledTimes(1)
  })
})
