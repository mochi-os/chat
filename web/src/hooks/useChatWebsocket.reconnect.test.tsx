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
import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  chatsApi,
  type ChatMessage,
  type GetMessagesResponse,
} from '@/api/chats'
import type {
  ChatWebsocketListener,
  ChatWebsocketStatusListener,
  WebsocketConnectionStatus,
} from '@/lib/websocket-manager'
import { useChatWebsocket } from './useChatWebsocket'
import {
  chatKeys,
  useInfiniteMessagesQuery,
  useThreadMessagesQuery,
} from './useChats'

i18n.loadAndActivate({ locale: 'en', messages: {} })

const state = vi.hoisted(() => ({ manager: null as unknown }))
vi.mock('@/hooks/useWebsocketManager', () => ({
  useWebsocketManager: () => state.manager,
}))

const message = (id: string, created: number): ChatMessage =>
  ({
    id,
    chat: 'c1',
    member: 'bob',
    name: 'Bob',
    body: id,
    created,
  }) as ChatMessage

let held: {
  message?: ChatWebsocketListener
  changed?: ChatWebsocketStatusListener
}
let server: ChatMessage[]
let client: QueryClient
let reads: (string | undefined)[]

beforeEach(() => {
  held = {}
  server = [message('m1', 1)]
  reads = []
  client = new QueryClient()
  state.manager = {
    subscribe: (
      _chat: string,
      options: {
        onMessage?: ChatWebsocketListener
        onStatusChange?: ChatWebsocketStatusListener
      }
    ) => {
      held = { message: options.onMessage, changed: options.onStatusChange }
      return () => undefined
    },
  }
  vi.spyOn(chatsApi, 'messages').mockImplementation(async (_chat, options) => {
    reads.push(options?.thread)
    return { messages: [...server] } as GetMessagesResponse
  })
})

function open() {
  renderHook(
    () => {
      useInfiniteMessagesQuery('c1')
      useThreadMessagesQuery('c1', 'm1')
      return useChatWebsocket('c1', 'k1', 'me')
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </I18nProvider>
      ),
    }
  )
  return waitFor(() => expect(shown()).toEqual(['m1']))
}

const shown = () =>
  client
    .getQueryData<InfiniteData<GetMessagesResponse>>(chatKeys.messages('c1'))
    ?.pages.flatMap((page) => page.messages.map((held) => held.id))

const status = (value: WebsocketConnectionStatus) =>
  act(async () => held.changed?.({ chat: 'c1', status: value, retries: 0 }))

// A message sent while the socket was down reached no page: the next one to
// arrive went below it, and nothing showed that one was missing.
it('shows what was sent while the socket was down once it is back', async () => {
  await open()
  await status('ready')
  await status('error')
  server.push(message('m2', 2))
  await status('connecting')
  reads = []
  await status('ready')
  await waitFor(() => expect(shown()).toEqual(['m1', 'm2']))
  // The timeline and the open thread, each once.
  expect(reads).toHaveLength(2)
  expect(reads).toEqual(expect.arrayContaining([undefined, 'm1']))
})

it('asks for nothing again as the socket first opens', async () => {
  await open()
  reads = []
  await status('connecting')
  await status('ready')
  expect(reads).toEqual([])
})
