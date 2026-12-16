// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import type { ReactNode } from 'react'
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatsApi } from '@/api/chats'
import {
  READ_SETTLE,
  useChatRead,
} from '@/features/chats/hooks/use-chat-read'
import { useMarkChatReadMutation } from './useChats'

vi.mock('@/api/chats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/chats')>()
  return { ...actual, chatsApi: { ...actual.chatsApi, markRead: vi.fn() } }
})

// The Mark as read menu item clears the badge on the click and puts it back
// if the server refuses. The read sent as a chat opens shows no error, so it
// still waits for the server.
describe('useMarkChatReadMutation', () => {
  let answer: { resolve: () => void; reject: (error: unknown) => void }
  beforeEach(() => {
    vi.mocked(chatsApi.markRead).mockReset()
    vi.mocked(chatsApi.markRead).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answer = { resolve: () => resolve({} as never), reject }
        })
    )
  })

  function mount() {
    const queryClient = new QueryClient()
    queryClient.setQueryData(['chats'], {
      chats: [{ id: 'c1', unread: 3 }],
    })
    const view = renderHook(() => useMarkChatReadMutation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    })
    const unread = () =>
      queryClient.getQueryData<{ chats: { unread: number }[] }>(['chats'])
        ?.chats[0].unread
    return { view, unread, queryClient }
  }

  it('clears the badge at once and puts it back when refused', async () => {
    const { view, unread } = mount()
    act(() => view.result.current.mutate({ chatId: 'c1', instant: true }))
    await waitFor(() => expect(unread()).toBe(0))

    act(() => answer.reject(new Error('refused')))
    await waitFor(() => expect(view.result.current.isError).toBe(true))
    expect(unread()).toBe(3)
  })

  it('waits for the server when the read is not a click', async () => {
    const { view, unread } = mount()
    act(() => view.result.current.mutate({ chatId: 'c1' }))
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalled())
    expect(unread()).toBe(3)

    act(() => answer.resolve())
    await waitFor(() => expect(unread()).toBe(0))
  })

  // A refused menu read puts back its own badge, so neither read needs the
  // list reloaded.
  it('reloads the list after neither read', async () => {
    const { view, queryClient } = mount()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    act(() => view.result.current.mutate({ chatId: 'c1' }))
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalled())
    act(() => answer.resolve())
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))

    act(() => view.result.current.mutate({ chatId: 'c1', instant: true }))
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalledTimes(2))
    act(() => answer.resolve())
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(queryClient.isMutating()).toBe(0))
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('puts the badge back after something else wrote the list', async () => {
    const { view, unread, queryClient } = mount()
    act(() => view.result.current.mutate({ chatId: 'c1', instant: true }))
    await waitFor(() => expect(unread()).toBe(0))
    // A forward bumps the chat to the top while the read is out.
    queryClient.setQueryData<{ chats: object[] }>(['chats'], (old) => ({
      chats: old!.chats.map((chat) => ({ ...chat, updated: 99 })),
    }))

    act(() => answer.reject(new Error('refused')))
    await waitFor(() => expect(view.result.current.isError).toBe(true))
    expect(unread()).toBe(3)
  })

  it('keeps the chat read when opening it was taken while a menu read was out', async () => {
    const answers: Array<{
      resolve: () => void
      reject: (error: unknown) => void
    }> = []
    vi.mocked(chatsApi.markRead).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({ resolve: () => resolve({} as never), reject })
        })
    )
    const { view, unread, queryClient } = mount()
    act(() => {
      void view.result.current
        .mutateAsync({ chatId: 'c1', instant: true })
        .catch(() => {})
    })
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() => {
      void view.result.current.mutateAsync({ chatId: 'c1' }).catch(() => {})
    })
    await waitFor(() => expect(answers).toHaveLength(2))

    act(() => answers[1].resolve())
    await waitFor(() => expect(queryClient.isMutating()).toBe(1))
    act(() => answers[0].reject(new Error('refused')))
    await waitFor(() => expect(queryClient.isMutating()).toBe(0))
    expect(unread()).toBe(0)
  })

  it('never sends the flag to the server', async () => {
    const { view } = mount()
    act(() => view.result.current.mutate({ chatId: 'c1', instant: true }))
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalled())
    expect(chatsApi.markRead).toHaveBeenCalledWith('c1', {})
  })

  // Two quick menu reads, one accepted and one refused, in either order of
  // answers: the refused chat's badge comes back, and only that one.
  it.each([
    ['accepted first', ['c2', 'c1']],
    ['refused first', ['c1', 'c2']],
  ])(
    'shows the refused chat unread again when the other is %s',
    async (_name, order) => {
      const server = {
        chats: [
          { id: 'c1', unread: 3 },
          { id: 'c2', unread: 0 },
        ],
      }
      const answers = new Map<
        string,
        { resolve: () => void; reject: (error: unknown) => void }
      >()
      vi.mocked(chatsApi.markRead).mockImplementation(
        (chatId) =>
          new Promise((resolve, reject) => {
            answers.set(chatId, { resolve: () => resolve({} as never), reject })
          })
      )
      const queryClient = new QueryClient()
      queryClient.setQueryData(['chats'], {
        chats: [
          { id: 'c1', unread: 3 },
          { id: 'c2', unread: 5 },
        ],
      })
      const view = renderHook(
        () => {
          useQuery({
            queryKey: ['chats'],
            queryFn: () => structuredClone(server),
            staleTime: Infinity,
          })
          return useMarkChatReadMutation()
        },
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>
              {children}
            </QueryClientProvider>
          ),
        }
      )
      const unread = (id: string) =>
        queryClient
          .getQueryData<{ chats: { id: string; unread: number }[] }>(['chats'])
          ?.chats.find((chat) => chat.id === id)?.unread

      act(() => {
        void view.result.current
          .mutateAsync({ chatId: 'c1', instant: true })
          .catch(() => {})
        void view.result.current
          .mutateAsync({ chatId: 'c2', instant: true })
          .catch(() => {})
      })
      await waitFor(() => expect(answers.size).toBe(2))
      expect(unread('c1')).toBe(0)
      expect(unread('c2')).toBe(0)

      for (const id of order) {
        act(() =>
          id === 'c2'
            ? answers.get(id)!.resolve()
            : answers.get(id)!.reject(new Error('refused'))
        )
        await waitFor(() =>
          expect(queryClient.isMutating()).toBeLessThan(
            order.indexOf(id) === 0 ? 2 : 1
          )
        )
      }
      await waitFor(() => expect(unread('c1')).toBe(3))
      expect(unread('c2')).toBe(0)
    }
  )

  // The undo forgets a settled call only when the mutation's context is the
  // call it returned. A wrapper object kept every accepted read, and its
  // snapshot, for the rest of the session.
  it('leaves the context as the patch made it, so a settled read is forgotten', async () => {
    const { view, queryClient } = mount()
    act(() => view.result.current.mutate({ chatId: 'c1', instant: true }))
    await waitFor(() => expect(chatsApi.markRead).toHaveBeenCalled())
    act(() => answer.resolve())
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    const [mutation] = queryClient.getMutationCache().getAll()
    expect(Object.getPrototypeOf(mutation.state.context)).not.toBe(
      Object.prototype
    )
  })
})

// An open chat in a page nobody can see - a background tab, a minimised
// window - reads nothing, and tells no sender a message was displayed; the
// read waits for the page to be shown (#671).
describe('useChatRead', () => {
  function show(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state,
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    show('visible')
  })

  function mount(newest: number) {
    const mark = vi.fn()
    const clear = vi.fn()
    const view = renderHook(
      ({ newest, newestId }: { newest: number; newestId?: string }) =>
        useChatRead({
          chatId: 'c1',
          active: true,
          atBottom: true,
          newest,
          newestId: newestId ?? `m${newest}`,
          clear,
          mark,
        }),
      { initialProps: { newest } as { newest: number; newestId?: string } }
    )
    return { mark, view }
  }

  // A message stamped in the same second as the one last read arrives after
  // that read: the server counts it unread by its arrival until a read is
  // sent again, so a new message reads again whatever its stamp (#264).
  it('reads again for a message stamped in the same second as the last read', () => {
    show('visible')
    const { mark, view } = mount(200)
    act(() => {
      vi.advanceTimersByTime(READ_SETTLE)
    })
    expect(mark).toHaveBeenLastCalledWith({ chatId: 'c1', read: 200 })
    const before = mark.mock.calls.length
    view.rerender({ newest: 200, newestId: 'late' })
    act(() => {
      vi.advanceTimersByTime(READ_SETTLE)
    })
    expect(mark).toHaveBeenCalledTimes(before + 1)
    expect(mark).toHaveBeenLastCalledWith({ chatId: 'c1', read: 200 })
  })

  it('reads nothing while the page is hidden, and reads on its showing', () => {
    show('hidden')
    const { mark, view } = mount(100)
    view.rerender({ newest: 200 })
    act(() => {
      vi.advanceTimersByTime(READ_SETTLE * 2)
    })
    expect(mark).not.toHaveBeenCalled()
    act(() => show('visible'))
    expect(mark).toHaveBeenCalledWith({ chatId: 'c1' })
    act(() => {
      vi.advanceTimersByTime(READ_SETTLE)
    })
    expect(mark).toHaveBeenLastCalledWith({ chatId: 'c1', read: 200 })
  })

  it('reads a message that arrives while the page is seen', () => {
    show('visible')
    const { mark, view } = mount(100)
    expect(mark).toHaveBeenCalledWith({ chatId: 'c1' })
    view.rerender({ newest: 200 })
    act(() => {
      vi.advanceTimersByTime(READ_SETTLE)
    })
    expect(mark).toHaveBeenLastCalledWith({ chatId: 'c1', read: 200 })
  })
})
