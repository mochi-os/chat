// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  Button,
  Input,
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  extractStatus,
  getErrorMessage,
  toast,
  toastAction,
  Skeleton,
  PersonPicker,
  GeneralError,
  NetworkSetup,
  providerName,
  shellNavigateExternal,
  type Person,
  naturalCompare,
  useFormat,
} from '@mochi/web'
import { MessageCircle, UserPlus } from 'lucide-react'
import { chatsApi } from '@/api/chats'
import type { ChatAccount, ChatNetwork } from '@/api/types/chats'
import {
  useSidebarContext,
  type NewChatProposal,
} from '@/context/sidebar-context'
import { useNewChatFriendsQuery, useCreateChatMutation } from '@/hooks/useChats'
import { personAsset } from '../addresses'
import {
  CHAT_NAME_FORBIDDEN,
  CHAT_NAME_FORMAT,
  CHAT_NAME_MAX_LENGTH,
  CREATE_NON_FRIENDS_MAX,
} from '../constants/limits'
import { proposed } from '../hooks/use-chat-link'

// The networks a linked account is on, by the names they go by: brand and
// protocol names, the same in every language.
const NETWORK_NAMES: Partial<Record<ChatNetwork, string>> = {
  xmpp: 'XMPP',
  matrix: 'Matrix',
  // eslint-disable-next-line lingui/no-unlocalized-strings -- a network's name
  mastodon: 'Mastodon',
}

// The form of an address on each network.
const ADDRESS_FORMS: Record<ChatNetwork, string> = {
  fediverse: '@name@server.example',
  mastodon: '@name@server.example',
  xmpp: 'name@server.example',
  matrix: '@name:server.example',
}

// The networks the server offers that none of the user's accounts is on: a
// linked Mastodon account is on the fediverse, as a hosted one is.
export function unset(offered: string[], accounts: ChatAccount[]): string[] {
  return offered.filter(
    (network) =>
      !accounts.some(
        (account) =>
          (account.network === 'mastodon' ? 'fediverse' : account.network) ===
          network
      )
  )
}

// A create refused by a member's chat policy (403), which admits only their
// friends, so a friend request is the way in. It names the one person picked
// who is not a friend - a friend may always be chatted with - and no one
// where several were, as the refusal does not say which.
// eslint-disable-next-line react-refresh/only-export-components
export function refusal(
  error: unknown,
  strangers: string[]
): { person: string | null } | null {
  if (extractStatus(error) !== 403) return null
  return { person: strangers.length === 1 ? strangers[0] : null }
}

// The person's page in People, where a friend request is one tap.
// eslint-disable-next-line react-refresh/only-export-components
export function friendRequest(person: string): string {
  return `/people/${encodeURIComponent(person)}`
}

export function NewChat() {
  const { t } = useLingui()
  const { formatNumber } = useFormat()
  const navigate = useNavigate()
  const {
    newChatDialogOpen: open,
    closeNewChatDialog,
    newChatChosen,
    newChatProposal: proposal,
  } = useSidebarContext()
  const onOpenChange = (isOpen: boolean) => {
    if (!isOpen) closeNewChatDialog()
  }
  const [selectedFriends, setSelectedFriends] = useState<string[]>([])
  const [chatName, setChatName] = useState('')
  /** Progress while adding the members that did not fit in the create. */
  const [addingRemainder, setAddingRemainder] = useState<{
    done: number
    total: number
  } | null>(null)
  const [friendsPickerOpen, setFriendsPickerOpen] = useState(false)
  // A conversation on one of the user's accounts on another network, with
  // people there by their addresses; '' for Mochi.
  const [account, setAccount] = useState('')
  // A network chosen that the user has no account on yet, set up from here.
  const [setup, setSetup] = useState<string | null>(null)
  const [addresses, setAddresses] = useState('')
  // A create the member's chat policy refused, shown in place of the form.
  const [refused, setRefused] = useState<{
    person: string | null
    message: string
  } | null>(null)

  // The chat the dialog ends on opens once its opener has had what it wants
  // of it.
  const openChat = async (chatId: string) => {
    await newChatChosen(chatId)
    void navigate({ to: '/$chatId', params: { chatId } })
  }

  const handleOpenChat = (chatId: string) => {
    onOpenChange(false)
    void openChat(chatId)
  }

  const { data, isLoading, error, refetch } = useNewChatFriendsQuery({
    enabled: open,
  })

  const createChatMutation = useCreateChatMutation()

  const accounts = data?.accounts ?? []
  const missing = unset(data?.offered ?? [], accounts)
  const network = accounts.find((option) => option.id === account)?.network
  const addressList = addresses
    .split(/[\s,]+/)
    .map((address) => address.trim())
    .filter(Boolean)

  const handleCreateRemote = async () => {
    try {
      const result = await toastAction(
        createChatMutation.mutateAsync({
          account,
          members: addressList.join(','),
          name: chatName.trim(),
        }),
        {
          loading: t`Creating chat...`,
          success: t`Chat ready`,
          error: (error) => getErrorMessage(error, t`Failed to create chat`),
        }
      )
      onOpenChange(false)
      if (result.id) void openChat(result.id)
    } catch {
      // toastAction already showed error
    }
  }

  const friends = useMemo(() => data?.friends ?? [], [data?.friends])

  const myName = data?.name

  // Convert friends to Person format for PersonPicker
  const friendsAsPeople: Person[] = useMemo(
    () => friends.map((f) => ({ id: f.id, name: f.name })),
    [friends]
  )

  // Directory search for the picker: non-friends may be addressed too - the
  // sender-side probe at create refuses anyone whose policy does not
  // allow it. Names of picked directory people are kept for the chat-name
  // autofill (the picker resolves its own display names internally).
  const directoryNames = useRef(new Map<string, string>())
  // Their fingerprints, for the short address of their page in People.
  const directoryFingerprints = useRef(new Map<string, string>())
  const searchDirectory = useCallback(
    async (query: string): Promise<Person[]> => {
      try {
        const response = await chatsApi.personSearch(query)
        const results = response.results ?? []
        for (const person of results) {
          directoryNames.current.set(person.id, person.name)
          if (person.fingerprint)
            directoryFingerprints.current.set(person.id, person.fingerprint)
        }
        return results.map((person) => ({ id: person.id, name: person.name }))
      } catch (error) {
        // Returning an empty list on failure is indistinguishable from "nobody
        // by that name", which is what the user would otherwise conclude.
        toast.error(getErrorMessage(error, t`Directory search failed`))
        return []
      }
    },
    [t]
  )

  const memberName = useCallback(
    (id: string) =>
      friends.find((f) => f.id === id)?.name ?? directoryNames.current.get(id),
    [friends]
  )

  // Check if any selected friends have existing chats
  const existingChats = useMemo(() => {
    return selectedFriends
      .map((id) => friends.find((f) => f.id === id))
      .filter((f) => f?.chat)
      .map((f) => ({
        id: f!.id,
        name: f!.name,
        chat: f!.chat!,
      }))
  }, [selectedFriends, friends])

  // Auto-fill chat name based on selected friends (alphabetical order)
  useEffect(() => {
    if (selectedFriends.length === 0) {
      setChatName('')
      return
    }

    const selectedNames = selectedFriends
      .map((id) => memberName(id))
      .filter(Boolean) as string[]

    if (selectedFriends.length === 1) {
      setChatName((selectedNames[0] || '').slice(0, CHAT_NAME_MAX_LENGTH))
    } else {
      const allNames = myName ? [...selectedNames, myName] : selectedNames
      allNames.sort((a, b) => naturalCompare(a, b))
      // A large group's joined names run past the server's limit on their own,
      // so the autofill must not produce a name it would then reject.
      setChatName(allNames.join(', ').slice(0, CHAT_NAME_MAX_LENGTH))
    }
  }, [selectedFriends, friends, myName, memberName])

  const handleFriendsChange = (value: string | string[]) => {
    setSelectedFriends(value as string[])
  }

  const trimmedChatName = chatName.trim()
  const isChatNameValid = Boolean(trimmedChatName)
  const hasExistingDirectChat =
    selectedFriends.length === 1 && existingChats.length === 1
  const canSubmit = account
    ? addressList.length > 0 && (addressList.length === 1 || isChatNameValid)
    : selectedFriends.length > 0 && isChatNameValid && !hasExistingDirectChat

  const handleCreateChat = async () => {
    if (selectedFriends.length === 0) {
      toast.error(t`Please select at least one person`)
      return
    }

    if (hasExistingDirectChat) {
      toast.error(t`You already have a chat with this friend`)
      return
    }

    if (!trimmedChatName) {
      toast.error(t`Please provide a chat name`)
      return
    }

    if (trimmedChatName.length > CHAT_NAME_MAX_LENGTH) {
      toast.error(
        plural(CHAT_NAME_MAX_LENGTH, {
          one: 'The chat name can be at most # character',
          other: 'The chat name can be at most # characters',
        })
      )
      return
    }

    // Every member's server drops a name with an invisible format character
    // (CHAT_NAME_FORMAT), so it is refused here, where the creator sees why.
    if (CHAT_NAME_FORMAT.test(trimmedChatName)) {
      toast.error(
        t`The chat name cannot contain invisible formatting characters`
      )
      return
    }

    if (CHAT_NAME_FORBIDDEN.test(trimmedChatName)) {
      toast.error(t`The chat name cannot contain < or >`)
      return
    }

    // Only non-friends cost the server a probe, and it stops after
    // CREATE_NON_FRIENDS_MAX of them. Put the friends and the first batch of
    // non-friends in the create, then add the remainder one at a time - each
    // of those is its own bounded request.
    const friendIds = new Set(friends.map((f) => f.id))
    const withFriends = selectedFriends.filter((id) => friendIds.has(id))
    const strangers = selectedFriends.filter((id) => !friendIds.has(id))
    const firstBatch = strangers.slice(0, CREATE_NON_FRIENDS_MAX)
    const remainder = strangers.slice(CREATE_NON_FRIENDS_MAX)

    try {
      const data = await toastAction(
        createChatMutation.mutateAsync({
          members: [...withFriends, ...firstBatch].join(','),
          name: trimmedChatName,
        }),
        {
          loading: t`Creating chat...`,
          success: (result) => (result.id ? t`Chat ready` : t`Chat created`),
          // A refusal has its own view rather than a toast.
          error: (error) =>
            refusal(error, firstBatch)
              ? false
              : getErrorMessage(error, t`Failed to create chat`),
        }
      )

      if (remainder.length > 0 && data.id) {
        setAddingRemainder({ done: 0, total: remainder.length })
        let added = 0
        const refused: string[] = []
        for (const memberId of remainder) {
          try {
            await chatsApi.addMember(data.id, { member: memberId })
            added += 1
          } catch {
            // Individually, not fatally: someone whose policy refuses us or
            // whose server is unreachable should not stop the rest.
            refused.push(memberId)
          }
          setAddingRemainder({
            done: added + refused.length,
            total: remainder.length,
          })
        }
        setAddingRemainder(null)
        if (refused.length > 0) {
          const total = remainder.length
          const failed = refused.length
          const count = formatNumber(added)
          toast.warning(
            t`${plural(total, {
              one: `Added ${count} of # remaining person`,
              other: `Added ${count} of # remaining people`,
            })}; ${plural(failed, {
              one: '# could not be added',
              other: '# could not be added',
            })}`
          )
        }
      }

      onOpenChange(false)
      if (data.id) void openChat(data.id)
    } catch (error) {
      // toastAction showed anything but a refusal.
      const found = refusal(error, firstBatch)
      if (found) {
        const name = found.person ? memberName(found.person) : undefined
        setRefused({
          person: found.person,
          message: name
            ? t`${name} only accepts chats from friends.`
            : getErrorMessage(error, t`Failed to create chat`),
        })
      }
    }
  }

  // Reset state when dialog closes
  useEffect(() => {
    if (!open) {
      setSelectedFriends([])
      setChatName('')
      setFriendsPickerOpen(false)
      setAccount('')
      setSetup(null)
      setAddresses('')
      setRefused(null)
    }
  }, [open])

  // A link's proposal fills the form in once, after the name autofill has run
  // over the loaded friends; the chat is made only by Create chat.
  const filled = useRef<NewChatProposal | null>(null)
  useEffect(() => {
    if (!open || !proposal || !data || filled.current === proposal) return
    filled.current = proposal
    const fill = proposed(proposal, data)
    if (!fill) return
    if ('chat' in fill) {
      closeNewChatDialog()
      void navigate({ to: '/$chatId', params: { chatId: fill.chat } })
    } else if ('friend' in fill) {
      setSelectedFriends([fill.friend])
    } else {
      setAccount(fill.account)
      setAddresses(fill.address)
      setChatName(fill.name.slice(0, CHAT_NAME_MAX_LENGTH))
    }
  }, [open, proposal, data, closeNewChatDialog, navigate])

  // Auto-open friends picker when dialog opens and friends are loaded, unless
  // a link filled the form in.
  useEffect(() => {
    if (open && !isLoading && !proposal) {
      // Small delay to ensure dialog is rendered
      const timer = setTimeout(() => setFriendsPickerOpen(true), 50)
      return () => clearTimeout(timer)
    }
  }, [open, isLoading, friends.length, proposal])

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      shouldCloseOnInteractOutside={false}
    >
      <ResponsiveDialogContent className='sm:max-w-[520px]'>
        {refused ? (
          <>
            <ResponsiveDialogHeader className='text-start'>
              <ResponsiveDialogTitle>
                <Trans>Chat refused</Trans>
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {refused.message}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>
            <ResponsiveDialogFooter className='gap-2'>
              <Button variant='outline' onClick={() => setRefused(null)}>
                <Trans>Back</Trans>
              </Button>
              {refused.person ? (
                <Button
                  icon={<UserPlus className='size-4' />}
                  onClick={() => {
                    const person = refused.person as string
                    onOpenChange(false)
                    shellNavigateExternal(
                      friendRequest(
                        directoryFingerprints.current.get(person) ?? person
                      )
                    )
                  }}
                >
                  <Trans>Send friend request</Trans>
                </Button>
              ) : null}
            </ResponsiveDialogFooter>
          </>
        ) : (
          <>
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle className='flex items-center gap-2'>
                <MessageCircle className='size-5' />
                <Trans>New chat</Trans>
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription className='sr-only'>
                <Trans>Create a new chat</Trans>
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>

            <div className='space-y-4'>
              {accounts.length > 0 || missing.length > 0 ? (
                <div className='space-y-2'>
                  <label htmlFor='chat-network' className='text-sm font-medium'>
                    <Trans>Network</Trans>
                  </label>
                  <Select
                    value={setup ? `setup:${setup}` : account || 'mochi'}
                    onValueChange={(value) => {
                      if (value.startsWith('setup:')) {
                        setSetup(value.slice('setup:'.length))
                        setAccount('')
                      } else {
                        setSetup(null)
                        setAccount(value === 'mochi' ? '' : value)
                      }
                      setSelectedFriends([])
                    }}
                  >
                    <SelectTrigger id='chat-network' className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {/* jsx-text-ok: the network's brand name, the same in every language */}
                      <SelectItem value='mochi'>Mochi</SelectItem>
                      {accounts.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.network && NETWORK_NAMES[option.network]
                            ? `${NETWORK_NAMES[option.network]} · ${option.identifier}`
                            : option.identifier}
                        </SelectItem>
                      ))}
                      {missing.map((name) => (
                        <SelectItem key={name} value={`setup:${name}`}>
                          {providerName(name)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              {setup ? (
                <NetworkSetup network={setup} label={t`Set up`} />
              ) : (
                <div className='space-y-2'>
                  <label className='text-sm font-medium'>
                    <Trans>People</Trans>
                  </label>
                  {account ? (
                    <Input
                      aria-label={t`Addresses`}
                      placeholder={ADDRESS_FORMS[network ?? 'fediverse']}
                      value={addresses}
                      onChange={(event) => setAddresses(event.target.value)}
                    />
                  ) : isLoading ? (
                    <Skeleton className='h-9 w-full' />
                  ) : error ? (
                    <GeneralError
                      error={error}
                      minimal
                      mode='inline'
                      reset={refetch}
                    />
                  ) : (
                    <>
                      <PersonPicker
                        presentation='combobox'
                        mode='multiple'
                        value={selectedFriends}
                        onChange={handleFriendsChange}
                        local={friendsAsPeople}
                        localLabel={t`Friends`}
                        directoryFn={searchDirectory}
                        assetUrl={(person, asset) =>
                          personAsset(person.id, asset)
                        }
                        placeholder=''
                        label={t`People`}
                        emptyMessage={t`No people found`}
                        open={friendsPickerOpen}
                        onOpenChange={setFriendsPickerOpen}
                      />
                      {friends.length === 0 && (
                        <div className='flex items-center justify-between rounded-lg border px-3 py-2'>
                          <p className='text-muted-foreground text-xs'>
                            <Trans>No friends yet</Trans>
                          </p>
                          <Button
                            variant='outline'
                            size='xs'
                            onClick={() => {
                              onOpenChange(false)
                              shellNavigateExternal('/people/')
                            }}
                          >
                            <UserPlus className='size-3.5' />
                            <Trans>Open people</Trans>
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Existing conversations notice */}
              {existingChats.length > 0 && (
                <div className='bg-muted/50 rounded-lg border p-3'>
                  <p className='text-muted-foreground mb-2 text-xs font-medium'>
                    <Trans>You already have chats with:</Trans>
                  </p>
                  <div className='space-y-1'>
                    {existingChats.map((chat) => (
                      <div
                        key={chat.id}
                        className='flex items-center justify-between'
                      >
                        <span className='text-sm'>{chat.name}</span>
                        <Button
                          variant='ghost'
                          size='xs'
                          onClick={() => handleOpenChat(chat.chat)}
                        >
                          <MessageCircle className='me-1.5 h-3 w-3' />
                          <Trans>Open</Trans>
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Chat Name: on another network only a group's, as one
                  person's conversation is named by the server after them. */}
              {!setup && (!account || addressList.length > 1) ? (
                <div className='space-y-2'>
                  <label htmlFor='chat-name' className='text-sm font-medium'>
                    <Trans>Chat name</Trans>
                  </label>
                  <Input
                    id='chat-name'
                    value={chatName}
                    onChange={(e) => setChatName(e.target.value)}
                  />
                </div>
              ) : null}
            </div>

            {addingRemainder ? (
              <p
                role='status'
                aria-live='polite'
                className='text-muted-foreground text-end text-xs'
              >
                {t`Adding ${addingRemainder.done}/${addingRemainder.total}...`}
              </p>
            ) : null}
            <ResponsiveDialogFooter className='gap-2'>
              <Button
                variant='outline'
                onClick={() => onOpenChange(false)}
                disabled={createChatMutation.isPending}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button
                onClick={account ? handleCreateRemote : handleCreateChat}
                disabled={!canSubmit}
                loading={
                  createChatMutation.isPending || Boolean(addingRemainder)
                }
                icon={<MessageCircle className='size-4' />}
              >
                <Trans>Create chat</Trans>
              </Button>
            </ResponsiveDialogFooter>
          </>
        )}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
