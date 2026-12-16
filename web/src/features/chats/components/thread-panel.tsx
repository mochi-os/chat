// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  Button,
  ConfirmDialog,
  GeneralError,
  SidePanel,
  SidePanelBody,
  SidePanelFooter,
  SidePanelHeader,
  SidePanelTitle,
  Skeleton,
  Textarea,
  getErrorMessage,
  isComposing,
  toast,
} from '@mochi/web'
import { Check, LockOpen, Send, Trash2 } from 'lucide-react'
import { chatsApi, type ChatMessage } from '@/api/chats'
import {
  chatKeys,
  rosterRefused,
  useDeleteMessagesMutation,
  useEditMessageMutation,
  useThreadMessagesQuery,
} from '@/hooks/useChats'
import { MESSAGE_MAX_LENGTH } from '../constants/limits'
import { editRefusal, refusesEncryption } from '../utils'
import {
  MessageBubble,
  type BubbleActions,
  type BubbleOffers,
} from './message-bubble'

// How long the websocket gets to bring the user's own reply before the
// thread is fetched again, as the main timeline's send path waits.
const SOCKET_DELIVERY_GRACE = 1500

interface ThreadPanelProps {
  chatId: string
  // The message the thread is under; null while no thread is open.
  root: ChatMessage | null
  currentUserIdentity: string
  canWrite: boolean
  onClose: () => void
}

/**
 * A message's thread: the message, its replies, and a reply box. Each thread
 * opened starts afresh, its draft, editor and send: what was written or
 * refused under one is not another's, in this chat or the next. Closing keeps
 * them, so the panel closes as it was and the same thread reopens with its
 * draft.
 */
export function ThreadPanel(props: ThreadPanelProps) {
  const [scope, setScope] = useState(props.root?.id ?? '')
  if (props.root && props.root.id !== scope) setScope(props.root.id)
  return <ThreadPanelScoped key={props.root?.id ?? scope} {...props} />
}

function ThreadPanelScoped({
  chatId,
  root,
  currentUserIdentity,
  canWrite,
  onClose,
}: ThreadPanelProps) {
  const { t } = useLingui()
  const queryClient = useQueryClient()
  const query = useThreadMessagesQuery(chatId, root?.id)
  const replies = useMemo(
    () => [...(query.data?.pages ?? [])].reverse().flatMap((p) => p.messages),
    [query.data?.pages]
  )
  const [body, setBody] = useState('')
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
  const actions = useRef<BubbleActions>({})
  actions.current = {
    onStartEdit: (message) => {
      setEditing(message)
      setEdited(message.body ?? '')
    },
    onDelete: (message) => setDeleting(message),
  }
  // A conversation the user may still write to offers their own messages'
  // edit and delete; nothing else of the timeline's is offered here.
  const offers: BubbleOffers = useMemo(
    () => ({
      reply: false,
      thread: false,
      react: false,
      quote: false,
      forward: false,
      remove: canWrite,
      select: false,
    }),
    [canWrite]
  )
  // Judged as the timeline's editor judges: the text the message already has
  // is no edit, and saving it closes the editor.
  const refusal = editing
    ? editRefusal(edited, editing.body, MESSAGE_MAX_LENGTH)
    : 'empty'
  const save = () => {
    if (!editing || edit.isPending) return
    if (refusal === 'unchanged') {
      setEditing(null)
      return
    }
    if (refusal) return
    edit.mutate({ chatId, messageId: editing.id, body: edited.trim() })
  }
  const message = (item: ChatMessage) =>
    editing?.id === item.id ? (
      <div key={item.id} className='space-y-2'>
        <Textarea
          aria-label={t`Edit`}
          className='max-h-40 min-h-10 resize-none'
          value={edited}
          onChange={(event) => setEdited(event.target.value)}
          onKeyDown={(event) => {
            if (isComposing(event)) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              save()
            } else if (event.key === 'Escape') {
              setEditing(null)
            }
          }}
        />
        <div className='flex justify-end gap-2'>
          <Button variant='outline' size='sm' onClick={() => setEditing(null)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            size='sm'
            onClick={save}
            disabled={refusal !== null}
            loading={edit.isPending}
            icon={<Check className='size-4' />}
          >
            <Trans>Save</Trans>
          </Button>
        </div>
      </div>
    ) : (
      <ThreadMessage
        key={item.id}
        message={item}
        isSent={item.member === currentUserIdentity}
        offers={offers}
        actions={actions}
      />
    )

  const send = useMutation({
    mutationFn: ({ text, unencrypted }: { text: string; unencrypted: boolean }) =>
      chatsApi.sendMessage(chatId, {
        body: text,
        thread: root!.id,
        unencrypted,
      }),
    onSuccess: (data) => {
      setBody('')
      window.setTimeout(() => {
        const delivered = queryClient
          .getQueryData<{ pages: { messages: ChatMessage[] }[] }>(
            chatKeys.thread(chatId, root!.id)
          )
          ?.pages.some((page) => page.messages.some((m) => m.id === data.id))
        if (!delivered) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.thread(chatId, root!.id),
          })
        }
      }, SOCKET_DELIVERY_GRACE)
    },
    onError: (error) => {
      rosterRefused(queryClient, chatId, error)
      toast.error(getErrorMessage(error, t`Failed to send message`))
    },
  })

  // The reply goes unencrypted only by the user's choice, after the send
  // refused it for want of encryption.
  const reply = (unencrypted: boolean) => {
    const text = body.trim()
    if (!text || send.isPending) return
    send.mutate({ text, unencrypted })
  }
  const refused = refusesEncryption(send.error)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    reply(false)
  }

  return (
    <SidePanel
      open={Boolean(root)}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      size='md'
      dismissOnOutsideClick={!body.trim()}
    >
      <SidePanelHeader>
        <SidePanelTitle>
          <Trans>Thread</Trans>
        </SidePanelTitle>
      </SidePanelHeader>
      <SidePanelBody className='space-y-4'>
        {root ? message(root) : null}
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
      </SidePanelBody>
      {writable ? (
        <SidePanelFooter>
          <form onSubmit={submit} className='flex items-end gap-2'>
            <Textarea
              aria-label={t`Reply in thread`}
              className='max-h-40 min-h-10 flex-1 resize-none'
              rows={1}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={(event) => {
                // An Enter an input method is composing with confirms its
                // candidate, and sends nothing.
                if (isComposing(event)) return
                if (event.key === 'Enter' && !event.shiftKey) submit(event)
              }}
            />
            <Button
              type='submit'
              disabled={!body.trim()}
              loading={send.isPending}
              icon={<Send className='size-4' />}
            >
              <Trans>Send</Trans>
            </Button>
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
        </SidePanelFooter>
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
    </SidePanel>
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
