// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  EntityAvatar,
  Input,
  Label,
  PageHeader,
  Main,
  usePageTitle,
  getErrorMessage,
  toastAction,
  useAuthStore,
  GeneralError,
  MemberList,
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  SearchInput,
  Section,
  FieldRow,
  EditableFieldRow,
  DataChip,
  DetailSkeleton,
  naturalCompare,
} from '@mochi/web'
import {
  Loader2,
  LogOut,
  MessageCircle,
  UserMinus,
  UserPlus,
} from 'lucide-react'
import { personAssetUrl } from '@/api/person'
import {
  useChatDetailQuery,
  useChatMembersQuery,
  useCreateChatMutation,
  useRenameChatMutation,
  useLeaveChatMutation,
  useAddMemberMutation,
  useRemoveMemberMutation,
  useNewChatFriendsQuery,
} from '@/hooks/useChats'
import {
  CHAT_NAME_FORBIDDEN,
  CHAT_NAME_FORMAT,
  CHAT_NAME_MAX_LENGTH,
} from '@/features/chats/constants/limits'
import { roleLabel } from '@/features/chats/roles'
import { EncryptionSection } from '@/features/chats/components/encryption-section'
import { matrixAddress, nameMatches, xmppAddress } from '@/features/chats/utils'

export const Route = createFileRoute('/_authenticated/$chatId_/settings')({
  component: ChatSettingsPage,
})

function ChatSettingsPage() {
  const { t } = useLingui()
  const { chatId } = Route.useParams()
  const navigate = useNavigate()
  const goBackToChat = () => navigate({ to: '/$chatId', params: { chatId } })
  const { identity: currentUserIdentity } = useAuthStore()

  const {
    data: chatDetail,
    isLoading: isLoadingChat,
    error: chatDetailError,
    refetch: refetchChatDetail,
  } = useChatDetailQuery(chatId)
  const {
    data: membersData,
    isLoading: isLoadingMembers,
    error: membersError,
    refetch: refetchMembers,
  } = useChatMembersQuery(chatId)

  // MemberList sorts the rows itself.
  const members = membersData?.members ?? []

  usePageTitle(
    chatDetail?.chat.name
      ? t`${chatDetail.chat.name} settings`
      : t`Chat settings`
  )

  const [showLeaveDialog, setShowLeaveDialog] = useState(false)
  const [showAddMemberDialog, setShowAddMemberDialog] = useState(false)
  const [memberToRemove, setMemberToRemove] = useState<{
    id: string
    name: string
  } | null>(null)

  if (isLoadingChat && !chatDetail) {
    return (
      <div className='flex h-full flex-col'>
        <PageHeader
          title={t`Chat settings`}
          back={{ label: t`Back to chat`, onFallback: goBackToChat }}
        />
        <Main>
          <DetailSkeleton />
        </Main>
      </div>
    )
  }

  if (!chatDetail && !chatDetailError) {
    return (
      <>
        <PageHeader
          title={t`Chat settings`}
          back={{ label: t`Back to chat`, onFallback: goBackToChat }}
        />
        <Main>
          <EmptyState
            icon={MessageCircle}
            title={t`Chat not found`}
            description={t`This chat may have been deleted or you don't have access to it`}
          />
        </Main>
      </>
    )
  }

  return (
    <>
      <PageHeader
        title={
          chatDetail?.chat.name
            ? t`${chatDetail.chat.name} settings`
            : t`Chat settings`
        }
        back={{ label: t`Back to chat`, onFallback: goBackToChat }}
      />
      <Main className='space-y-8'>
        {chatDetailError ? (
          <Section title={t`General`}>
            <GeneralError
              error={chatDetailError}
              minimal
              mode='inline'
              reset={refetchChatDetail}
            />
          </Section>
        ) : chatDetail ? (
          <ChatNameSection chatId={chatId} name={chatDetail.chat.name} />
        ) : null}

        {chatDetail?.chat.network === 'matrix' ||
        chatDetail?.chat.network === 'xmpp' ? (
          <EncryptionSection chatId={chatId} />
        ) : null}

        <MembersSection
          members={members}
          currentUserIdentity={currentUserIdentity}
          isLoading={isLoadingMembers}
          error={membersError}
          onRetry={refetchMembers}
          // A conversation on another network keeps the people it began
          // with, who have no Mochi avatar.
          remote={Boolean(chatDetail?.chat.account)}
          onAddMember={() => setShowAddMemberDialog(true)}
          onRemoveMember={setMemberToRemove}
          onLeave={() => setShowLeaveDialog(true)}
        />

        <LeaveDialog
          open={showLeaveDialog}
          onOpenChange={setShowLeaveDialog}
          chatId={chatId}
          chatName={chatDetail?.chat.name ?? t`this chat`}
          onSuccess={() => void navigate({ to: '/' })}
        />

        <AddMemberDialog
          open={showAddMemberDialog}
          onOpenChange={setShowAddMemberDialog}
          chatId={chatId}
          existingMemberIds={members.map((m) => m.id)}
          pair={chatDetail?.chat.pair === 1 && members.length >= 2}
          currentUserIdentity={currentUserIdentity}
          onSuccess={() => void refetchMembers()}
        />

        <RemoveMemberDialog
          open={!!memberToRemove}
          onOpenChange={(open) => !open && setMemberToRemove(null)}
          chatId={chatId}
          member={memberToRemove}
          onSuccess={() => {
            setMemberToRemove(null)
            void refetchMembers()
          }}
        />
      </Main>
    </>
  )
}

function ChatNameSection({ chatId, name }: { chatId: string; name: string }) {
  const { t } = useLingui()

  const renameMutation = useRenameChatMutation()

  const validateName = (value: string): string | null => {
    if (!value.trim()) return t`Chat name is required`
    if (value.length > CHAT_NAME_MAX_LENGTH) {
      return plural(CHAT_NAME_MAX_LENGTH, {
        one: 'Name must be # character or less',
        other: 'Name must be # characters or less',
      })
    }
    // Every member's server drops a name with an invisible format character.
    if (CHAT_NAME_FORMAT.test(value)) {
      return t`The chat name cannot contain invisible formatting characters`
    }
    // The server's name pattern excludes these, so the rename would 400.
    if (CHAT_NAME_FORBIDDEN.test(value)) {
      return t`The chat name cannot contain < or >`
    }
    return null
  }

  return (
    <Section title={t`General`}>
      <EditableFieldRow
        label={t`Chat name`}
        value={name}
        onSave={async (newName) => {
          await toastAction(
            renameMutation.mutateAsync({ chatId, name: newName }),
            {
              loading: t`Renaming chat...`,
              success: t`Chat renamed`,
              error: (error) =>
                getErrorMessage(error, t`Failed to rename chat`),
            }
          )
        }}
        validate={validateName}
        emphasize
      />
      <FieldRow label={t`Chat ID`}>
        <DataChip value={chatId} truncate='middle' />
      </FieldRow>
    </Section>
  )
}

function MembersSection({
  members,
  currentUserIdentity,
  isLoading,
  error,
  onRetry,
  remote,
  onAddMember,
  onRemoveMember,
  onLeave,
}: {
  members: Array<{ id: string; name: string; role?: string }>
  currentUserIdentity: string
  isLoading: boolean
  error: unknown
  onRetry: () => void
  remote: boolean
  onAddMember: () => void
  onRemoveMember: (member: { id: string; name: string }) => void
  onLeave: () => void
}) {
  const { t } = useLingui()
  return (
    <Section
      title={t`Members`}
      action={
        !error && !isLoading && !remote ? (
          <Button size='sm' onClick={onAddMember} variant='outline'>
            <UserPlus className='me-2 size-4' />
            <Trans>Add member</Trans>
          </Button>
        ) : undefined
      }
    >
      <MemberList
        members={members.map((m) => ({ ...m, detail: roleLabel(m.role) }))}
        currentUserId={currentUserIdentity}
        avatarUrls={(id) =>
          remote && id !== currentUserIdentity
            ? { src: '' }
            : {
                src: personAssetUrl(id, 'avatar'),
                styleUrl: personAssetUrl(id, 'style'),
              }
        }
        onRemove={remote ? undefined : onRemoveMember}
        leave={{ label: t`Leave chat`, onClick: onLeave }}
        isLoading={isLoading}
        error={error}
        onRetry={onRetry}
      />
    </Section>
  )
}

function LeaveDialog({
  open,
  onOpenChange,
  chatId,
  chatName,
  onSuccess,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  chatId: string
  chatName: string
  onSuccess: () => void
}) {
  const { t } = useLingui()
  const [deleteOnLeave, setDeleteOnLeave] = useState(false)

  const leaveMutation = useLeaveChatMutation()

  const handleLeave = async () => {
    try {
      await toastAction(
        leaveMutation.mutateAsync({ chatId, delete: deleteOnLeave }),
        {
          loading: t`Leaving chat...`,
          success: t`Left chat`,
          error: (error) => getErrorMessage(error, t`Failed to leave chat`),
        }
      )
      onSuccess()
    } catch {
      // toastAction already showed error
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(isOpen) => {
        onOpenChange(isOpen)
        if (!isOpen) setDeleteOnLeave(false)
      }}
      title={t`Leave chat?`}
      desc={t`Are you sure you want to leave "${chatName}"? You can be added back by other members.`}
      confirmText={t`Leave chat`}
      icon={<LogOut className='size-4' />}
      destructive
      handleConfirm={handleLeave}
      isLoading={leaveMutation.isPending}
    >
      <div className='flex items-center space-x-2 py-4'>
        <Checkbox
          id='delete-on-leave-settings'
          checked={deleteOnLeave}
          onCheckedChange={(checked) => setDeleteOnLeave(checked === true)}
        />
        <Label
          htmlFor='delete-on-leave-settings'
          className='text-sm font-medium'
        >
          <Trans>Delete chat history</Trans>
        </Label>
      </div>
    </ConfirmDialog>
  )
}

function AddMemberDialog({
  open,
  onOpenChange,
  chatId,
  existingMemberIds,
  pair,
  currentUserIdentity,
  onSuccess,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  chatId: string
  existingMemberIds: string[]
  // A chat between two people, which takes no third member: its name is
  // each side's own label for the other. Adding someone to one starts a
  // group of the three, under a name of its own the user gives it, someone
  // from Matrix or XMPP among them by their address (#674).
  pair: boolean
  currentUserIdentity: string
  onSuccess: () => void
}) {
  const { t } = useLingui()
  const navigate = useNavigate()
  const [filter, setFilter] = useState('')
  const [joining, setJoining] = useState<{ id: string; name: string } | null>(
    null
  )
  const [groupName, setGroupName] = useState('')
  const createChatMutation = useCreateChatMutation()
  const startGroup = async () => {
    const name = groupName.trim()
    if (!joining || !name) return
    const other = existingMemberIds.find((id) => id !== currentUserIdentity)
    try {
      const created = await toastAction(
        createChatMutation.mutateAsync({
          name,
          members: [other, joining.id].filter(Boolean).join(','),
        }),
        {
          loading: t`Creating chat...`,
          success: t`Chat created`,
          error: (error) => getErrorMessage(error, t`Failed to create chat`),
        }
      )
      onOpenChange(false)
      if (created?.id) {
        void navigate({ to: '/$chatId', params: { chatId: created.id } })
      }
    } catch {
      // toastAction already showed error
    }
  }
  const {
    data: friendsData,
    isLoading: isLoadingFriends,
    error,
    refetch,
  } = useNewChatFriendsQuery({
    enabled: open,
  })

  const addMemberMutation = useAddMemberMutation()

  const availableFriends = useMemo(() => {
    if (!friendsData?.friends) return []
    const query = filter.trim().toLowerCase()
    return friendsData.friends
      .filter((f) => !existingMemberIds.includes(f.id))
      .filter((f) => nameMatches(f.name, query))
      .sort((a, b) => naturalCompare(a.name, b.name))
  }, [friendsData?.friends, existingMemberIds, filter])

  // Someone on Matrix or XMPP, by their address, joins a group through this
  // member's server, which relays them.
  const outside = useMemo(() => {
    const matrix = matrixAddress(filter)
    const xmpp = matrix ? null : xmppAddress(filter)
    const address = matrix ?? xmpp
    const id = xmpp ? 'xmpp:' + xmpp : address
    return address && id && !existingMemberIds.includes(id)
      ? { name: address }
      : null
  }, [filter, existingMemberIds])

  // Reset the search field whenever the dialog closes.
  useEffect(() => {
    if (!open) {
      setFilter('')
      setJoining(null)
      setGroupName('')
    }
  }, [open])

  const handleAddMember = async (memberId: string, memberName = memberId) => {
    if (pair) {
      setJoining({ id: memberId, name: memberName })
      return
    }
    try {
      await toastAction(
        addMemberMutation.mutateAsync({ chatId, member: memberId }),
        {
          loading: t`Adding member...`,
          success: t`Member added`,
          error: (error) => getErrorMessage(error, t`Failed to add member`),
        }
      )
      onSuccess()
      onOpenChange(false)
    } catch {
      // toastAction already showed error
    }
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className='sm:max-w-120'>
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle className='flex items-center gap-2'>
            <UserPlus className='size-5' />
            <Trans>Add member</Trans>
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        {joining ? (
          <form
            className='space-y-3'
            onSubmit={(event) => {
              event.preventDefault()
              void startGroup()
            }}
          >
            <Label htmlFor='group-name'>
              <Trans>Chat name</Trans>
            </Label>
            <Input
              id='group-name'
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
              autoFocus
            />
            <div className='flex justify-end'>
              <Button
                type='submit'
                disabled={!groupName.trim()}
                loading={createChatMutation.isPending}
                icon={<UserPlus className='size-4' />}
              >
                <Trans>Create chat</Trans>
              </Button>
            </div>
          </form>
        ) : (
        <div className='space-y-3'>
          <SearchInput
            value={filter}
            onValueChange={setFilter}
            placeholder={t`Search friends`}
            clearLabel={t`Clear search`}
          />

          <div className='max-h-72 space-y-1 overflow-y-auto px-1'>
            {outside ? (
              <button
                type='button'
                aria-label={t`Add ${outside.name} to chat`}
                className='hover:bg-hover flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors disabled:opacity-50'
                onClick={() => handleAddMember(outside.name)}
                disabled={addMemberMutation.isPending}
              >
                <EntityAvatar name={outside.name} size='lg' />
                <span className='min-w-0 flex-1 truncate text-sm font-medium'>
                  {outside.name}
                </span>
              </button>
            ) : isLoadingFriends ? (
              <div className='flex items-center justify-center py-8'>
                <Loader2 className='text-muted-foreground size-6 animate-spin' />
              </div>
            ) : error ? (
              <GeneralError
                error={error}
                minimal
                mode='inline'
                reset={refetch}
              />
            ) : availableFriends.length === 0 ? (
              <EmptyState
                icon={UserPlus}
                title={
                  filter.trim() ? t`No friends found` : t`No friends available`
                }
                description={
                  filter.trim()
                    ? t`Try a different search term`
                    : t`All your friends are already in this chat`
                }
              />
            ) : (
              <div className='space-y-1'>
                <p className='text-muted-foreground px-2 pt-1 pb-0.5 text-xs font-medium tracking-wide uppercase'>
                  <Trans>Friends</Trans>
                </p>
                {availableFriends.map((friend) => (
                  <button
                    key={friend.id}
                    type='button'
                    aria-label={t`Add ${friend.name} to chat`}
                    className='hover:bg-hover flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors disabled:opacity-50'
                    onClick={() => handleAddMember(friend.id, friend.name)}
                    disabled={addMemberMutation.isPending}
                  >
                    <EntityAvatar
                      src={personAssetUrl(friend.id, 'avatar')}
                      styleUrl={personAssetUrl(friend.id, 'style')}
                      name={friend.name}
                      size='lg'
                    />
                    <span className='min-w-0 flex-1 truncate text-sm font-medium'>
                      {friend.name}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        )}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function RemoveMemberDialog({
  open,
  onOpenChange,
  chatId,
  member,
  onSuccess,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  chatId: string
  member: { id: string; name: string } | null
  onSuccess: () => void
}) {
  const { t } = useLingui()
  const removeMemberMutation = useRemoveMemberMutation()

  const handleRemove = async () => {
    if (!member) return
    try {
      await toastAction(
        removeMemberMutation.mutateAsync({ chatId, member: member.id }),
        {
          loading: t`Removing member...`,
          success: t`Member removed`,
          error: (error) => getErrorMessage(error, t`Failed to remove member`),
        }
      )
      onSuccess()
    } catch {
      // toastAction already showed error
    }
  }

  // Same shape as the feeds and forums removal: the title names the person and
  // the one sentence says what changes for them. Nothing they wrote is deleted
  // (action_member_remove drops the member row and stops replay).
  const name = member?.name ?? ''
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t`Remove ${name}?`}
      desc={t`They stop receiving new messages in this chat.`}
      confirmText={t`Remove`}
      icon={<UserMinus className='size-4' />}
      destructive
      handleConfirm={handleRemove}
      isLoading={removeMemberMutation.isPending}
    />
  )
}
