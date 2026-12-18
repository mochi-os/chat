// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Verification } from '@/api/encryption'
import type {
  ChatWebsocketListener,
  ChatWebsocketStatusListener,
  WebsocketConnectionStatus,
} from '@/lib/websocket-manager'
import { VerificationWatcher } from './verification-watcher'

const state = vi.hoisted(() => ({
  verifications: vi.fn(),
  act: vi.fn(),
  recover: vi.fn(),
  manager: null as unknown,
}))

vi.mock('@/hooks/useWebsocketManager', () => ({
  useWebsocketManager: () => state.manager,
}))

// The user's own socket as a page holds it: what it was subscribed with, and
// its status, which a test sets.
function socket(status: WebsocketConnectionStatus) {
  const held: {
    key?: string
    message?: ChatWebsocketListener
    changed?: ChatWebsocketStatusListener
  } = {}
  state.manager = {
    subscribe: (
      chat: string,
      options: {
        chatKey?: string
        onMessage?: ChatWebsocketListener
        onStatusChange?: ChatWebsocketStatusListener
      }
    ) => {
      held.key = options.chatKey
      held.message = options.onMessage
      held.changed = options.onStatusChange
      options.onStatusChange?.({ chat, status, retries: 0 })
      return () => undefined
    },
  }
  return held
}

vi.mock('@/api/encryption', async (original) => ({
  ...(await original<typeof import('@/api/encryption')>()),
  encryptionApi: {
    verifications: () => state.verifications(),
    act: (...args: unknown[]) => state.act(...args),
    recover: (...args: unknown[]) => state.recover(...args),
  },
}))

function verification(phase: Verification['phase']): Verification {
  return {
    account: 'm1',
    flow: 'f1',
    person: '@carol:m.example',
    name: 'Carol',
    device: 'D',
    room: '!r',
    phase,
    started: true,
    emoji: phase === 'compare' ? ['🐶', '🔑'] : undefined,
    updated: 1,
  }
}

function show(chatFor?: (account: string) => string | undefined) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <I18nProvider i18n={i18n}>
        <VerificationWatcher enabled chatFor={chatFor} />
      </I18nProvider>
    </QueryClientProvider>
  )
}

// Once this side has confirmed the emoji it waits on the other, and no longer
// offers "They don't match", which would cancel what it has just confirmed.
describe('VerificationWatcher', () => {
  beforeEach(() => {
    i18n.load('en', {})
    i18n.activate('en')
    state.verifications.mockReset()
    state.manager = null
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('offers both answers while the emoji are compared', async () => {
    state.verifications.mockResolvedValue([verification('compare')])
    show()
    expect(
      await screen.findByRole('button', { name: 'They match' })
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: "They don't match" })
    ).toBeTruthy()
  })

  it('waits on the other side once confirmed, offering neither answer', async () => {
    state.verifications.mockResolvedValue([verification('confirmed')])
    show()
    expect(
      await screen.findByText('Waiting for the other device...')
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'They match' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: "They don't match" })
    ).toBeNull()
    expect(screen.queryByText('🐶')).toBeNull()
  })
})

// Accepting on a device that lacks the account's recovery key asks for the
// key in place, then accepts again, rather than leaving a toast with nowhere
// to go.
describe('VerificationWatcher recovery', () => {
  beforeEach(() => {
    i18n.load('en', {})
    i18n.activate('en')
    state.verifications.mockReset()
    state.act.mockReset()
    state.recover.mockReset()
    state.manager = null
  })

  const requested = () => ({ ...verification('requested'), started: false })

  it('asks for the recovery key and accepts again once it is in', async () => {
    state.verifications.mockResolvedValue([requested()])
    state.act
      .mockRejectedValueOnce(
        Object.assign(new Error('recovery'), { response: { status: 409 } })
      )
      .mockResolvedValueOnce({})
    state.recover.mockResolvedValue({ restored: 0 })
    show((account) => (account === 'm1' ? 'c1' : undefined))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    const input = await screen.findByLabelText('Recovery key')
    fireEvent.change(input, { target: { value: 'EsTs key' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(state.act).toHaveBeenCalledTimes(2))
    expect(state.recover).toHaveBeenCalledWith('c1', 'EsTs key')
    expect(state.act).toHaveBeenLastCalledWith('m1', 'f1', 'accept')
  })

  it('drops a refused step when its verification ends before the key is in', async () => {
    // THE POINT: the key box stayed armed for the next verification, and
    // entering the key there accepted a request nobody had answered.
    const held = socket('ready')
    state.verifications.mockResolvedValue([requested()])
    state.act
      .mockRejectedValueOnce(
        Object.assign(new Error('recovery'), { response: { status: 409 } })
      )
      .mockResolvedValue({})
    show(() => 'c1')
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await screen.findByLabelText('Recovery key')

    state.verifications.mockResolvedValue([
      { ...requested(), phase: 'cancelled' },
    ])
    act(() => {
      held.message?.({
        chat: 'chat',
        payload: { event: 'verification', account: 'm1', flow: 'f1' },
      })
    })
    await waitFor(() =>
      expect(screen.queryByLabelText('Recovery key')).toBeNull()
    )

    state.verifications.mockResolvedValue([{ ...requested(), flow: 'f2' }])
    act(() => {
      held.message?.({
        chat: 'chat',
        payload: { event: 'verification', account: 'm1', flow: 'f2' },
      })
    })
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeTruthy()
    expect(screen.queryByLabelText('Recovery key')).toBeNull()
    expect(state.act).toHaveBeenCalledTimes(1)
  })

  it('asks for nothing where the user has no conversation on the account', async () => {
    state.verifications.mockResolvedValue([requested()])
    state.act.mockRejectedValueOnce(
      Object.assign(new Error('recovery'), { response: { status: 409 } })
    )
    show(() => undefined)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(state.act).toHaveBeenCalledTimes(1))
    expect(screen.queryByLabelText('Recovery key')).toBeNull()
  })
})

// The verifications are read once and again on each frame the user's own
// socket carries, never on a timer while it is open; only while it is down
// are they asked for on one.
describe('VerificationWatcher pushed', () => {
  beforeEach(() => {
    i18n.load('en', {})
    i18n.activate('en')
    state.verifications.mockReset()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    state.manager = null
  })

  it('reads them again on a frame, and not on a timer while the socket is open', async () => {
    const held = socket('ready')
    state.verifications.mockResolvedValue([verification('compare')])
    show()
    expect(
      await screen.findByRole('button', { name: 'They match' })
    ).toBeTruthy()
    expect(held.key).toBe('chat')
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(state.verifications).toHaveBeenCalledTimes(1)

    state.verifications.mockResolvedValue([verification('confirmed')])
    act(() => {
      held.message?.({
        chat: 'chat',
        payload: { event: 'verification', account: 'm1', flow: 'f1' },
      })
    })
    expect(
      await screen.findByText('Waiting for the other device...')
    ).toBeTruthy()
    expect(state.verifications).toHaveBeenCalledTimes(2)
  })

  // A verification that began between the first read and the socket's first
  // opening is read then (#269).
  it('reads them once as the socket first opens after they were read', async () => {
    const held = socket('connecting')
    state.verifications.mockResolvedValue([verification('compare')])
    show()
    await screen.findByRole('button', { name: 'They match' })
    expect(state.verifications).toHaveBeenCalledTimes(1)
    act(() => {
      held.changed?.({ chat: 'chat', status: 'ready', retries: 0 })
    })
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(state.verifications).toHaveBeenCalledTimes(2)
  })

  it('asks on a timer while the socket is down, and once as it opens again', async () => {
    const held = socket('error')
    state.verifications.mockResolvedValue([verification('compare')])
    show()
    await screen.findByRole('button', { name: 'They match' })
    await act(() => vi.advanceTimersByTimeAsync(6_000))
    expect(state.verifications.mock.calls.length).toBeGreaterThan(1)

    act(() => {
      held.changed?.({ chat: 'chat', status: 'ready', retries: 0 })
    })
    const opened = state.verifications.mock.calls.length
    act(() => {
      held.changed?.({ chat: 'chat', status: 'error', retries: 1 })
      held.changed?.({ chat: 'chat', status: 'ready', retries: 0 })
    })
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(state.verifications.mock.calls.length).toBe(opened + 1)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(state.verifications.mock.calls.length).toBe(opened + 1)
  })
})
