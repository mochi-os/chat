// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import type { ComponentProps, ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ChatMessage } from '@/api/chats'
import { useThreadMessagesQuery } from '@/hooks/useChats'
import { ThreadPanel, ThreadView } from './thread-panel'

const calls = vi.hoisted(() => ({
  send: vi.fn(),
  error: vi.fn(),
  edit: vi.fn(),
  forward: vi.fn(),
  remove: vi.fn(),
  react: vi.fn(),
  // The thread's replies, as its query answers them.
  replies: [] as unknown[],
  copy: vi.fn(),
  close: vi.fn(),
}))

vi.mock('@mochi/web', async (importOriginal) => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  return {
    ...(await importOriginal<typeof import('@mochi/web')>()),
    SidePanel: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div>{children}</div> : null,
    SidePanelHeader: ({
      children,
      actions,
    }: {
      children?: ReactNode
      actions?: ReactNode
    }) => (
      <div>
        {children}
        {actions}
      </div>
    ),
    SidePanelTitle: Pass,
    // A real element, so the panel can follow new replies on it.
    SidePanelBody: (props: ComponentProps<'div'>) => (
      <div data-testid='thread-body' {...props} />
    ),
    SidePanelFooter: Pass,
    useFormat: () => ({
      formatTimestamp: String,
      formatNumber: String,
      formatTime: String,
    }),
    toast: { error: calls.error, success: vi.fn() },
    shellClipboardWrite: calls.copy,
  }
})
// The thread's address, as the router builds it.
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({
    buildLocation: ({ params }: { params: Record<string, string> }) => ({
      publicHref: `/${params.chatId}/thread/${params.messageId}`,
    }),
    history: { createHref: (href: string) => href },
  }),
}))
vi.mock('@/api/chats', () => ({
  chatsApi: { sendMessage: calls.send },
}))
vi.mock('@/hooks/useChats', async (importOriginal) => ({
  chatKeys: {
    thread: (chat: string, root: string) => ['chats', chat, 'thread', root],
  },
  patchThreadMessages: vi.fn(),
  // The real one, which reads the members again on the client it is given.
  rosterRefused: (await importOriginal<typeof import('@/hooks/useChats')>())
    .rosterRefused,
  useEditMessageMutation: () => ({ mutate: calls.edit, isPending: false }),
  useDeleteMessagesMutation: () => ({ mutate: calls.remove, isPending: false }),
  useThreadMessagesQuery: vi.fn(() => ({
    data: { pages: [{ messages: calls.replies }] },
    isLoading: false,
    isSuccess: true,
    error: null,
    hasNextPage: false,
  })),
}))

vi.mock('@/hooks/use-message-reactions', () => ({
  useReactToMessageMutation: () => ({ mutate: calls.react, isPending: false }),
}))

const root = {
  id: 'r1',
  chat: 'c1',
  member: 'them',
  name: 'Tien',
  body: 'Root',
  created: 1,
} as ChatMessage

/** Replaces what a message editor holds, as typing would. Tiptap hangs its
 *  editor on the element it renders. */
function type(element: HTMLElement, text: string) {
  const editor = (element as HTMLElement & { editor?: Editor }).editor
  if (!editor) throw new Error('not a message editor')
  act(() => {
    editor.chain().selectAll().insertContent(text).run()
  })
}

function setup() {
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const panel = (open: ChatMessage | null) => (
    <QueryClientProvider client={client}>
      <I18nProvider i18n={i18n}>
        <ThreadPanel
          chatId='c1'
          root={open}
          currentUserIdentity='me'
          canWrite
          onClose={calls.close}
          onForward={calls.forward}
        />
      </I18nProvider>
    </QueryClientProvider>
  )
  const view = render(panel(root))
  return {
    container: view.container,
    invalidate,
    close: () => view.rerender(panel(null)),
    // The mocked query does not tell the panel its replies changed, as the
    // real one does, and the panel is memoised; a fresh copy of the same root
    // makes it render again.
    refresh: () => view.rerender(panel({ ...root })),
    // The page rendering again around an unchanged thread.
    same: () => view.rerender(panel(root)),
    open: (next: ChatMessage) => view.rerender(panel(next)),
  }
}

const other = { ...root, id: 'r2', body: 'Other root' } as ChatMessage

describe('ThreadPanel', () => {
  beforeEach(() => {
    calls.replies = []
    calls.edit.mockReset()
    calls.forward.mockReset()
    calls.remove.mockReset()
    calls.react.mockReset()
    calls.send.mockReset()
    calls.error.mockReset()
  })

  it('checks the thread it sent to when the panel closed before the answer', async () => {
    let answer: (value: { id: string }) => void = () => {}
    calls.send.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    const { invalidate, close } = setup()
    type(screen.getByLabelText('Reply in thread'), 'Hello')
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.send).toHaveBeenCalled())
    expect(calls.send).toHaveBeenCalledWith('c1', {
      id: expect.any(String),
      body: 'Hello',
      thread: 'r1',
      unencrypted: false,
    })
    close()
    answer({ id: 'm2' })
    await waitFor(
      () =>
        expect(invalidate).toHaveBeenCalledWith({
          queryKey: ['chats', 'c1', 'thread', 'r1'],
        }),
      { timeout: 3000 }
    )
  })

  // Docked, the conversation stays usable, so a second thread can open with
  // a reply half typed in the first.
  it('keeps a separate draft for each thread', () => {
    const { open } = setup()
    const box = () => screen.getByLabelText('Reply in thread')
    type(box(), 'For the first')
    open(other)
    expect(box()).toHaveTextContent(/^$/)
    type(box(), 'For the second')
    open(root)
    expect(box()).toHaveTextContent('For the first')
    open(other)
    expect(box()).toHaveTextContent('For the second')
  })

  it('clears only the thread a reply went to, when another opened meanwhile', async () => {
    let answer: (value: { id: string }) => void = () => {}
    calls.send.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    const { open } = setup()
    const box = () => screen.getByLabelText('Reply in thread')
    type(box(), 'Sent to the first')
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.send).toHaveBeenCalled())
    open(other)
    type(box(), 'Still typing')
    await act(async () => {
      answer({ id: 'm2' })
    })
    expect(box()).toHaveTextContent('Still typing')
    open(root)
    expect(box()).toHaveTextContent(/^$/)
  })

  it('keeps text typed into the same thread while a send is pending', async () => {
    let answer: (value: { id: string }) => void = () => {}
    calls.send.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    setup()
    const box = () => screen.getByLabelText('Reply in thread')
    // Send shows once there is something to send.
    const button = () => screen.getByRole('button', { name: 'Send message' })
    type(box(), 'First reply')
    fireEvent.click(button())
    await waitFor(() => expect(button()).toBeDisabled())
    type(box(), 'Next reply')
    await act(async () => {
      answer({ id: 'a1' })
    })
    await waitFor(() => expect(button()).toBeEnabled())
    expect(box()).toHaveTextContent('Next reply')
  })

  it('allows sending in another thread while the first is pending', async () => {
    let answer: (value: { id: string }) => void = () => {}
    calls.send
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve
        })
      )
      .mockResolvedValueOnce({ id: 'a2' })
    const { open } = setup()
    const box = () => screen.getByLabelText('Reply in thread')
    const send = () => screen.getByRole('button', { name: 'Send message' })
    type(box(), 'For the first')
    fireEvent.click(send())
    await waitFor(() => expect(send()).toBeDisabled())
    open(other)
    type(box(), 'For the second')
    fireEvent.click(send())
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(2))
    expect(calls.send).toHaveBeenLastCalledWith('c1', {
      id: expect.any(String),
      body: 'For the second',
      thread: 'r2',
      unencrypted: false,
    })
    open(root)
    expect(send()).toBeDisabled()
    await act(async () => {
      answer({ id: 'a1' })
    })
    await waitFor(() => expect(box()).toHaveTextContent(/^$/))
  })

  it('shows Send only once there is something to send', () => {
    setup()
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    type(screen.getByLabelText('Reply in thread'), 'Hi')
    expect(
      screen.getByRole('button', { name: 'Send message' })
    ).toBeInTheDocument()
  })

  it('offers a voice note and sends a file with the reply', async () => {
    calls.send.mockResolvedValue({ id: 'a1' })
    const { container } = setup()
    expect(
      screen.getByRole('button', { name: 'Record voice note' })
    ).toBeInTheDocument()
    const file = new File(['x'], 'notes.txt', { type: 'text/plain' })
    const input = container.querySelector<HTMLInputElement>(
      'input[type=file]:not([accept])'
    )!
    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.send).toHaveBeenCalled())
    expect(calls.send.mock.calls[0][1]).toMatchObject({
      body: '',
      thread: 'r1',
      attachments: [file],
    })
  })

  it('refuses a reply over the server limit in code points', () => {
    const { invalidate } = setup()
    // 10200 emoji are 10200 code points, and twice that in UTF-16 units.
    type(screen.getByLabelText('Reply in thread'), '😀'.repeat(10200))
    // As in the main composer: no Send, and the box says by how much.
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull()
    expect(
      screen.getByText('Message is 200 characters too long')
    ).toBeInTheDocument()
    expect(calls.send).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
  })

  const reply = (id: string, member: string, body: string) =>
    ({
      id,
      chat: 'c1',
      member,
      name: member === 'me' ? 'Me' : 'Tien',
      body,
      created: 2,
      thread: 'r1',
    }) as ChatMessage

  // Radix opens a menu from the keyboard; jsdom has no pointer events. The
  // menu of the message showing text.
  const menu = (text: string) =>
    fireEvent.keyDown(
      within(
        screen.getByText(text).closest<HTMLElement>('[data-slot="bubble"]')!
      ).getByRole('button', { name: 'Message actions' }),
      { key: 'Enter' }
    )

  it("puts the user's own replies on the right, unnamed, as the timeline does", () => {
    calls.replies = [reply('a1', 'me', 'Mine'), reply('a2', 'them', 'Theirs')]
    setup()
    expect(screen.getByText('Mine').closest('.justify-end')).not.toBeNull()
    expect(screen.getByText('Theirs').closest('.justify-end')).toBeNull()
    expect(screen.queryByText('Me')).toBeNull()
  })

  it('edits and deletes the user’s own reply, with its own confirmation', () => {
    calls.replies = [reply('a1', 'me', 'Mine')]
    setup()
    menu('Mine')
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const dialog = screen.getByRole('dialog', { name: /Delete message/ })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(calls.remove).toHaveBeenCalledWith({
      chatId: 'c1',
      messageIds: ['a1'],
    })
  })

  it("lets the user forward another member's reply but not edit or delete it", () => {
    calls.replies = [reply('a2', 'tien', 'Theirs')]
    setup()
    menu('Theirs')
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Forward' }))
    expect(calls.forward).toHaveBeenCalledWith(calls.replies[0])
  })

  it('edits a reply in place, with the formatting editor', () => {
    calls.replies = [reply('a1', 'me', 'Mine')]
    setup()
    menu('Mine')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    type(screen.getByRole('textbox', { name: 'Edit' }), 'Mine, edited')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(calls.edit).toHaveBeenCalledWith({
      chatId: 'c1',
      messageId: 'a1',
      body: 'Mine, edited',
    })
  })

  it("reacts to a reply and shows its reactions in the timeline's pill", () => {
    calls.replies = [
      { ...reply('a1', 'tien', 'Theirs'), reactions: { like: 2 } },
    ]
    setup()
    const bubble = screen
      .getByText('Theirs')
      .closest<HTMLElement>('[data-slot="bubble"]')!
    expect(
      bubble.querySelector('[data-slot="bubble-reactions"]')
    ).toHaveTextContent('2')
    expect(
      within(bubble).getByRole('button', { name: 'Add reaction' })
    ).toBeInTheDocument()
  })

  it('offers no actions where the user can no longer write', () => {
    calls.replies = [reply('a1', 'me', 'Mine')]
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider i18n={i18n}>
          <ThreadPanel
            chatId='c1'
            root={root}
            currentUserIdentity='me'
            canWrite={false}
            onClose={calls.close}
            onForward={calls.forward}
          />
        </I18nProvider>
      </QueryClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add reaction' })).toBeNull()
  })
})

describe('ThreadPanel following new replies', () => {
  const reply = (id: string, member: string) =>
    ({
      id,
      chat: 'c1',
      member,
      name: member,
      body: id,
      created: 2,
      thread: 'r1',
    }) as ChatMessage

  /** The body as a 1000px conversation in a 300px panel, scrolled to top. */
  function scrolled(top: number) {
    const body = screen.getByTestId('thread-body')
    let scrollTop = top
    Object.defineProperties(body, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 300, configurable: true },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value
        },
      },
    })
    body.scrollTo = vi.fn() as typeof body.scrollTo
    fireEvent.scroll(body)
    return body
  }

  beforeEach(() => {
    calls.replies = [reply('a1', 'them')]
  })

  it('brings the user’s own new reply into view, even scrolled up', () => {
    const { refresh } = setup()
    const body = scrolled(0)
    calls.replies = [reply('a1', 'them'), reply('a2', 'me')]
    refresh()
    expect(body.scrollTo).toHaveBeenCalledWith({
      top: 1000,
      behavior: 'smooth',
    })
  })

  it('follows someone else’s reply while at the bottom', () => {
    const { refresh } = setup()
    const body = scrolled(650)
    calls.replies = [reply('a1', 'them'), reply('a2', 'them')]
    refresh()
    // 50px short of the end counts as the bottom, and it is pinned there:
    // the full height less the panel.
    expect(body.scrollTop).toBe(1000 - 300)
  })

  it('leaves the user reading higher up where they are', () => {
    const { refresh } = setup()
    const body = scrolled(100)
    calls.replies = [reply('a1', 'them'), reply('a2', 'them')]
    refresh()
    expect(body.scrollTop).toBe(100)
    expect(body.scrollTo).not.toHaveBeenCalled()
  })

  it('does not move for earlier replies loaded above', () => {
    const { refresh } = setup()
    const body = scrolled(100)
    calls.replies = [reply('a0', 'me'), reply('a1', 'them')]
    refresh()
    expect(body.scrollTop).toBe(100)
    expect(body.scrollTo).not.toHaveBeenCalled()
  })
})

describe('ThreadPanel menu', () => {
  const menu = () =>
    fireEvent.keyDown(screen.getByRole('button', { name: 'Thread options' }), {
      key: 'Enter',
    })
  const address = `${window.location.origin}/c1/thread/r1`

  it('copies the thread’s own address', async () => {
    calls.copy.mockResolvedValue(true)
    setup()
    menu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }))
    expect(calls.copy).toHaveBeenCalledWith(address)
  })

  it('uses a browser link for the new window and closes the panel after activation', async () => {
    calls.close.mockClear()
    setup()
    menu()
    const link = screen.getByRole('menuitem', { name: 'Open in new window' })
    expect(link).toHaveAttribute('href', address)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(fireEvent.click(link)).toBe(true)
    expect(link).toBeInTheDocument()
    expect(calls.close).not.toHaveBeenCalled()
    await waitFor(() => expect(calls.close).toHaveBeenCalledOnce())
  })
})

describe('ThreadView on its own page', () => {
  const page = (root: ChatMessage | null | undefined) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider i18n={i18n}>
          <ThreadView
            layout='page'
            chatId='c1'
            rootId='r1'
            root={root}
            currentUserIdentity='me'
            canWrite
            draft=''
            onDraftChange={() => {}}
            unanswered={{ current: new Map() }}
          />
        </I18nProvider>
      </QueryClientProvider>
    )

  it('shows the replies with a note in place of a root it could not find, and no reply box', () => {
    calls.replies = [
      {
        id: 'a1',
        chat: 'c1',
        member: 'them',
        name: 'Tien',
        body: 'A reply',
        created: 2,
        thread: 'r1',
      },
    ]
    page(null)
    expect(screen.getByText('Message not available')).toBeInTheDocument()
    expect(screen.getByText('A reply')).toBeInTheDocument()
    // The server takes no reply under a message the conversation lacks.
    expect(screen.queryByLabelText('Reply in thread')).toBeNull()
  })

  it('shows the root once found', () => {
    calls.replies = []
    page(root)
    expect(screen.getByText('Root')).toBeInTheDocument()
    expect(screen.queryByText('Message not available')).toBeNull()
    expect(screen.getByLabelText('Reply in thread')).toBeInTheDocument()
  })
})

describe('ThreadPanel redrawing', () => {
  // Docked, the page re-renders on every key typed in the conversation's own
  // message box, and the open thread must not redraw with it.
  it('does not render again when the page does with the same props', () => {
    const query = vi.mocked(useThreadMessagesQuery)
    const { same } = setup()
    const before = query.mock.calls.length
    same()
    expect(query.mock.calls.length).toBe(before)
  })
})

// A thread stays to read under a message deleted for everyone, but the
// server takes no reply under it, so the panel offers no box to write one.
describe('ThreadPanel under a deleted message', () => {
  it('takes replies under a message that stands', () => {
    setup()
    expect(screen.getByLabelText('Reply in thread')).toBeInTheDocument()
  })

  it('offers no reply box under a deleted message', () => {
    const { open } = setup()
    open({ ...root, body: '', deleted: true } as ChatMessage)
    expect(screen.getByText('This message was deleted')).toBeInTheDocument()
    expect(screen.queryByLabelText('Reply in thread')).toBeNull()
  })
})

// A reply whose send failed may have gone through all the same, so sent again
// it goes under the id it had, and the server makes it once.
describe('ThreadPanel reply sent again', () => {
  beforeEach(() => {
    calls.replies = []
    calls.send.mockReset()
    calls.error.mockReset()
  })

  const box = () => screen.getByLabelText('Reply in thread')
  const send = async (times: number) => {
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(times))
  }
  const fails = async (times: number) => {
    await send(times)
    await waitFor(() => expect(calls.error).toHaveBeenCalledTimes(times))
  }
  const id = (call: number) => calls.send.mock.calls[call][1].id as string

  it('keeps its id, though the panel closed meanwhile, until it goes', async () => {
    calls.send
      .mockRejectedValueOnce(new Error('lost'))
      .mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValue({ id: 'a1' })
    const { close, open } = setup()
    type(box(), 'Once')
    await fails(1)
    expect(id(0)).toMatch(/^[0-9a-f]{32}$/)
    await fails(2)
    expect(id(1)).toBe(id(0))
    close()
    open(root)
    await send(3)
    expect(id(2)).toBe(id(0))
    await waitFor(() => expect(box()).toHaveTextContent(/^$/))
    type(box(), 'Once')
    await send(4)
    expect(id(3)).not.toBe(id(0))
  })

  it('takes a new id once its text changes, or the box is emptied', async () => {
    calls.send.mockRejectedValue(new Error('lost'))
    setup()
    type(box(), 'Once')
    await fails(1)
    type(box(), 'Twice')
    await fails(2)
    expect(id(1)).not.toBe(id(0))
    type(box(), '')
    type(box(), 'Twice')
    await fails(3)
    expect(id(2)).not.toBe(id(1))
  })
})

// A reply the server refuses for want of encryption goes unencrypted only
// by the user's choice, as one from the main composer does.
describe('ThreadPanel reply refused for want of encryption', () => {
  beforeEach(() => {
    calls.replies = []
    calls.send.mockReset()
    calls.error.mockReset()
  })

  const refuse = (status: number) => {
    calls.send
      .mockRejectedValueOnce(
        Object.assign(new Error('refused'), { response: { status } })
      )
      .mockResolvedValue({ id: 'a1' })
    const panel = setup()
    type(screen.getByLabelText('Reply in thread'), 'Psst')
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    return panel
  }

  it('offers Send unencrypted, and sends unencrypted only when chosen', async () => {
    refuse(409)
    const button = await screen.findByRole('button', {
      name: 'Send unencrypted',
    })
    expect(calls.send).toHaveBeenCalledWith('c1', {
      id: expect.any(String),
      body: 'Psst',
      thread: 'r1',
      unencrypted: false,
    })
    fireEvent.click(button)
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(2))
    expect(calls.send).toHaveBeenLastCalledWith('c1', {
      id: expect.any(String),
      body: 'Psst',
      thread: 'r1',
      unencrypted: true,
    })
  })

  it('offers nothing of the kind for any other refusal', async () => {
    refuse(500)
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
    )
    expect(
      screen.queryByRole('button', { name: 'Send unencrypted' })
    ).toBeNull()
  })

  it('does not offer an unencrypted send in another thread', async () => {
    const { open } = refuse(409)
    await screen.findByRole('button', { name: 'Send unencrypted' })
    open(other)
    type(screen.getByLabelText('Reply in thread'), 'Psst')
    expect(
      screen.queryByRole('button', { name: 'Send unencrypted' })
    ).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(2))
    expect(calls.send).toHaveBeenLastCalledWith('c1', {
      id: expect.any(String),
      body: 'Psst',
      thread: 'r2',
      unencrypted: false,
    })
  })

  it('requires a new encrypted attempt if the refused text changes', async () => {
    refuse(409)
    await screen.findByRole('button', { name: 'Send unencrypted' })
    type(screen.getByLabelText('Reply in thread'), 'Different text')
    expect(
      screen.queryByRole('button', { name: 'Send unencrypted' })
    ).toBeNull()
    expect(calls.send).toHaveBeenCalledTimes(1)
  })
})

// The refusal for everyone else having left is not the refusal for want of
// encryption: told apart by the label the refusal names, else by its status,
// and the chat's members are read again so the page finds the user alone.
describe('ThreadPanel reply refused for everyone having left', () => {
  beforeEach(() => {
    calls.replies = []
    calls.send.mockReset()
    calls.error.mockReset()
  })

  const refuse = async (status: number, label?: string) => {
    calls.send.mockRejectedValue(
      Object.assign(new Error('refused'), {
        response: { status, data: label ? { error: 'refused', label } : {} },
      })
    )
    const { invalidate } = setup()
    type(screen.getByLabelText('Reply in thread'), 'Anyone?')
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(calls.error).toHaveBeenCalledTimes(1))
    return invalidate
  }

  const members = { queryKey: ['chats', 'c1', 'members'] }

  it.each([
    ['labelled, from a chat answering 409', 409, 'errors.everyone_left'],
    ['labelled', 410, 'errors.everyone_left'],
    ['by its status from an older core', 410, undefined],
  ])(
    'offers no Send unencrypted, %s, and reads the members again',
    async (_, status, label) => {
      const invalidate = await refuse(status, label)
      expect(
        screen.queryByRole('button', { name: 'Send unencrypted' })
      ).toBeNull()
      expect(invalidate).toHaveBeenCalledWith(members)
    }
  )

  it('offers Send unencrypted for the encryption refusal named by its label', async () => {
    const invalidate = await refuse(409, 'errors.encryption_lost')
    expect(
      await screen.findByRole('button', { name: 'Send unencrypted' })
    ).toBeInTheDocument()
    expect(invalidate).not.toHaveBeenCalledWith(members)
  })
})

// The text a reply already has is no edit, as on the timeline.
describe('ThreadPanel editing a reply', () => {
  beforeEach(() => {
    calls.replies = [
      {
        id: 'a1',
        chat: 'c1',
        member: 'me',
        name: 'Me',
        body: 'my reply',
        created: 2,
        thread: 'r1',
      } as ChatMessage,
    ]
    calls.edit.mockReset()
    calls.error.mockReset()
  })

  const edit = () => {
    setup()
    fireEvent.keyDown(
      within(
        screen
          .getByText('my reply')
          .closest<HTMLElement>('[data-slot="bubble"]')!
      ).getByRole('button', { name: 'Message actions' }),
      { key: 'Enter' }
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    return screen.getByRole('textbox', { name: 'Edit' })
  }
  const enter = (box: HTMLElement) =>
    act(() => {
      box.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
      )
    })

  it('closes an untouched edit on Enter without saving it', () => {
    const box = edit()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    type(box, 'my reply ')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    enter(box)
    expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull()
    expect(calls.edit).not.toHaveBeenCalled()
  })

  it('does not send an edit over the limit', () => {
    const box = edit()
    type(box, 'x'.repeat(10001))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    enter(box)
    expect(calls.edit).not.toHaveBeenCalled()
    expect(calls.error).toHaveBeenCalledWith('Message is 1 character too long')
    expect(screen.getByRole('textbox', { name: 'Edit' })).toBeInTheDocument()
  })
})

// A failed refresh, or a failed earlier page, says nothing about the replies
// already held.
describe('ThreadPanel after a failed load', () => {
  const failed = (state: object) => {
    calls.replies = [{ ...root, id: 'r2', body: 'A held reply' } as ChatMessage]
    const held = {
      data: { pages: [{ messages: calls.replies }] },
      isLoading: false,
      isSuccess: false,
      isFetchNextPageError: false,
      error: new Error('boom'),
      hasNextPage: true,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
      ...state,
    }
    const query = vi.mocked(useThreadMessagesQuery)
    const working = query.getMockImplementation()!
    query.mockImplementation(
      () => held as unknown as ReturnType<typeof useThreadMessagesQuery>
    )
    onTestFinished(() => {
      query.mockImplementation(working)
    })
    setup()
    return held
  }

  it('keeps the replies and asks for them again', () => {
    const held = failed({})
    expect(screen.getByText('A held reply')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(held.refetch).toHaveBeenCalled()
    expect(held.fetchNextPage).not.toHaveBeenCalled()
  })

  it('asks only for the earlier page where that one failed', () => {
    const held = failed({ isFetchNextPageError: true })
    expect(screen.getByText('A held reply')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(held.fetchNextPage).toHaveBeenCalled()
    expect(held.refetch).not.toHaveBeenCalled()
  })
})
