// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { QueryClient } from '@tanstack/react-query'
import { describe, it, expect, vi } from 'vitest'
import type { ChatMessage, GetMessagesResponse } from '@/api/chats'
import { typingNames } from '@/features/chats/utils/typing'
import { appendMessageToCache, handleWebsocketEvent } from './useChatWebsocket'
import { chatKeys } from './useChats'

const message = (id: string): ChatMessage =>
  ({
    id,
    chat: 'c1',
    member: 'me',
    name: 'Me',
    body: 'hello',
    created: 1,
    reactions: { like: 1 },
    reaction: 'like',
  }) as unknown as ChatMessage

const seeded = () => {
  const client = new QueryClient()
  const page: GetMessagesResponse = {
    messages: [message('m1')],
    more: false,
    cursor: null,
  } as unknown as GetMessagesResponse
  client.setQueryData(chatKeys.messages('c1'), {
    pages: [page],
    pageParams: [undefined],
  })
  return client
}

describe('handleWebsocketEvent', () => {
  it('replaces the counts from a reaction frame and leaves reaction alone', () => {
    const client = seeded()
    handleWebsocketEvent(
      'c1',
      { event: 'reaction', message: 'm1', reactions: { love: 2 } },
      client,
      'me'
    )
    const cached = client.getQueryData<{ pages: GetMessagesResponse[] }>(
      chatKeys.messages('c1')
    )
    const patched = cached?.pages[0].messages[0]
    expect(patched?.reactions).toEqual({ love: 2 })
    // The frame names no member, as an older chat app sends it, so the
    // viewer's own reaction stays.
    expect(patched?.reaction).toBe('like')
  })

  it("takes the viewer's own reaction from a frame that names them, and only them", () => {
    const client = seeded()
    const held = () =>
      client.getQueryData<{ pages: GetMessagesResponse[] }>(
        chatKeys.messages('c1')
      )?.pages[0].messages[0]
    handleWebsocketEvent(
      'c1',
      {
        event: 'reaction',
        message: 'm1',
        reactions: { love: 1 },
        member: 'bob',
        reaction: 'love',
      },
      client,
      'me'
    )
    expect(held()?.reaction).toBe('like')
    // Removed on another of the viewer's devices.
    handleWebsocketEvent(
      'c1',
      {
        event: 'reaction',
        message: 'm1',
        reactions: { love: 1 },
        member: 'me',
        reaction: null,
      },
      client,
      'me'
    )
    expect(held()?.reactions).toEqual({ love: 1 })
    expect(held()?.reaction).toBeNull()
    handleWebsocketEvent(
      'c1',
      {
        event: 'reaction',
        message: 'm1',
        reactions: { love: 2 },
        member: 'me',
        reaction: 'love',
      },
      client,
      'me'
    )
    expect(held()?.reaction).toBe('love')
  })

  it("puts a received message's quote, read after it was kept, on the message", () => {
    const client = seeded()
    const quote = {
      network: 'fediverse',
      url: 'https://social.example/@a/1',
      id: 'https://social.example/users/a/statuses/1',
      text: 'Quoted text',
      image: '',
      created: 0,
    }
    const held = () =>
      client.getQueryData<{ pages: GetMessagesResponse[] }>(
        chatKeys.messages('c1')
      )?.pages[0].messages
    const kind = handleWebsocketEvent(
      'c1',
      { event: 'quote', message: 'm1', quote },
      client,
      'me'
    )
    expect(kind).toBe('event')
    expect(held()?.[0].quote).toEqual(quote)
    expect(held()).toHaveLength(1)
    // A frame naming another message, or carrying no quote, changes nothing.
    handleWebsocketEvent(
      'c1',
      { event: 'quote', message: 'm1', quote: { text: 'no link' } },
      client,
      'me'
    )
    expect(held()?.[0].quote).toEqual(quote)
  })

  it('reads the messages again when an encrypted message is decrypted, adding nothing', () => {
    const client = seeded()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const kind = handleWebsocketEvent(
      'c1',
      { event: 'decrypted', message: 'm1' },
      client,
      'me'
    )
    expect(kind).toBe('event')
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
    // A thread's root or replies may be the message, sealed until now.
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.threads('c1'),
    })
  })

  it('shows a new message whose keys have not come as encrypted, not as an empty bubble', () => {
    const client = seeded()
    appendMessageToCache(
      'c1',
      {
        id: 'm2',
        member: 'them',
        name: 'Them',
        body: '',
        created: 2,
        attachments: [],
        encrypted: 1,
      },
      client,
      'Unknown',
      'me'
    )
    appendMessageToCache(
      'c1',
      {
        id: 'm3',
        member: 'them',
        name: 'Them',
        body: 'plain',
        created: 3,
        attachments: [],
      },
      client,
      'Unknown',
      'me'
    )
    const cached = client.getQueryData<{ pages: GetMessagesResponse[] }>(
      chatKeys.messages('c1')
    )
    const held = cached?.pages[0].messages ?? []
    expect(held.find((m) => m.id === 'm2')?.encrypted).toBe(1)
    expect(held.find((m) => m.id === 'm3')?.encrypted ?? 0).toBe(0)
  })

  it('keeps the warning a message comes with, and the one its edit comes with', () => {
    const client = seeded()
    appendMessageToCache(
      'c1',
      {
        id: 'm2',
        member: 'them',
        name: 'Them',
        body: 'beware',
        created: 2,
        attachments: [],
        warning: 'mismatched',
      },
      client,
      'Unknown',
      'me'
    )
    const held = () =>
      client
        .getQueryData<{ pages: GetMessagesResponse[] }>(chatKeys.messages('c1'))
        ?.pages[0].messages.find((m) => m.id === 'm2')
    expect(held()?.warning).toBe('mismatched')
    handleWebsocketEvent(
      'c1',
      {
        event: 'edit',
        message: 'm2',
        body: 'beware, edited',
        edited: 5,
        warning: '',
      },
      client,
      'me'
    )
    expect(held()?.body).toBe('beware, edited')
    expect(held()?.warning).toBe('')
    // A key from no device known to be the sender's is kept as each word.
    for (const warning of ['unknown', 'forwarded'] as const) {
      appendMessageToCache(
        'c1',
        { id: `w-${warning}`, member: 'them', name: 'Them', body: warning, created: 3, attachments: [], warning },
        client,
        'Unknown',
        'me'
      )
      expect(
        client
          .getQueryData<{ pages: GetMessagesResponse[] }>(chatKeys.messages('c1'))
          ?.pages[0].messages.find((m) => m.id === `w-${warning}`)?.warning
      ).toBe(warning)
    }
  })

  it('invalidates the list and detail keys exactly on a rename, not every loaded page', () => {
    const client = seeded()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      { event: 'rename', name: 'New name' },
      client,
      'me'
    )
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.all(),
      exact: true,
    })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.detail('c1'),
      exact: true,
    })
    // The messages key must not be a prefix match of either call.
    for (const call of invalidate.mock.calls) {
      const filter = call[0] as { queryKey?: unknown[]; exact?: boolean }
      if (filter.queryKey && filter.queryKey.length <= 2) {
        expect(filter.exact).toBe(true)
      }
    }
  })
})

describe('signals and threads (phase 22)', () => {
  const pages = (client: QueryClient, key: readonly unknown[]) =>
    client.getQueryData<{ pages: GetMessagesResponse[] }>(key)?.pages ?? []

  it("moves a member's receipt forward and never back", () => {
    const client = seeded()
    handleWebsocketEvent(
      'c1',
      { event: 'receipt', member: 'bob', delivered: 5, displayed: 3 },
      client,
      'me'
    )
    handleWebsocketEvent(
      'c1',
      { event: 'receipt', member: 'bob', delivered: 4, displayed: 2 },
      client,
      'me'
    )
    expect(pages(client, chatKeys.messages('c1'))[0].receipts).toEqual([
      { member: 'bob', name: '', delivered: 5, displayed: 3 },
    ])
  })

  it('keeps a gap frame on the newest page once, however often it comes', () => {
    const client = seeded()
    const frame = { event: 'gap', member: 'bob', name: 'Bob', created: 7 }
    handleWebsocketEvent('c1', frame, client, 'me')
    handleWebsocketEvent('c1', frame, client, 'me')
    handleWebsocketEvent(
      'c1',
      { event: 'gap', member: 'bob', created: 0 },
      client,
      'me'
    )
    expect(pages(client, chatKeys.messages('c1'))[0].gaps).toEqual([
      { member: 'bob', name: 'Bob', created: 7 },
    ])
  })

  it('shows who is typing until their message comes, never the user', () => {
    const client = seeded()
    handleWebsocketEvent(
      'c1',
      { event: 'typing', member: 'bob', name: 'Bob' },
      client,
      'me'
    )
    handleWebsocketEvent(
      'c1',
      { event: 'typing', member: 'me', name: 'Me' },
      client,
      'me'
    )
    expect(typingNames('c1')).toEqual(['Bob'])
    appendMessageToCache(
      'c1',
      { id: 'm2', member: 'bob', name: 'Bob', body: 'hi', created: 2 },
      client,
      'Unknown',
      'me'
    )
    expect(typingNames('c1')).toEqual([])
  })

  it('holds typing another network says when it stops, and clears it when it does', () => {
    const client = seeded()
    const start = Date.now()
    handleWebsocketEvent(
      'c2',
      {
        event: 'typing',
        member: '@dave:example.org',
        name: 'Dave',
        typing: true,
        held: 30,
      },
      client,
      'me'
    )
    expect(typingNames('c2', start + 20000)).toEqual(['Dave'])
    expect(typingNames('c2', start + 31000)).toEqual([])
    handleWebsocketEvent(
      'c2',
      {
        event: 'typing',
        member: '@dave:example.org',
        name: 'Dave',
        typing: false,
      },
      client,
      'me'
    )
    expect(typingNames('c2')).toEqual([])
  })

  it('lets a Mochi typing event lapse with the server window', () => {
    const client = seeded()
    const start = Date.now()
    handleWebsocketEvent(
      'c3',
      { event: 'typing', member: 'bob', name: 'Bob' },
      client,
      'me'
    )
    expect(typingNames('c3', start + 5000)).toEqual(['Bob'])
    expect(typingNames('c3', start + 9000)).toEqual([])
  })

  it('counts a thread reply on its root and keeps it off the main timeline', () => {
    const client = seeded()
    client.setQueryData(chatKeys.thread('c1', 'm1'), {
      pages: [{ messages: [] }],
      pageParams: [undefined],
    })
    appendMessageToCache(
      'c1',
      {
        id: 'r1',
        member: 'bob',
        name: 'Bob',
        body: 'in thread',
        created: 3,
        thread: 'm1',
      },
      client,
      'Unknown',
      'me'
    )
    const main = pages(client, chatKeys.messages('c1'))[0].messages
    expect(main.map((m) => m.id)).toEqual(['m1'])
    expect(main[0].replies).toBe(1)
    expect(main[0].latest).toBe(3)
    expect(
      pages(client, chatKeys.thread('c1', 'm1'))[0].messages.map((m) => m.id)
    ).toEqual(['r1'])
  })

  // A thread open beside the conversation, holding one reply.
  const openThread = () => {
    const client = seeded()
    client.setQueryData(chatKeys.thread('c1', 'm1'), {
      pages: [{ messages: [{ ...message('r1'), thread: 'm1' }] }],
      pageParams: [undefined],
    })
    return client
  }

  it('sets a reaction on a thread reply in place, reading no thread again', () => {
    // THE POINT: a reaction anywhere in the chat reloaded every open thread.
    const client = openThread()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      {
        event: 'reaction',
        message: 'r1',
        reactions: { love: 2 },
        reaction: 'love',
        member: 'me',
      },
      client,
      'me'
    )
    const reply = pages(client, chatKeys.thread('c1', 'm1'))[0].messages[0]
    expect(reply.reactions).toEqual({ love: 2 })
    expect(reply.reaction).toBe('love')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it("keeps the viewer's own reaction on a thread reply when another member reacts", () => {
    const client = openThread()
    handleWebsocketEvent(
      'c1',
      {
        event: 'reaction',
        message: 'r1',
        reactions: { like: 2 },
        member: 'bob',
      },
      client,
      'me'
    )
    const reply = pages(client, chatKeys.thread('c1', 'm1'))[0].messages[0]
    expect(reply.reactions).toEqual({ like: 2 })
    expect(reply.reaction).toBe('like')
  })

  it('leaves an open thread alone on a reaction to a message outside it', () => {
    const client = openThread()
    const before = client.getQueryData(chatKeys.thread('c1', 'm1'))
    handleWebsocketEvent(
      'c1',
      { event: 'reaction', message: 'm1', reactions: { like: 3 } },
      client,
      'me'
    )
    expect(client.getQueryData(chatKeys.thread('c1', 'm1'))).toBe(before)
  })

  it('sets an edit on a thread reply in place, reading no thread again', () => {
    const client = openThread()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      { event: 'edit', message: 'r1', body: 'changed', edited: 9 },
      client,
      'me'
    )
    const reply = pages(client, chatKeys.thread('c1', 'm1'))[0].messages[0]
    expect(reply.body).toBe('changed')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('takes whether an edit is formatted from its frame, and keeps it where the frame does not say', () => {
    const client = seeded()
    const held = () => pages(client, chatKeys.messages('c1'))[0].messages[0]
    const edit = (edited: number, formatted?: number) =>
      handleWebsocketEvent(
        'c1',
        {
          event: 'edit',
          message: 'm1',
          body: `**v${edited}**`,
          edited,
          ...(formatted === undefined ? {} : { formatted }),
        },
        client,
        'me'
      )
    edit(2, 1)
    expect(held().formatted).toBe(1)
    edit(3)
    expect(held().formatted).toBe(1)
    edit(4, 0)
    expect(held().formatted).toBe(0)
    expect(held().body).toBe('**v4**')
  })

  it("keeps a new message's formatting from its frame, and plain where it says none", () => {
    const client = seeded()
    for (const [id, formatted] of [['f1', 1], ['f2', undefined]] as const) {
      appendMessageToCache(
        'c1',
        { id, member: 'them', name: 'Them', body: '*x*', created: 2, attachments: [], formatted },
        client,
        'Unknown',
        'me'
      )
    }
    const held = pages(client, chatKeys.messages('c1'))[0].messages
    expect(held.find((m) => m.id === 'f1')?.formatted).toBe(1)
    expect(held.find((m) => m.id === 'f2')?.formatted).toBe(0)
  })

  // The thread on its own page holds its root on its first page, which the
  // timeline it came from may not hold.
  it('changes the root a thread holds as it changes its replies', () => {
    const client = new QueryClient()
    client.setQueryData(chatKeys.thread('c1', 'm1'), {
      pages: [
        {
          messages: [{ ...message('r1'), thread: 'm1' }],
          root: { ...message('m1'), formatted: 0 },
        },
      ],
      pageParams: [undefined],
    })
    const root = () => pages(client, chatKeys.thread('c1', 'm1'))[0].root
    handleWebsocketEvent(
      'c1',
      { event: 'edit', message: 'm1', body: '**edited**', edited: 9, formatted: 1 },
      client,
      'me'
    )
    expect(root()?.body).toBe('**edited**')
    expect(root()?.formatted).toBe(1)
    handleWebsocketEvent(
      'c1',
      { event: 'delete', message: 'm1' },
      client,
      'me'
    )
    expect(root()?.deleted).toBe(true)
    expect(root()?.body).toBe('')
    expect(
      pages(client, chatKeys.thread('c1', 'm1'))[0].messages[0].deleted
    ).toBeFalsy()
  })

  // A root seeded with its thread's replies, as the server sends them.
  const threaded = () => {
    const client = new QueryClient()
    const answer = (id: string, body: string, created: number) =>
      ({
        ...message(id),
        name: 'Bob',
        body,
        created,
        thread: 'm1',
      }) as ChatMessage
    client.setQueryData(chatKeys.messages('c1'), {
      pages: [
        {
          messages: [
            {
              ...message('m1'),
              replies: 2,
              latest: 5,
              answers: [answer('r1', 'first', 4), answer('r2', 'second', 5)],
            },
          ],
          more: false,
          cursor: null,
        },
      ],
      pageParams: [undefined],
    })
    return client
  }
  const root = (client: QueryClient) =>
    pages(client, chatKeys.messages('c1'))[0].messages[0]
  const shown = (client: QueryClient) =>
    (root(client).answers ?? []).map((answer) => answer.id)
  const arrive = (client: QueryClient, id: string, created: number) =>
    appendMessageToCache(
      'c1',
      { id, member: 'bob', name: 'Bob', body: id, created, thread: 'm1' },
      client,
      'Unknown',
      'me'
    )

  it("adds a thread reply that arrives to its root's bubble, in order", () => {
    // THE POINT: the thread in the bubble follows it live.
    const client = threaded()
    arrive(client, 'r3', 6)
    expect(shown(client)).toEqual(['r1', 'r2', 'r3'])
    expect(root(client).replies).toBe(3)
    // One sent earlier that lands late is counted, and takes its place by
    // time: before the newest three the bubble keeps, so it is not shown.
    arrive(client, 'r0', 3)
    expect(shown(client)).toEqual(['r1', 'r2', 'r3'])
    expect(root(client).replies).toBe(4)
    // The bubble holds it already: not counted again.
    arrive(client, 'r3', 6)
    expect(root(client).replies).toBe(4)
  })

  // A root as the server sends one with more replies than its bubble shows:
  // five in all, the newest three in answers.
  const capped = () => {
    const client = threaded()
    const first = root(client)
    const answer = (id: string, created: number) => ({
      ...first.answers![0],
      id,
      body: id,
      created,
    })
    client.setQueryData(chatKeys.messages('c1'), {
      pages: [
        {
          messages: [
            {
              ...first,
              replies: 5,
              latest: 7,
              answers: [answer('r3', 5), answer('r4', 6), answer('r5', 7)],
            },
          ],
          more: false,
          cursor: null,
        },
      ],
      pageParams: [undefined],
    })
    return client
  }

  it('keeps the newest three in the bubble as replies arrive, counting every one', () => {
    // THE POINT: a page carried every reply of every thread; the bubble
    // shows the newest three and the count says how many there are.
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    arrive(client, 'r6', 8)
    expect(shown(client)).toEqual(['r4', 'r5', 'r6'])
    expect(root(client).replies).toBe(6)
    expect(root(client).latest).toBe(8)
    arrive(client, 'r7', 9)
    expect(shown(client)).toEqual(['r5', 'r6', 'r7'])
    expect(root(client).replies).toBe(7)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('reads the page again for a reply older than those shown on a root with earlier ones', () => {
    // It may be one of the earlier replies, counted already.
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    arrive(client, 'r2', 4)
    expect(shown(client)).toEqual(['r3', 'r4', 'r5'])
    expect(root(client).replies).toBe(5)
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  it('reads the page again when a shown reply of a root with earlier ones is deleted', () => {
    // The next earlier reply takes its place, and only the server has it.
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      { event: 'delete', message: 'r4', thread: 'm1' },
      client,
      'me'
    )
    expect(shown(client)).toEqual(['r3', 'r5'])
    expect(root(client).replies).toBe(4)
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  it('reads the page again when an earlier reply the bubble does not show is deleted', () => {
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      { event: 'delete', message: 'r1', thread: 'm1' },
      client,
      'me'
    )
    expect(shown(client)).toEqual(['r3', 'r4', 'r5'])
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  // A chat app that sends the root's thread with each reply and delete: the
  // root takes it as it is, and the page is never read again for it.
  const summary = (client: QueryClient, replies: number, ...ids: string[]) => {
    const first = root(client).answers![0]
    return {
      replies,
      latest: 9,
      answers: ids.map((id, i) => ({ ...first, id, body: id, created: 7 + i })),
    }
  }

  it('sets the root from the thread a reply frame carries, guessing nothing', () => {
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const thread = summary(client, 6, 'r4', 'r5', 'r6')
    const send = () =>
      appendMessageToCache(
        'c1',
        {
          id: 'r0',
          member: 'bob',
          name: 'Bob',
          body: 'r0',
          created: 2,
          thread: 'm1',
          root: thread,
        },
        client,
        'Unknown',
        'me'
      )
    // Older than every reply shown, which without the thread is read again.
    send()
    expect(shown(client)).toEqual(['r4', 'r5', 'r6'])
    expect(root(client).replies).toBe(6)
    expect(root(client).latest).toBe(9)
    // THE POINT: the same frame again leaves the count as the server has it.
    send()
    expect(root(client).replies).toBe(6)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('sets the root from the thread a delete frame carries, whether or not it held the reply', () => {
    const client = capped()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      {
        event: 'delete',
        message: 'r1',
        thread: 'm1',
        root: summary(client, 4, 'r3', 'r4', 'r5'),
      },
      client,
      'me'
    )
    expect(root(client).replies).toBe(4)
    expect(shown(client)).toEqual(['r3', 'r4', 'r5'])
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('starts a read of the page under way again when a frame changes its messages', async () => {
    // The read answers from before the frame, and landing would undo it.
    const client = capped()
    vi.spyOn(client, 'isFetching').mockReturnValue(1)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    appendMessageToCache(
      'c1',
      { event: 'typing', member: 'bob', name: 'Bob' },
      client,
      'Unknown',
      'me'
    )
    await Promise.resolve()
    expect(invalidate).not.toHaveBeenCalled()
    arrive(client, 'r6', 8)
    await Promise.resolve()
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  it("starts a thread's read under way again when a frame changes its messages", async () => {
    // A thread's first page carries its root: an edit landing during the
    // read would be undone by the answer from before it.
    const client = seeded()
    vi.spyOn(client, 'isFetching').mockImplementation((filters) =>
      filters?.queryKey?.[2] === 'thread' ? 1 : 0
    )
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    appendMessageToCache(
      'c1',
      { event: 'edit', message: 'm1', body: 'changed', edited: 9 },
      client,
      'Unknown',
      'me'
    )
    await Promise.resolve()
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.threads('c1'),
    })
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  it("leaves a thread's read under way alone for a frame no thread holds", async () => {
    const client = seeded()
    vi.spyOn(client, 'isFetching').mockImplementation((filters) =>
      filters?.queryKey?.[2] === 'thread' ? 1 : 0
    )
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    appendMessageToCache(
      'c1',
      { event: 'receipt', member: 'bob', delivered: 9, displayed: 9 },
      client,
      'Unknown',
      'me'
    )
    await Promise.resolve()
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: chatKeys.threads('c1'),
    })
  })

  // A read under way answers with the receipts and gaps from before the
  // frame, and landing would take a tick back from read to delivered (#273).
  it.each([
    ['receipt', { event: 'receipt', member: 'bob', delivered: 9, displayed: 9 }],
    ['gap', { event: 'gap', member: 'bob', name: 'Bob', created: 7 }],
  ])('starts a read under way again on a %s frame', async (_, frame) => {
    const client = seeded()
    vi.spyOn(client, 'isFetching').mockReturnValue(1)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    appendMessageToCache('c1', frame, client, 'Unknown', 'me')
    await Promise.resolve()
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: chatKeys.messages('c1'),
    })
  })

  it("shows an edit of a reply in its root's bubble", () => {
    const client = threaded()
    handleWebsocketEvent(
      'c1',
      { event: 'edit', message: 'r1', body: 'first, edited', edited: 7 },
      client,
      'me'
    )
    expect(root(client).answers?.[0].body).toBe('first, edited')
    expect(root(client).body).toBe('hello')
  })

  it("takes a deleted reply out of its root's bubble, without reading the conversation again", () => {
    const client = threaded()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent('c1', { event: 'delete', message: 'r2' }, client, 'me')
    expect(shown(client)).toEqual(['r1'])
    expect(root(client).replies).toBe(1)
    expect(root(client).latest).toBe(4)
    expect(root(client).deleted).toBeUndefined()
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: ['chats', 'c1', 'messages'],
    })
  })

  it('marks a deleted reply in an open thread, without reading the thread again', () => {
    const client = threaded()
    // The thread panel's own query, holding both replies.
    client.setQueryData(chatKeys.thread('c1', 'm1'), {
      pages: [
        {
          messages: [
            { ...message('r1'), body: 'first', thread: 'm1' },
            { ...message('r2'), body: 'second', thread: 'm1' },
          ],
          more: false,
          cursor: null,
        },
      ],
      pageParams: [undefined],
    })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    handleWebsocketEvent(
      'c1',
      { event: 'delete', message: 'r2', thread: 'm1' },
      client,
      'me'
    )
    const [first, second] = pages(client, chatKeys.thread('c1', 'm1'))[0]
      .messages
    expect(first.deleted).toBeUndefined()
    expect(second).toMatchObject({ deleted: true, body: '' })
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: ['chats', 'c1', 'thread'],
    })
  })
})

// A thread open in its panel holds its replies in a query of its own: an edit
// or a deletion of one of them reaches it there, not only the timeline (#691).
describe('a thread open in its panel', () => {
  const open = () => {
    const client = seeded()
    client.setQueryData(chatKeys.thread('c1', 'm1'), {
      pages: [
        {
          messages: [{ ...message('r1'), thread: 'm1' }],
          more: false,
          cursor: null,
        },
      ],
      pageParams: [undefined],
    })
    return client
  }
  const reply = (client: QueryClient) =>
    client.getQueryData<{ pages: GetMessagesResponse[] }>(
      chatKeys.thread('c1', 'm1')
    )?.pages[0].messages[0]

  it('takes an edit of a reply', () => {
    const client = open()
    handleWebsocketEvent(
      'c1',
      {
        event: 'edit',
        message: 'r1',
        body: 'changed',
        edited: 5,
        thread: 'm1',
      },
      client,
      'me'
    )
    expect(reply(client)?.body).toBe('changed')
    expect(reply(client)?.edited).toBe(5)
  })

  it('takes a deletion of a reply', () => {
    const client = open()
    handleWebsocketEvent(
      'c1',
      { event: 'delete', message: 'r1', thread: 'm1' },
      client,
      'me'
    )
    expect(reply(client)?.deleted).toBe(true)
    expect(reply(client)?.body).toBe('')
  })
})

// A message a lost span brings back arrives over the socket like a new one:
// it goes where the server lists it, by (created, id), not under the newest
// (#268).
describe('a message that arrives out of order', () => {
  const held = (id: string, created: number) =>
    ({ ...message(id), member: 'them', created }) as ChatMessage

  const timeline = (pages: ChatMessage[][], more: boolean) => {
    const client = new QueryClient()
    client.setQueryData(chatKeys.messages('c1'), {
      pages: pages.map((messages, i) => ({
        messages,
        more: i === pages.length - 1 ? more : true,
        cursor: i === pages.length - 1 && !more ? null : `p${i + 1}`,
      })),
      pageParams: pages.map((_, i) => (i === 0 ? undefined : `p${i}`)),
    })
    return client
  }

  const arrive = (client: QueryClient, id: string, created: number) =>
    appendMessageToCache(
      'c1',
      { id, member: 'them', name: 'Them', body: 'recovered', created, attachments: [] },
      client,
      'Unknown',
      'me'
    )

  const ids = (client: QueryClient) =>
    client
      .getQueryData<{ pages: GetMessagesResponse[] }>(chatKeys.messages('c1'))
      ?.pages.map((page) => page.messages.map((m) => m.id))

  it('puts a recovered message among those held, by its stamp', () => {
    const client = timeline([[held('a', 10), held('c', 30)]], false)
    arrive(client, 'b', 20)
    arrive(client, 'd', 40)
    expect(ids(client)).toEqual([['a', 'b', 'c', 'd']])
  })

  it('orders messages of the same second by id', () => {
    const client = timeline([[held('a', 10), held('c', 10)]], false)
    arrive(client, 'b', 10)
    expect(ids(client)).toEqual([['a', 'b', 'c']])
  })

  it('puts one in the older page that spans it', () => {
    const client = timeline([[held('e', 50), held('g', 70)], [held('a', 10), held('c', 30)]], true)
    arrive(client, 'b', 20)
    expect(ids(client)).toEqual([['e', 'g'], ['a', 'b', 'c']])
  })

  it('leaves one older than every message held to the page not yet read', () => {
    const client = timeline([[held('e', 50)], [held('c', 30)]], true)
    arrive(client, 'a', 5)
    expect(ids(client)).toEqual([['e'], ['c']])
  })

  it('keeps one older than every message held when there is nothing older', () => {
    const client = timeline([[held('e', 50)], [held('c', 30)]], false)
    arrive(client, 'a', 5)
    expect(ids(client)).toEqual([['e'], ['a', 'c']])
  })
})
