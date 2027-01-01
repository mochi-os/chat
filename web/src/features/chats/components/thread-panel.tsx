// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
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
  getErrorMessage,
  getSendAttachmentErrorMessage,
  mintId,
  shellClipboardWrite,
  toast,
  useFormat,
  useUploadProgress,
} from '@mochi/web'
import { EditorContent } from '@tiptap/react'
import {
  Check,
  ExternalLink,
  Link as LinkIcon,
  MoreHorizontal,
  Trash2,
} from 'lucide-react'
import { chatsApi, type ChatMessage } from '@/api/chats'
import { useReactToMessageMutation } from '@/hooks/use-message-reactions'
import {
  chatKeys,
  patchThreadMessages,
  rosterRefused,
  useDeleteMessagesMutation,
  useEditMessageMutation,
  useThreadMessagesQuery,
} from '@/hooks/useChats'
import {
  CAPTIONS_MAX,
  MESSAGE_MAX_LENGTH,
  messageLength,
} from '../constants/limits'
import { editable } from '../editor/markdown'
import { useMessageEditor } from '../editor/use-message-editor'
import {
  attachmentCaptions,
  usePendingAttachments,
} from '../hooks/use-pending-attachments'
import {
  type PendingAttachment,
  editRefusal,
  refusesEncryption,
  revokePendingAttachmentPreview,
  sameMessage,
  sendRefusal,
  tooLong,
} from '../utils'
import { checkIsAtBottom, pinToBottom } from '../utils/scroll'
import { ChatInput } from './chat-input'
import { FormattingToolbar } from './formatting-toolbar'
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
  // The page's own forward dialog, as the main timeline uses.
  onForward?: (message: ChatMessage) => void
  // Beside the conversation instead of over it, on a wide screen.
  docked?: boolean
}

/** A reply as it is sent, under the id it keeps when it is sent again. */
interface Reply {
  id: string
  draft: string
  files: PendingAttachment[]
  unencrypted: boolean
}

/**
 * By thread (threadKey), the reply last sent from its box, until the server
 * says it has it or the box is emptied: one still here when the next is sent
 * failed.
 */
export type UnansweredReplies = Map<string, Reply>

const threadKey = (chatId: string, rootId: string) => `${chatId}/${rootId}`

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
  const unanswered = useRef<UnansweredReplies>(new Map())
  const thread = root ? threadKey(chatId, root.id) : ''
  const draft = drafts[thread] ?? ''
  const setDraft: Dispatch<SetStateAction<string>> = (update) =>
    setDrafts((prev) => {
      const current = prev[thread] ?? ''
      const next = typeof update === 'function' ? update(current) : update
      if (current === next) return prev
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
          key={thread}
          layout='panel'
          chatId={chatId}
          rootId={root.id}
          root={root}
          currentUserIdentity={currentUserIdentity}
          canWrite={canWrite}
          onForward={onForward}
          draft={draft}
          onDraftChange={setDraft}
          unanswered={unanswered}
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
          asChild
          onSelect={(event) => {
            // Keep the menu mounted until the browser follows the link.
            event.preventDefault()
            window.setTimeout(onOpened, 0)
          }}
        >
          <a href={url()} target='_blank' rel='noopener noreferrer'>
            <ExternalLink className='me-2 size-4' />
            <Trans>Open in new window</Trans>
          </a>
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
  // A send can finish after the draft has changed or its thread has closed.
  draft: string
  onDraftChange: Dispatch<SetStateAction<string>>
  // Held beside the draft, for as long as it is.
  unanswered: RefObject<UnansweredReplies>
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
  unanswered,
}: ThreadViewProps) {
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

  // No reply goes under a deleted message, though its thread stays to read,
  // nor under one the conversation does not hold (null): the server refuses
  // both.
  const writable = canWrite && root !== null && !root?.deleted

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
      setEdited(editable(message))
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
  // Judged as the timeline's editor judges: the text the message already has
  // is no edit, and saving it closes the editor.
  const editingStart = useMemo(
    () => (editing ? editable(editing) : ''),
    [editing]
  )
  const editRefused = editing
    ? editRefusal(edited, editingStart, MESSAGE_MAX_LENGTH)
    : 'empty'
  const save = () => {
    if (!editing || edit.isPending) return
    if (editRefused === 'unchanged') {
      setEditing(null)
      return
    }
    // The main composer's rule: the server counts the body in code points.
    if (editRefused === 'length') {
      const text = edited.trim()
      toast.error(
        tooLong(messageLength(text) - MESSAGE_MAX_LENGTH, formatNumber)
      )
      return
    }
    if (editRefused) return
    edit.mutate({ chatId, messageId: editing.id, body: edited.trim() })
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
        disabled={editRefused !== null}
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

  // The thread's files, audio and voice notes, offered as the main
  // composer offers them. They belong to this view, so switching threads
  // drops them, as switching conversations does on the main page.
  const {
    pendingAttachments,
    setPendingAttachments,
    onAttachmentSelection,
    onAudioAttachmentSelection,
    onAddVoiceNote,
    onRemoveAttachment,
    onReorderAttachments,
  } = usePendingAttachments()
  const held = useRef(pendingAttachments)
  held.current = pendingAttachments
  useEffect(
    () => () => held.current.forEach(revokePendingAttachmentPreview),
    []
  )
  const { progress: sendProgress, upload } = useUploadProgress()
  const sendErrors = {
    fallback: t`Failed to send message`,
    tooLargeForServer: t`Attachments are too large to upload. Remove or shrink files and try again.`,
    networkMaybeTooLarge: t`Message could not be sent. Attachments may be too large, or your connection failed. Try smaller files.`,
  }

  // Each view is keyed by its thread. The request and eventual cache refresh
  // keep that thread even if the view is closed before the reply arrives.
  const thread = threadKey(chatId, rootId)
  const sendKey = [...chatKeys.thread(chatId, rootId), 'send']
  const sending = useIsMutating({ mutationKey: sendKey, exact: true }) > 0
  const send = useMutation({
    mutationKey: sendKey,
    mutationFn: ({ id, draft, files, unencrypted }: Reply) => {
      const request = {
        id,
        body: draft.trim(),
        thread: rootId,
        unencrypted,
      }
      if (files.length === 0) return chatsApi.sendMessage(chatId, request)
      // Files ride a multipart upload, whose progress the composer shows.
      const attachments = files.map((a) => a.file)
      return upload(
        (onProgress) =>
          chatsApi.sendMessage(
            chatId,
            { ...request, attachments, captions: attachmentCaptions(files) },
            onProgress
          ),
        { sizes: attachments.map((file) => file.size) }
      )
    },
    onSuccess: (data, { draft, files }) => {
      unanswered.current.delete(thread)
      onDraftChange((current) => (current === draft ? '' : current))
      // Only the files that went leave the composer: any added while they
      // uploaded stay for the next reply.
      const sent = new Set(files.map((a) => a.id))
      setPendingAttachments((current) => current.filter((a) => !sent.has(a.id)))
      files.forEach(revokePendingAttachmentPreview)
      window.setTimeout(() => {
        const delivered = queryClient
          .getQueryData<{ pages: { messages: ChatMessage[] }[] }>(
            chatKeys.thread(chatId, rootId)
          )
          ?.pages.some((page) => page.messages.some((m) => m.id === data.id))
        if (!delivered) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.thread(chatId, rootId),
          })
        }
      }, SOCKET_DELIVERY_GRACE)
    },
    onError: (error, { files }) => {
      rosterRefused(queryClient, chatId, error)
      toast.error(
        getSendAttachmentErrorMessage(error, sendErrors, files.length)
      )
    },
  })

  // Consent applies to the text that was refused in this thread.
  const refused =
    refusesEncryption(send.error) &&
    send.variables?.unencrypted === false &&
    send.variables.draft.trim() === body.trim()
  const refusal = sendRefusal(
    body,
    pendingAttachments.length,
    MESSAGE_MAX_LENGTH
  )
  const reply = (unencrypted: boolean) => {
    if (refusal === 'empty' || sending || (unencrypted && !refused)) return
    // The main composer's rule: the server counts the body in code points.
    if (refusal === 'length') {
      toast.error(
        tooLong(messageLength(body) - MESSAGE_MAX_LENGTH, formatNumber)
      )
      return
    }
    // The server refuses the whole message past this, so say so before the
    // files go up rather than after.
    if (pendingAttachments.length > CAPTIONS_MAX) {
      toast.error(
        plural(CAPTIONS_MAX, {
          one: 'You can attach at most # file to a message',
          other: 'You can attach at most # files to a message',
        })
      )
      return
    }
    // The reply whose send failed, sent again unchanged, keeps its id.
    const last = unanswered.current.get(thread)
    const again =
      last &&
      sameMessage(
        { body: last.draft, attachments: last.files },
        { body, attachments: pendingAttachments }
      )
    const next = {
      id: again ? last.id : mintId(),
      draft: body,
      files: pendingAttachments,
      unencrypted,
    }
    unanswered.current.set(thread, next)
    send.mutate(next)
  }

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
          {query.error ? (
            // Above the replies held, which stay when a refresh or an earlier
            // page fails.
            <GeneralError
              error={query.error}
              minimal
              mode='inline'
              reset={
                query.isFetchNextPageError
                  ? () => void query.fetchNextPage()
                  : query.refetch
              }
            />
          ) : query.hasNextPage ? (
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
          ) : (
            replies.map(message)
          )}
        </div>
      </Body>
      {writable ? (
        <Footer>
          <ChatInput
            newMessage={body}
            setNewMessage={(text) => {
              // Emptied, the box forgets the reply sent from it: the next is
              // a new one, though it read the same.
              if (!text.trim() && pendingAttachments.length === 0)
                unanswered.current.delete(thread)
              onDraftChange(text)
            }}
            selectedMentions={NO_MENTIONS}
            onMentionsChange={ignoreMentions}
            onSendMessage={() => reply(false)}
            isSending={sending}
            sendProgress={sendProgress}
            // Shown while it sends, as a spinner, since the reply stays in the
            // box until the server has it.
            isSendDisabled={refusal !== null}
            pendingAttachments={pendingAttachments}
            onRemoveAttachment={onRemoveAttachment}
            onReorderAttachments={onReorderAttachments}
            onAttachmentSelection={onAttachmentSelection}
            onAudioAttachmentSelection={onAudioAttachmentSelection}
            onAddVoiceNote={onAddVoiceNote}
            sendMessageErrorMessage={null}
            onSendUnencrypted={refused ? () => reply(true) : undefined}
            ariaLabel={t`Reply in thread`}
            placeholder={t`Type your reply`}
          />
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

// A thread offers no mentions; the composer takes them as the timeline's does.
const NO_MENTIONS: never[] = []
const ignoreMentions = () => {}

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
  disabled,
}: {
  value: string
  onValueChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
  saving: boolean
  // Nothing to save: empty, unchanged or over the limit.
  disabled: boolean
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
            disabled={disabled}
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
    // The user's own on the right and everyone else's on the left, as the
    // timeline places them; only others' carry a name.
    <div
      className={cn(
        'group flex w-full min-w-0',
        isSent ? 'justify-end' : 'justify-start'
      )}
    >
      <MessageBubble
        message={message}
        isSent={isSent}
        named={!isSent}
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
