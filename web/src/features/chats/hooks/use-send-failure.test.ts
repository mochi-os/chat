// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useSendFailure } from './use-send-failure'

// A failed send said under the composer, and its Send unencrypted offer,
// stay with the chat it was sent to: another chat opened shows neither, and
// coming back finds it gone (#266).
describe('useSendFailure', () => {
  const refusal = { response: { status: 409 } }

  it('shows a failure only while its chat is open, and forgets it on leaving', () => {
    const view = renderHook(({ chatId }) => useSendFailure(chatId), {
      initialProps: { chatId: 'c1' as string | undefined },
    })
    act(() => view.result.current.fail({ chatId: 'c1', error: refusal, attachments: 0 }))
    expect(view.result.current.shown?.error).toBe(refusal)
    view.rerender({ chatId: 'c2' })
    expect(view.result.current.shown).toBeNull()
    view.rerender({ chatId: 'c1' })
    expect(view.result.current.shown).toBeNull()
  })

  it('never shows a failure recorded for another chat', () => {
    const view = renderHook(() => useSendFailure('c2'))
    act(() => view.result.current.fail({ chatId: 'c1', error: refusal, attachments: 0 }))
    expect(view.result.current.shown).toBeNull()
  })

  it('is cleared by the next send', () => {
    const view = renderHook(() => useSendFailure('c1'))
    act(() => view.result.current.fail({ chatId: 'c1', error: refusal, attachments: 1 }))
    act(() => view.result.current.clear())
    expect(view.result.current.shown).toBeNull()
  })

  // The draft the failed send went back into, rewritten, is no longer the
  // send that failed: its error and Send unencrypted offer go as the user
  // types, while the send's own return of its text keeps them.
  it('is cleared once the user rewrites the draft', () => {
    const view = renderHook(() => useSendFailure('c1'))
    const draft: string[] = []
    const set = (text: string) => {
      draft.push(text)
    }
    act(() =>
      view.result.current.fail({ chatId: 'c1', error: refusal, attachments: 0 })
    )
    // CONTROL: the failed send's text set back into the composer directly.
    act(() => set('the refused words'))
    expect(view.result.current.shown?.error).toBe(refusal)
    act(() => view.result.current.typed(set)('the refused words, rewritten'))
    expect(draft).toEqual(['the refused words', 'the refused words, rewritten'])
    expect(view.result.current.shown).toBeNull()
  })
})
