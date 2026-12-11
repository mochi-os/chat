// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  GeneralError,
  SidePanel,
  SidePanelBody,
  SidePanelFooter,
  SidePanelHeader,
  SidePanelTitle,
  Skeleton,
  absoluteRouteUrl,
  cn,
  extractStatus,
  getErrorMessage,
  shellClipboardWrite,
  shellOpenExternal,
  toast,
  useFormat,
} from '@mochi/web'
import { EditorContent } from '@tiptap/react'
import {
  Check,
  ExternalLink,
  Link as LinkIcon,
  LockOpen,
  MoreHorizontal,
  Send,
  Trash2,
} from 'lucide-react'
import { chatsApi, type ChatMessage } from '@/api/chats'
import { useReactToMessageMutation } from '@/hooks/use-message-reactions'
import {
  chatKeys,
  patchThreadMessages,
  useDeleteMessagesMutation,
  useEditMessageMutation,
  useThreadMessagesQuery,
} from '@/hooks/useChats'
import { MESSAGE_MAX_LENGTH, messageLength } from '../constants/limits'
import { useMessageEditor } from '../editor/use-message-editor'
import { tooLong } from '../utils'
import { checkIsAtBottom, pinToBottom } from '../utils/scroll'
import { FormattingToolbar } from './formatting-toolbar'
import {
  MessageBubble,
  type BubbleActions,
  type BubbleOffers,
} from './message-bubble'

// How long the websocket gets to bring the user's own reply before the
// thread is fetched again, as the main timeline's send path waits.
const SOCKET_DELIVERY_GRACE = 1500

// The send's refusal of a reply that would go unencrypted in a conversation
// that was encrypted, as the main composer reads it.
const ENCRYPTION_REFUSED = 409

interface ThreadPanelProps {
  chatId: string
  // The message the thread is under; null while no thread is open.
  root: ChatMessage | null
  currentUserIdentity: string
  canWrite: boolean
  onClose: () => void
  // The page's own forward dialog, as the main timeline uses.
  onForward?: (message: ChatMessage) => void
  // Beside the conversation instead of over it, on a wide screen.
  docked?: boolean
}

/**
 * A message's thread in a side panel: over the conversation, or docked
 * beside it on a wide screen.
 */
export const ThreadPanel = memo(function ThreadPanel({
  chatId,
  root,
  currentUserIdentity,
  canWrite,
  onClose,
  onForward,
  docked = false,
}: ThreadPanelProps) {
  // Held here, not in the view, so a reply being typed outlives the panel
  // closing and opening again, and the panel moving between docked and
  // sliding. One per thread: docked, the conversation stays usable, so
  // another thread can open with a reply half typed in the first.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draft = root ? (drafts[root.id] ?? '') : ''
  const setDraft = (next: string, thread: string) =>
    setDrafts((prev) => {
      if ((prev[thread] ?? '') === next) return prev
      const { [thread]: _, ...rest } = prev
      return next ? { ...rest, [thread]: next } : rest
    })
  return (
    <SidePanel
      docked={docked}
      open={Boolean(root)}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      size='md'
      dismissOnOutsideClick={!draft.trim()}
    >
      <SidePanelHeader
        actions={
          root ? (
            <ThreadMenu chatId={chatId} rootId={root.id} onOpened={onClose} />
          ) : null
        }
      >
        <SidePanelTitle>
          <Trans>Thread</Trans>
        </SidePanelTitle>
      </SidePanelHeader>
      {root ? (
        <ThreadView
          layout='panel'
          chatId={chatId}
          rootId={root.id}
          root={root}
          currentUserIdentity={currentUserIdentity}
          canWrite={canWrite}
          onForward={onForward}
          draft={draft}
          onDraftChange={setDraft}
        />
      ) : null}
    </SidePanel>
  )
})

/** The thread's own page, as the panel's menu opens and copies it. */
function useThreadUrl(chatId: string, rootId: string): () => string {
  const router = useRouter()
  return () =>
    absoluteRouteUrl(router, {
      to: '/$chatId/thread/$messageId',
      params: { chatId, messageId: rootId },
    })
}

/** Slack's thread menu: the thread on its own page, or its address. */
function ThreadMenu({
  chatId,
  rootId,
  onOpened,
}: {
  chatId: string
  rootId: string
  onOpened: () => void
}) {
  const { t } = useLingui()
  const url = useThreadUrl(chatId, rootId)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant='ghost'
          size='icon'
          className='size-8'
          aria-label={t`Thread options`}
        >
          <MoreHorizontal className='size-4' />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end'>
        <DropdownMenuItem
          onSelect={() => {
            // The thread goes to its own window, so it leaves this one.
            if (shellOpenExternal(url())) onOpened()
          }}
        >
          <ExternalLink className='me-2 size-4' />
          <Trans>Open in new window</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            void shellClipboardWrite(url()).then((ok) => {
              if (ok) toast.success(t`Copied to clipboard`)
              else toast.error(t`Failed to copy`)
            })
          }}
        >
          <LinkIcon className='me-2 size-4' />
          <Trans>Copy link</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface ThreadViewProps {
  // In the side panel, or on the thread's own page.
  layout: 'panel' | 'page'
  chatId: string
  rootId: string
  // The root message itself; undefined while the page still looks for it,
  // null once it gave up.
  root: ChatMessage | null | undefined
  currentUserIdentity: string
  canWrite: boolean
  onForward?: (message: ChatMessage) => void
  // The reply being typed, and the thread it belongs to: a send can finish
  // after another thread has opened, and clears the thread it went to.
  draft: string
  onDraftChange: (draft: string, rootId: string) => void
}

/**
 * A message's thread: the message, its replies, and a reply box. Shared by
 * the side panel and the thread's own page, which differ only in what holds
 * the scrolling body and the reply box.
 */
export function ThreadView({
  layout,
  chatId,
  rootId,
  root,
  currentUserIdentity,
  canWrite,
  onForward,
  draft: body,
  onDraftChange,
}: ThreadViewProps) {
  const setBody = (next: string) => onDraftChange(next, rootId)
  const { t } = useLingui()
  const { formatNumber } = useFormat()
  const queryClient = useQueryClient()
  const query = useThreadMessagesQuery(chatId, rootId)
  const replies = useMemo(
    () => [...(query.data?.pages ?? [])].reverse().flatMap((p) => p.messages),
    [query.data?.pages]
  )
  // New replies are followed as the main timeline follows new messages: the
  // user's own always, anyone else's while the panel is already at the
  // bottom. Earlier replies loaded above, and the thread first showing, move
  // nothing.
  const bodyRef = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const followed = useRef<{
    root?: string
    newest?: string
    loaded: boolean
  }>({ loaded: false })
  const newest = replies[replies.length - 1]
  const loaded = query.isSuccess
  useLayoutEffect(() => {
    const el = bodyRef.current
    const last = followed.current
    followed.current = { root: rootId, newest: newest?.id, loaded }
    // Only a reply arriving in a thread already shown, so the first reply
    // of a thread that had none counts too.
    if (!el || !newest || last.root !== rootId || !last.loaded) return
    if (newest.id === last.newest) return
    if (newest.member === currentUserIdentity) {
      if (atBottom.current) pinToBottom(el)
      else el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      atBottom.current = true
    } else if (atBottom.current) {
      pinToBottom(el)
    }
  }, [rootId, newest, loaded, currentUserIdentity])

  // No reply goes under a deleted message, though its thread stays to read.
  const writable = canWrite && !root?.deleted

  // The user's own messages in the thread are edited and deleted as on the
  // timeline, through the same mutations, which keep the thread's cache as
  // they keep the timeline's.
  const [editing, setEditing] = useState<ChatMessage | null>(null)
  const [edited, setEdited] = useState('')
  const [deleting, setDeleting] = useState<ChatMessage | null>(null)
  const edit = useEditMessageMutation({
    onSuccess: () => setEditing(null),
    onError: (error) =>
      toast.error(getErrorMessage(error, t`Failed to edit message`)),
  })
  const remove = useDeleteMessagesMutation({
    onSuccess: () => setDeleting(null),
    onError: (error) =>
      toast.error(getErrorMessage(error, t`Failed to delete`)),
  })
  // The timeline's reaction, which keeps the root where the timeline holds
  // it; a reply is held in the thread's own query, patched with the answer.
  const react = useReactToMessageMutation()
  const actions = useRef<BubbleActions>({})
  actions.current = {
    onStartEdit: (message) => {
      setEditing(message)
      setEdited(message.body ?? '')
    },
    onDelete: (message) => setDeleting(message),
    onForward,
    onReact: (messageId, reaction) =>
      react.mutate(
        { chatId, messageId, reaction },
        {
          onSuccess: (data) =>
            patchThreadMessages(queryClient, chatId, (message) =>
              message.id === messageId
                ? {
                    ...message,
                    reactions: data.reactions,
                    reaction: data.reaction,
                  }
                : message
            ),
          onError: (error) =>
            toast.error(getErrorMessage(error, t`Failed to react`)),
        }
      ),
  }
  // A conversation the user may still write to offers reactions, forward,
  // and their own messages' edit and delete. Reply, quote, select and
  // another thread belong to the timeline alone.
  const forwards = Boolean(onForward)
  const offers: BubbleOffers = useMemo(
    () => ({
      reply: false,
      thread: false,
      react: canWrite,
      quote: false,
      forward: canWrite && forwards,
      remove: canWrite,
      select: false,
    }),
    [canWrite, forwards]
  )
  const save = () => {
    const text = edited.trim()
    if (!editing || !text || edit.isPending) return
    if (text === editing.body?.trim()) {
      setEditing(null)
      return
    }
    // The main composer's rule: the server counts the body in code points.
    if (messageLength(text) > MESSAGE_MAX_LENGTH) {
      toast.error(
        tooLong(messageLength(text) - MESSAGE_MAX_LENGTH, formatNumber)
      )
      return
    }
    edit.mutate({ chatId, messageId: editing.id, body: text })
  }
  const message = (item: ChatMessage) =>
    editing?.id === item.id ? (
      <ThreadEditBox
        key={item.id}
        value={edited}
        onValueChange={setEdited}
        onSave={save}
        onCancel={() => setEditing(null)}
        saving={edit.isPending}
      />
    ) : (
      <ThreadMessage
        key={item.id}
        message={item}
        isSent={item.member === currentUserIdentity}
        offers={offers}
        actions={actions}
      />
    )

  // The thread travels with the send rather than being read from root, which
  // is null once the panel closes and another message once a different thread
  // opens: the grace check below runs after both can have happened.
  const send = useMutation({
    mutationFn: ({
      text,
      thread,
      unencrypted,
    }: {
      text: string
      thread: string
      unencrypted: boolean
    }) => chatsApi.sendMessage(chatId, { body: text, thread, unencrypted }),
    onSuccess: (data, { thread }) => {
      onDraftChange('', thread)
      window.setTimeout(() => {
        const delivered = queryClient
          .getQueryData<{ pages: { messages: ChatMessage[] }[] }>(
            chatKeys.thread(chatId, thread)
          )
          ?.pages.some((page) => page.messages.some((m) => m.id === data.id))
        if (!delivered) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.thread(chatId, thread),
          })
        }
      }, SOCKET_DELIVERY_GRACE)
    },
    onError: (error) => {
      toast.error(getErrorMessage(error, t`Failed to send message`))
    },
  })

  // The reply goes unencrypted only by the user's choice, after the send
  // refused it for want of encryption.
  const reply = (unencrypted: boolean) => {
    const text = body.trim()
    if (!text || send.isPending) return
    // The main composer's rule: the server counts the body in code points.
    if (messageLength(text) > MESSAGE_MAX_LENGTH) {
      toast.error(
        tooLong(messageLength(text) - MESSAGE_MAX_LENGTH, formatNumber)
      )
      return
    }
    send.mutate({ text, thread: rootId, unencrypted })
  }
  const refused = extractStatus(send.error) === ENCRYPTION_REFUSED

  const submit = (event?: React.FormEvent) => {
    event?.preventDefault()
    reply(false)
  }

  const { editor: replyEditor } = useMessageEditor({
    value: body,
    onValueChange: setBody,
    onSubmit: () => submit(),
    ariaLabel: t`Reply in thread`,
    className: 'max-h-40',
  })

  // The panel's own body and footer, or the page's plain equivalents.
  const Body = layout === 'panel' ? SidePanelBody : PageBody
  const Footer = layout === 'panel' ? SidePanelFooter : PageFooter

  return (
    <>
      <Body
        ref={bodyRef}
        className='space-y-4'
        onScroll={(event) => {
          atBottom.current = checkIsAtBottom(event.currentTarget)
        }}
      >
        {root ? (
          message(root)
        ) : root === undefined ? (
          <Skeleton className='h-16 w-full' />
        ) : (
          <p className='text-muted-foreground text-sm italic'>
            <Trans>Message not available</Trans>
          </p>
        )}
        <div className='space-y-3 border-t pt-4'>
          {query.hasNextPage ? (
            <Button
              variant='outline'
              size='sm'
              onClick={() => void query.fetchNextPage()}
              loading={query.isFetchingNextPage}
            >
              <Trans>Show earlier replies</Trans>
            </Button>
          ) : null}
          {query.isLoading ? (
            <Skeleton className='h-16 w-full' />
          ) : query.error ? (
            <GeneralError
              error={query.error}
              minimal
              mode='inline'
              reset={query.refetch}
            />
          ) : (
            replies.map(message)
          )}
        </div>
      </Body>
      {writable ? (
        <Footer>
          <form onSubmit={submit} className='flex flex-col gap-1'>
            <FormattingToolbar editor={replyEditor} className='-ms-1.5' />
            <div className='flex items-end gap-2'>
              <EditorContent
                editor={replyEditor}
                className={cn(BOX_CLASS, 'flex-1')}
              />
              <Button
                type='submit'
                disabled={!body.trim()}
                loading={send.isPending}
                icon={<Send className='size-4' />}
              >
                <Trans>Send</Trans>
              </Button>
            </div>
          </form>
          {refused ? (
            <div className='flex justify-end'>
              <Button
                type='button'
                variant='ghost'
                size='sm'
                onClick={() => reply(true)}
                disabled={!body.trim() || send.isPending}
              >
                <LockOpen className='size-4' />
                <Trans>Send unencrypted</Trans>
              </Button>
            </div>
          ) : null}
        </Footer>
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        title={plural(1, {
          1: 'Delete message?',
          one: 'Delete # message?',
          other: 'Delete # messages?',
        })}
        desc={t`This deletes the message for everyone and cannot be undone.`}
        confirmText={t`Delete`}
        icon={<Trash2 className='size-4' />}
        destructive
        handleConfirm={() => {
          if (deleting) remove.mutate({ chatId, messageIds: [deleting.id] })
        }}
        isLoading={remove.isPending}
      />
    </>
  )
}

function PageBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('min-h-0 flex-1 overflow-y-auto p-4 sm:p-6', className)}
      {...props}
    />
  )
}

function PageFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('border-t p-4', className)} {...props} />
}

// The look of the Textarea these boxes replaced, on the editor's wrapper.
const BOX_CLASS =
  'border-border focus-within:border-ring focus-within:ring-ring/50 dark:bg-input/30 min-h-10 min-w-0 rounded-md border-[length:var(--border-width)] bg-transparent px-3 py-2 shadow-xs transition-[color,box-shadow] focus-within:ring-[3px]'

/** A thread reply's edit box, with its formatting bar and buttons. */
function ThreadEditBox({
  value,
  onValueChange,
  onSave,
  onCancel,
  saving,
}: {
  value: string
  onValueChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
  saving: boolean
}) {
  const { t } = useLingui()
  const { editor } = useMessageEditor({
    value,
    onValueChange,
    onSubmit: onSave,
    onEscape: onCancel,
    ariaLabel: t`Edit`,
    autoFocus: true,
  })
  return (
    <div className='space-y-2'>
      <EditorContent editor={editor} className={BOX_CLASS} />
      <div className='flex flex-wrap items-center gap-2'>
        <FormattingToolbar editor={editor} className='-ms-1.5' />
        <div className='ms-auto flex gap-2'>
          <Button type='button' variant='ghost' size='sm' onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type='button'
            size='sm'
            disabled={!value.trim()}
            loading={saving}
            icon={<Check className='size-3' />}
            onClick={onSave}
          >
            <Trans>Save</Trans>
          </Button>
        </div>
      </div>
    </div>
  )
}

/** A message of the thread, drawn as the timeline draws one. */
function ThreadMessage({
  message,
  isSent,
  offers,
  actions,
}: {
  message: ChatMessage
  isSent: boolean
  offers: BubbleOffers
  actions: React.RefObject<BubbleActions>
}) {
  return (
    <div className='group'>
      <MessageBubble
        message={message}
        isSent={isSent}
        named
        active={false}
        entering={false}
        isSelecting={false}
        highlight=''
        current={false}
        receipt={null}
        offers={offers}
        actions={actions}
      />
    </div>
  )
}
