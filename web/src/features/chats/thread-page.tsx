// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useRef, useState } from 'react'
import { Trans, useLingui } from '@lingui/react/macro'
import { AuthenticatedLayout, useAuthStore, usePageTitle } from '@mochi/web'
import { chatActive } from '@/api/types/chats'
import { useChatWebsocket } from '@/hooks/useChatWebsocket'
import { useChatDetailQuery, useThreadMessagesQuery } from '@/hooks/useChats'
import { ForwardDialog } from './components/forward-dialog'
import { ThreadView, type UnansweredReplies } from './components/thread-panel'

interface ThreadPageProps {
  chatId: string
  messageId: string
}

/**
 * A thread on its own page, as the thread panel's "Open in new window" opens
 * it: the user keeps the conversation in one window and the thread in this
 * one. It has the panel's replies and reply box, and the conversation's own
 * forward.
 */
export function ThreadPage({ chatId, messageId }: ThreadPageProps) {
  const { t } = useLingui()
  const { identity } = useAuthStore()
  const detail = useChatDetailQuery(chatId)
  const chat = detail.data?.chat
  // The thread's first page carries its root, null where the conversation
  // does not hold it; the view reads the same query for the replies.
  const thread = useThreadMessagesQuery(chatId, messageId)
  const root = thread.data
    ? (thread.data.pages[0]?.root ?? null)
    : thread.isError
      ? null
      : undefined
  const [draft, setDraft] = useState('')
  const unanswered = useRef<UnansweredReplies>(new Map())
  const [forwardIds, setForwardIds] = useState<string[] | null>(null)

  usePageTitle(chat?.name ? t`Thread in ${chat.name}` : t`Thread`)

  // Live replies, edits and reactions, as on the conversation's page.
  useChatWebsocket(chat?.id, chat?.key, identity)

  // The app's own layout with no sidebar, as home has: it tells the shell to
  // lay its menu across the top and pads the page clear of it, and puts in
  // the shell's link and clipboard handling. The thread sits in a reading
  // column, so a full-width window does not stretch it.
  return (
    <AuthenticatedLayout>
      <div className='bg-background flex h-full flex-col'>
        <header className='mx-auto flex w-full max-w-3xl shrink-0 items-baseline gap-2 border-b px-4 py-3 sm:px-6'>
          <h1 className='text-lg font-semibold'>
            <Trans>Thread</Trans>
          </h1>
          {chat?.name ? (
            <span className='text-muted-foreground min-w-0 truncate text-sm'>
              {chat.name}
            </span>
          ) : null}
        </header>
        <div className='mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col'>
          <ThreadView
            layout='page'
            chatId={chatId}
            rootId={messageId}
            root={root}
            currentUserIdentity={identity ?? ''}
            canWrite={chat ? chatActive(chat) : false}
            onForward={(message) => setForwardIds([message.id])}
            draft={draft}
            onDraftChange={setDraft}
            unanswered={unanswered}
          />
        </div>
      </div>
      <ForwardDialog
        open={forwardIds !== null}
        onOpenChange={(open) => {
          if (!open) setForwardIds(null)
        }}
        sourceChatId={chatId}
        messageIds={forwardIds ?? []}
        onForwarded={() => setForwardIds(null)}
      />
    </AuthenticatedLayout>
  )
}
