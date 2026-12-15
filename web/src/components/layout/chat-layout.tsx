// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Outlet, useParams } from '@tanstack/react-router'
import { useLingui } from '@lingui/react/macro'
import {
  cn,
  useSidebar,
  AuthenticatedLayout,
  EntityAvatar,
  reportPartFailure,
  getErrorMessage,
  lazyPart,
  toast,
  toastAction,
  useFormat,
  useLazyPart,
  usePreloadWhenIdle,
  type NavMenuItem,
  type SidebarData,
} from '@mochi/web'
import {
  CheckCheck,
  Globe,
  Mail,
  Pin,
  PinOff,
  Plus,
  Shield,
  Users,
} from 'lucide-react'
import { personAssetUrl } from '@/api/person'
import { chatActive } from '@/api/types/chats'
import { SidebarProvider, useSidebarContext } from '@/context/sidebar-context'
import {
  useChatListLive,
  useChatsQuery,
  useMarkChatReadMutation,
} from '@/hooks/useChats'
import { ChatSettingsDialog } from '@/features/chats/components/chat-settings-dialog'
import { VerificationWatcher } from '@/features/chats/components/verification-watcher'
import { formatCountBadge } from '@/features/chats/utils'
import {
  chatIsDirect,
  chatIsUnread,
  chatMatchesFilter,
  chatMatchesSearch,
  type ChatFilter,
} from '@/features/chats/utils/chat-filter'
import { ChatListFilters } from './chat-list-filters'

const UNREAD_DOT = '●'

// The formatter is passed in because these are module-level helpers: the digits
// belong to the reader's locale, which only useFormat() knows.
function formatUnreadBadge(
  unread: number,
  formatNumber: (value: number) => string
): string | undefined {
  if (unread <= 0) return undefined
  return formatCountBadge(unread, formatNumber)
}

function formatChatSidebarBadge(
  unread: number,
  markedUnread: boolean,
  formatNumber: (value: number) => string
): string | undefined {
  const countBadge = formatUnreadBadge(unread, formatNumber)
  if (countBadge) return countBadge
  if (markedUnread) return UNREAD_DOT
  return undefined
}

// Bounded, because these are keyed by person and by chat and a long-lived tab
// would otherwise hold an entry for every one it has ever rendered. Oldest-out
// is enough: the working set is whatever is on screen.
const ICON_CACHE_MAXIMUM = 200

function cacheRemember<T>(
  cache: Map<string, T>,
  key: string,
  make: () => T
): T {
  const held = cache.get(key)
  if (held) return held
  const made = make()
  if (cache.size >= ICON_CACHE_MAXIMUM) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(key, made)
  return made
}

const personIconCache = new Map<string, React.FC>()
const groupIconCache = new Map<string, React.FC>()

function groupIcon(chatId: string): React.FC {
  return cacheRemember(groupIconCache, chatId, () => {
    const Icon = function GroupIcon() {
      return <EntityAvatar size='sm' icon={Users} />
    }
    // eslint-disable-next-line lingui/no-unlocalized-strings -- React displayName is dev-tooling only, not user-facing
    Icon.displayName = `GroupIcon(${chatId})`
    return Icon
  })
}

// A conversation on another network: its people have no Mochi avatar, so it
// shows the network's globe.
const networkIconCache = new Map<string, React.FC>()
function networkIcon(chatId: string): React.FC {
  return cacheRemember(networkIconCache, chatId, () => {
    const Icon = function NetworkIcon() {
      return <EntityAvatar size='sm' icon={Globe} />
    }
    // eslint-disable-next-line lingui/no-unlocalized-strings -- React displayName is dev-tooling only, not user-facing
    Icon.displayName = `NetworkIcon(${chatId})`
    return Icon
  })
}

function personIcon(personId: string, name?: string): React.FC {
  return cacheRemember(personIconCache, `${personId}|${name ?? ''}`, () => {
    const Icon = function PersonIcon() {
      return (
        <EntityAvatar
          src={personAssetUrl(personId, 'avatar')}
          styleUrl={personAssetUrl(personId, 'style')}
          name={name}
          size='sm'
        />
      )
    }
    // eslint-disable-next-line lingui/no-unlocalized-strings -- React displayName is dev-tooling only, not user-facing
    Icon.displayName = `PersonIcon(${personId})`
    return Icon
  })
}

function WebsocketStatusIndicator() {
  const { websocketStatusMeta, chatId } = useSidebarContext()
  const { state } = useSidebar()
  const isCollapsed = state === 'collapsed'

  if (!chatId) return null

  return (
    <div
      className={cn(
        'text-muted-foreground flex items-center gap-2 px-2 py-2 text-xs',
        isCollapsed && 'justify-center px-0'
      )}
    >
      <span
        className={cn(
          'h-2 w-2 flex-shrink-0 rounded-full',
          websocketStatusMeta.color
        )}
      />
      {!isCollapsed && <span>{websocketStatusMeta.label}</span>}
    </div>
  )
}

function ChatLayoutInner() {
  const { t } = useLingui()
  const { formatNumber } = useFormat()
  // Current from the user's own socket; on a timer only while it is down.
  const listLive = useChatListLive()
  const chatsQuery = useChatsQuery({
    refetchInterval: listLive ? false : 60_000,
  })
  const chats = useMemo(
    () => chatsQuery.data?.chats ?? [],
    [chatsQuery.data?.chats]
  )
  const {
    setChat,
    openNewChatDialog,
    isChatMarkedUnread,
    markChatAsUnread,
    clearMarkedUnread,
    isChatPinned,
    pinChat,
    unpinChat,
    hasChatDraft,
  } = useSidebarContext()

  const params = useParams({ strict: false }) as { chatId?: string }
  const urlChatId = params?.chatId

  const { mutateAsync: markChatReadAsync } = useMarkChatReadMutation()

  const [search, setSearch] = useState('')
  const [privacyOpen, setPrivacyOpen] = useState(false)
  const [filter, setFilter] = useState<ChatFilter>('all')

  const unreadCount = useMemo(
    () => chats.filter((chat) => chatIsUnread(chat, isChatMarkedUnread)).length,
    [chats, isChatMarkedUnread]
  )

  const visibleChats = useMemo(() => {
    return chats.filter(
      (chat) =>
        chatMatchesSearch(chat, search) &&
        chatMatchesFilter(chat, filter, {
          isChatMarkedUnread,
          openChatId: urlChatId,
        })
    )
  }, [chats, filter, isChatMarkedUnread, search, urlChatId])

  const handleMarkChatRead = useCallback(
    async (chatId: string) => {
      clearMarkedUnread(chatId)
      try {
        await toastAction(markChatReadAsync({ chatId, instant: true }), {
          loading: t`Marking as read...`,
          success: t`Chat marked as read`,
          error: (error) =>
            getErrorMessage(error, t`Failed to mark chat as read`),
        })
      } catch {
        // toastAction already showed error
      }
    },
    [clearMarkedUnread, markChatReadAsync, t]
  )

  const handleMarkChatUnread = useCallback(
    (chatId: string) => {
      markChatAsUnread(chatId)
      toast.success(t`Chat marked as unread`)
    },
    [markChatAsUnread, t]
  )

  const handlePinChat = useCallback(
    (chatId: string) => {
      pinChat(chatId)
      toast.success(t`Chat pinned`)
    },
    [pinChat, t]
  )

  const handleUnpinChat = useCallback(
    (chatId: string) => {
      unpinChat(chatId)
      toast.success(t`Chat unpinned`)
    },
    [unpinChat, t]
  )

  // Sync URL chat ID to sidebar context
  useEffect(() => {
    if (urlChatId) {
      const chat = chats.find((c) => c.id === urlChatId)
      setChat(urlChatId, chat?.name)
    } else {
      setChat(null)
    }
  }, [urlChatId, chats, setChat])

  const sidebarData: SidebarData = useMemo(() => {
    // Pinned chats first, then by most recently updated within each group
    const sortedChats = [...visibleChats].sort((a, b) => {
      const aPinned = isChatPinned(a.id)
      const bPinned = isChatPinned(b.id)
      if (aPinned !== bPinned) {
        return aPinned ? -1 : 1
      }
      return b.updated - a.updated
    })

    // Build chat items as top-level links
    const chatItems = sortedChats.map((chat) => {
      const unread = chat.unread ?? 0
      const markedUnread = isChatMarkedUnread(chat.id)
      const pinned = isChatPinned(chat.id)
      const menu: NavMenuItem[] = []

      if (pinned) {
        menu.push({
          title: t`Unpin chat`,
          icon: PinOff,
          onClick: () => handleUnpinChat(chat.id),
        })
      } else {
        menu.push({
          title: t`Pin chat`,
          icon: Pin,
          onClick: () => handlePinChat(chat.id),
        })
      }

      if (chatActive(chat)) {
        if (unread > 0 || markedUnread) {
          menu.push({
            title: t`Mark as read`,
            icon: CheckCheck,
            onClick: () => handleMarkChatRead(chat.id),
          })
        } else {
          menu.push({
            title: t`Mark as unread`,
            icon: Mail,
            onClick: () => handleMarkChatUnread(chat.id),
          })
        }
      }

      return {
        id: chat.id,
        title: chat.name,
        url: `/${chat.id}`,
        icon: chat.account
          ? networkIcon(chat.id)
          : chatIsDirect(chat) && chat.other
            ? personIcon(chat.other, chat.name)
            : groupIcon(chat.id),
        endIcon: pinned ? Pin : undefined,
        tooltipAlways: true,
        meta:
          chat.status === 'invited'
            ? t`Invitation`
            : hasChatDraft(chat.id) && chat.id !== urlChatId
              ? t`Draft`
              : undefined,
        badge:
          chatActive(chat) && chat.id !== urlChatId
            ? formatChatSidebarBadge(unread, markedUnread, formatNumber)
            : undefined,
        menu,
      }
    })

    return {
      navGroups: [
        {
          title: t`Chats`,
          animateList: true,
          items: chatItems,
        },
        {
          title: '',
          separator: true,
          items: [
            {
              id: 'create-chat',
              title: t`Create chat`,
              onClick: openNewChatDialog,
              icon: Plus,
            },
            // Who may start a chat with the user and what they share, for
            // every chat at once: here, not in any one chat's menu.
            {
              id: 'privacy',
              title: t`Privacy`,
              onClick: () => setPrivacyOpen(true),
              icon: Shield,
            },
          ],
        },
      ],
    }
  }, [
    visibleChats,
    formatNumber,
    handleMarkChatRead,
    handleMarkChatUnread,
    handlePinChat,
    handleUnpinChat,
    hasChatDraft,
    isChatMarkedUnread,
    isChatPinned,
    openNewChatDialog,
    t,
    urlChatId,
  ])

  return (
    <AuthenticatedLayout
      sidebarData={sidebarData}
      sidebarHeader={
        chats.length > 0 ? (
          <ChatListFilters
            search={search}
            onSearchChange={setSearch}
            filter={filter}
            onFilterChange={setFilter}
            unreadCount={unreadCount}
            empty={visibleChats.length === 0}
          />
        ) : undefined
      }
      sidebarFooter={<WebsocketStatusIndicator />}
    >
      <Outlet />
      <VerificationWatcher
        enabled={chats.some((chat) => chat.network === 'matrix')}
        chatFor={(account) =>
          chats.find((chat) => chat.account === account)?.id
        }
      />
      <ChatSettingsDialog open={privacyOpen} onOpenChange={setPrivacyOpen} />
    </AuthenticatedLayout>
  )
}

// The new chat dialog loads when it first opens, or once the page has
// settled, not with every page: the layout mounts it closed, and it brings the
// friend picker (cmdk) and Radix select with it.
const newChat = lazyPart(() => import('@/features/chats/components/new-chat'))

function LazyNewChat() {
  const { newChatDialogOpen, closeNewChatDialog } = useSidebarContext()
  usePreloadWhenIdle(newChat)
  // The dialog cannot open without its code. It stays closed and says why,
  // and the next open asks again.
  const failed = useCallback(
    (error: unknown) => {
      closeNewChatDialog()
      void reportPartFailure(error)
    },
    [closeNewChatDialog]
  )
  const loaded = useLazyPart(newChat, newChatDialogOpen, failed)
  return loaded ? <loaded.NewChat /> : null
}

export function ChatLayout() {
  return (
    <SidebarProvider>
      <ChatLayoutInner />
      <LazyNewChat />
    </SidebarProvider>
  )
}
