// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import type { ReactNode } from 'react'
import {
  QueryClient,
  QueryClientProvider,
  type InfiniteData,
} from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chatsApi, type GetMessagesResponse } from '@/api/chats'
import { chatKeys } from '@/hooks/useChats'
import { useReactToMessageMutation } from './use-message-reactions'

vi.mock('@/api/chats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/chats')>()
  return {
    ...actual,
    chatsApi: { ...actual.chatsApi, reactToMessage: vi.fn() },
  }
})

type Pages = InfiniteData<GetMessagesResponse>

// A reaction shows at once and is undone where the server refuses it. The
// undoing touches the reaction alone: whatever reached the timeline while it
// was under way stays.
describe('useReactToMessageMutation', () => {
  let refuse: (error: unknown) => void
  beforeEach(() => {
    vi.mocked(chatsApi.reactToMessage).mockReset()
    vi.mocked(chatsApi.reactToMessage).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse = reject
        })
    )
  })

  function mount() {
    const queryClient = new QueryClient()
    queryClient.setQueryData<Pages>(chatKeys.messages('c1'), {
      pages: [
        {
          messages: [
            {
              id: 'm1',
              body: 'hello',
              reactions: { like: 2 },
              reaction: 'like',
            },
            { id: 'm2', body: 'there', reactions: {}, reaction: null },
          ],
        } as unknown as GetMessagesResponse,
      ],
      pageParams: [undefined],
    })
    const view = renderHook(() => useReactToMessageMutation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    })
    const messages = () =>
      queryClient.getQueryData<Pages>(chatKeys.messages('c1'))!.pages[0]
        .messages as unknown as {
        id: string
        body: string
        reactions: Record<string, number>
        reaction: string | null
      }[]
    const change = (
      edit: (list: ReturnType<typeof messages>) => ReturnType<typeof messages>
    ) =>
      queryClient.setQueryData<Pages>(chatKeys.messages('c1'), (current) => ({
        ...current!,
        pages: [
          {
            ...current!.pages[0],
            messages: edit(
              current!.pages[0].messages as unknown as ReturnType<
                typeof messages
              >
            ) as unknown as GetMessagesResponse['messages'],
          },
        ],
      }))
    return { view, messages, change, queryClient }
  }

  // Each request held until the test answers it, in the order sent.
  function hold() {
    const answers: {
      resolve: (value: unknown) => void
      reject: (error: unknown) => void
    }[] = []
    vi.mocked(chatsApi.reactToMessage).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({ resolve, reject })
        }) as never
    )
    return answers
  }

  // Two reactions to one message at once: what the first would put back is
  // the second's optimistic one, never taken by the server, so the last to
  // finish decides, from the server.
  it('reads the messages again when overlapping reactions are both refused', async () => {
    const answers = hold()
    const { view, messages, queryClient } = mount()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'love' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'laugh' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(2))
    expect(messages()[0].reaction).toBe('laugh')

    await act(async () => answers[0].reject(new Error('refused')))
    expect(invalidate).not.toHaveBeenCalled()
    expect(messages()[0].reaction).toBe('laugh')

    await act(async () => answers[1].reject(new Error('refused')))
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: chatKeys.messages('c1') })
    )
    expect(messages()[0].reaction).not.toBe('love')
  })

  it('keeps a confirmed reaction when an earlier overlapping one is refused', async () => {
    const answers = hold()
    const { view, messages, queryClient } = mount()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'love' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'laugh' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(2))

    await act(async () =>
      answers[1].resolve({ reactions: { like: 1, laugh: 1 }, reaction: 'laugh' })
    )
    await waitFor(() => expect(messages()[0].reactions).toEqual({ like: 1, laugh: 1 }))

    await act(async () => answers[0].reject(new Error('refused')))
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: chatKeys.messages('c1') })
    )
    expect(messages()[0].reaction).toBe('laugh')
    expect(messages()[0].reactions).toEqual({ like: 1, laugh: 1 })
  })

  it('leaves a refused reaction to the overlapping one still under way', async () => {
    const answers = hold()
    const { view, messages, queryClient } = mount()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'love' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'laugh' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(2))

    await act(async () => answers[0].reject(new Error('refused')))
    await act(async () =>
      answers[1].resolve({ reactions: { like: 1, laugh: 1 }, reaction: 'laugh' })
    )
    await waitFor(() => expect(messages()[0].reaction).toBe('laugh'))
    expect(messages()[0].reactions).toEqual({ like: 1, laugh: 1 })
    expect(invalidate).not.toHaveBeenCalled()

    // Neither is under way any more, so a later refused reaction on the
    // message is undone on its own again.
    act(() =>
      view.result.current.mutate({ chatId: 'c1', messageId: 'm1', reaction: 'love' as never })
    )
    await waitFor(() => expect(answers).toHaveLength(3))
    await act(async () => answers[2].reject(new Error('refused')))
    await waitFor(() => expect(messages()[0].reaction).toBe('laugh'))
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('undoes only the reaction when refused, keeping what arrived meanwhile', async () => {
    const { view, messages, change } = mount()
    act(() =>
      view.result.current.mutate({
        chatId: 'c1',
        messageId: 'm1',
        reaction: 'love' as never,
      })
    )
    await waitFor(() => expect(messages()[0].reaction).toBe('love'))
    expect(messages()[0].reactions).toEqual({ like: 1, love: 1 })

    // While it is under way: the message is edited, another member reacts
    // to it, and a new message arrives.
    change((list) => [
      {
        ...list[0],
        body: 'hello, edited',
        reactions: { ...list[0].reactions, laugh: 1 },
      },
      list[1],
      { id: 'm3', body: 'new', reactions: {}, reaction: null },
    ])

    await act(async () => refuse(new Error('refused')))
    await waitFor(() => expect(view.result.current.isError).toBe(true))

    const [first, , third] = messages()
    expect(first.reaction).toBe('like')
    expect(first.reactions).toEqual({ like: 2, laugh: 1 })
    expect(first.body).toBe('hello, edited')
    expect(third?.id).toBe('m3')
  })

  it('leaves a reaction a refetch has already put back', async () => {
    const { view, messages, change } = mount()
    act(() =>
      view.result.current.mutate({
        chatId: 'c1',
        messageId: 'm1',
        reaction: 'love' as never,
      })
    )
    await waitFor(() => expect(messages()[0].reaction).toBe('love'))
    // A refetch while it is under way brings the server's state, which has
    // not taken the new reaction.
    change((list) => [
      { ...list[0], reactions: { like: 2 }, reaction: 'like' },
      ...list.slice(1),
    ])
    await act(async () => refuse(new Error('refused')))
    await waitFor(() => expect(view.result.current.isError).toBe(true))
    expect(messages()[0].reaction).toBe('like')
    expect(messages()[0].reactions).toEqual({ like: 2 })
  })

  it('takes a refused first reaction away again', async () => {
    const { view, messages } = mount()
    act(() =>
      view.result.current.mutate({
        chatId: 'c1',
        messageId: 'm2',
        reaction: 'like' as never,
      })
    )
    await waitFor(() => expect(messages()[1].reaction).toBe('like'))
    await act(async () => refuse(new Error('refused')))
    await waitFor(() => expect(view.result.current.isError).toBe(true))
    expect(messages()[1].reaction).toBeNull()
    expect(messages()[1].reactions).toEqual({})
  })
})
