// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

import { plural } from '@lingui/core/macro'
import {
  extractMentionDisplayNames,
  extractStatus,
  mentionDisplayTokenPattern,
  mentionIds,
  type MentionUser,
} from '@mochi/web'
import { stripFormatting } from '@mochi/web/lib/text-format'
import { messageLength } from './constants/limits'

type AttachmentKind = 'image' | 'video' | 'file'

export interface PendingAttachment {
  id: string
  file: File
  kind: AttachmentKind
  previewUrl?: string
  duration?: number
  /** Mic voice note vs paperclip Audio. Undefined = document/media file card. */
  playable?: 'voice' | 'audio'
  /** A recorded note's waveform (0..1), sent in its caption. */
  peaks?: number[]
}

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'bmp',
  'svg',
  'webp',
  'heic',
  'avif',
])
const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'mkv',
  'avi',
  'webm',
  'm4v',
  'mpeg',
  'mpg',
])

const getFileExtension = (value?: string) => {
  if (!value) return undefined
  const withoutQuery = value.split('?')[0]
  const parts = withoutQuery.split('.')
  if (parts.length < 2) return undefined
  return parts.pop()?.toLowerCase()
}

const detectAttachmentKind = (
  mime?: string,
  fallbackName?: string
): AttachmentKind => {
  const normalizedMime = mime?.toLowerCase() ?? ''
  if (normalizedMime.startsWith('image/')) {
    return 'image'
  }
  // Classify audio before extension fallback — voice notes are often .webm /
  // .ogg which VIDEO_EXTENSIONS would otherwise treat as video.
  if (normalizedMime.startsWith('audio/')) {
    return 'file'
  }
  if (normalizedMime.startsWith('video/')) {
    return 'video'
  }
  const extension = getFileExtension(fallbackName)
  if (extension) {
    if (IMAGE_EXTENSIONS.has(extension)) {
      return 'image'
    }
    if (VIDEO_EXTENSIONS.has(extension)) {
      return 'video'
    }
  }
  return 'file'
}

export const createPendingAttachment = (file: File): PendingAttachment => {
  const kind = detectAttachmentKind(file.type, file.name)
  return {
    id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    kind,
    previewUrl: kind === 'file' ? undefined : URL.createObjectURL(file),
  }
}

/** Create a pending voice-note attachment with object-URL preview for playback. */
export const createPendingVoiceNote = (
  file: File,
  durationSecs: number
): PendingAttachment => {
  return {
    id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    kind: 'file',
    previewUrl: URL.createObjectURL(file),
    duration: durationSecs,
    playable: 'voice',
  }
}

/** Paperclip → Audio: playable file (not a document card). */
export const createPendingAudioAttachment = (
  file: File,
  durationSecs = 0
): PendingAttachment => {
  return {
    id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    kind: 'file',
    previewUrl: URL.createObjectURL(file),
    duration: durationSecs,
    playable: 'audio',
  }
}

/**
 * Audio duration in seconds via metadata preload; 0 when the browser cannot
 * determine it (the player corrects itself on loadedmetadata).
 */
export const probeAudioDuration = (url: string): Promise<number> =>
  new Promise((resolve) => {
    if (typeof Audio === 'undefined' || !url) {
      resolve(0)
      return
    }
    const audio = new Audio()
    let settled = false
    const done = (secs: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      audio.removeAttribute('src')
      resolve(secs)
    }
    const timer = setTimeout(() => done(0), 5000)
    audio.addEventListener(
      'loadedmetadata',
      () => {
        done(
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : 0
        )
      },
      { once: true }
    )
    audio.addEventListener('error', () => done(0), { once: true })
    audio.preload = 'metadata'
    audio.src = url
  })

export const revokePendingAttachmentPreview = (
  attachment: PendingAttachment
) => {
  if (attachment.previewUrl) {
    URL.revokeObjectURL(attachment.previewUrl)
  }
}

// A Matrix address, @name:server.
const MATRIX_ADDRESS = /^@[^\s@:/]{1,255}:[A-Za-z0-9.-]+(:[0-9]+)?$/

/**
 * The Matrix address a search names, @name:server, as typed or as a contact
 * card's messaging address gives it (matrix:u/name:server); null for anything
 * else.
 */
export function matrixAddress(value: string): string | null {
  const text = value.trim()
  const address = text.toLowerCase().startsWith('matrix:u/')
    ? '@' + text.slice('matrix:u/'.length)
    : text
  return MATRIX_ADDRESS.test(address) ? address : null
}

// An XMPP address, name@server.
const XMPP_ADDRESS = /^[^\s@/]{1,500}@[A-Za-z0-9.-]+$/

/**
 * The XMPP address a search names, name@server, as typed or as a contact
 * card's messaging address gives it (xmpp:name@server), lowercased as chat
 * keeps it; null for anything else.
 */
export function xmppAddress(value: string): string | null {
  const text = value.trim()
  const address = text.toLowerCase().startsWith('xmpp:')
    ? text.slice('xmpp:'.length)
    : text
  return XMPP_ADDRESS.test(address) ? address.toLowerCase() : null
}

/**
 * Accent- and case-insensitive substring match ("cafe" finds "Café");
 * naturalCompare orders but cannot answer "contains".
 */
export function nameMatches(name: string, query: string): boolean {
  if (!query) return true
  return fold(name).includes(fold(query))
}

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase()
}

/** The people picked in the composer whose `@[Name]` token the text still holds. */
export function keptMentions<T extends MentionUser>(
  text: string,
  picked: T[]
): T[] {
  const ids = mentionIds(text, picked)
  return picked.filter((person) => ids.includes(person.id))
}

/**
 * A message's text as plain stretches and the names of its `@[Name]` tokens,
 * in order, read as lib/web reads them: a `]` or backslash within a name is
 * escaped, and the name runs to the first `]` that is not.
 */
export function mentionParts(
  text: string
): ({ text: string } | { mention: string })[] {
  const names = extractMentionDisplayNames(text)
  const parts: ({ text: string } | { mention: string })[] = []
  let last = 0
  let index = 0
  for (const match of text.matchAll(
    new RegExp(mentionDisplayTokenPattern.source, 'g')
  )) {
    const start = match.index ?? 0
    if (start > last) parts.push({ text: text.slice(last, start) })
    parts.push({ mention: names[index++] ?? '' })
    last = start + match[0].length
  }
  if (last < text.length) parts.push({ text: text.slice(last) })
  return parts
}

/**
 * A message's text as it is shown, for copying: a formatted message without
 * its markers and escapes, a plain one as it was typed.
 */
export function shownText(message: {
  body?: string
  formatted?: number
}): string {
  const body = message.body ?? ''
  return message.formatted ? stripFormatting(body) : body
}

/** A message's text with each mention as the clients show it, @Name. */
export function mentionText(text: string): string {
  return mentionParts(text)
    .map((part) => ('mention' in part ? `@${part.mention}` : part.text))
    .join('')
}

/**
 * Why a message cannot be sent as it stands, or null when it can. One rule
 * for the send button and the composer's Enter and submit paths: the length
 * check lived only on the button, so Enter sent a body the server then refused
 * after the attachments had already gone up.
 */
type SendRefusal = 'empty' | 'length'

/** What a message is sent with, by which the same one sent again is known. */
interface Sent {
  body: string
  attachments: readonly { id: string }[]
  replyTo?: { id: string } | null
}

/**
 * Whether next is the message whose send failed, sent again as it stood: its
 * text, files and reply target. It then goes under the id it had, so the
 * server, which may have it already, does not make it twice. One changed in
 * any of them is another message.
 */
export function sameMessage(failed: Sent, next: Sent): boolean {
  return (
    failed.body.trim() === next.body.trim() &&
    failed.replyTo?.id === next.replyTo?.id &&
    failed.attachments.length === next.attachments.length &&
    failed.attachments.every((file, i) => file.id === next.attachments[i].id)
  )
}

/**
 * Whether a message whose send failed goes back into the composer: only into
 * its own chat's, and only while that holds nothing, no text, files or reply
 * target. One typed meanwhile keeps the composer, and the failed message is
 * listed apart instead.
 */
export function restoresInto(
  composer: {
    chatId: string
    newMessage: string
    pendingAttachments: readonly unknown[]
    replyTo: unknown
  },
  chatId: string
): boolean {
  return (
    composer.chatId === chatId &&
    !composer.newMessage.trim() &&
    composer.pendingAttachments.length === 0 &&
    !composer.replyTo
  )
}

/**
 * The message a search match's thread is under, for a match that is a reply
 * in one: from the messages loaded, else as the search sent it. Null for a
 * match of the main timeline, or a root neither holds.
 */
export function matchRoot<T extends { id: string }>(
  thread: string | null | undefined,
  loaded: readonly T[],
  roots: ReadonlyMap<string, T>
): T | null {
  if (!thread) return null
  return loaded.find((m) => m.id === thread) ?? roots.get(thread) ?? null
}

/** By how much a message is over the limit, said with [formatNumber]'s digits. */
export function tooLong(
  over: number,
  formatNumber: (value: number) => string
): string {
  const count = formatNumber(over)
  return plural(over, {
    one: `Message is ${count} character too long`,
    other: `Message is ${count} characters too long`,
  })
}

export function sendRefusal(
  text: string,
  attachments: number,
  maximum: number
): SendRefusal | null {
  if (messageLength(text) > maximum) return 'length'
  if (!text.trim() && attachments === 0) return 'empty'
  return null
}

// The label a refusal's body names, where the server's core sends one beside
// the message; an older core sends the message alone.
function refusalLabel(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const { data, response } = error as {
    data?: unknown
    response?: { data?: unknown }
  }
  for (const body of [data, response?.data]) {
    if (body && typeof body === 'object') {
      const label = (body as { label?: unknown }).label
      if (typeof label === 'string') return label
    }
  }
  return undefined
}

/**
 * Whether a send was refused because the message would go unencrypted in a
 * conversation that was encrypted, which the user may then send unencrypted:
 * by the label the refusal names, else by its status, 409.
 */
export function refusesEncryption(error: unknown): boolean {
  const label = refusalLabel(error)
  if (label !== undefined) return label === 'errors.encryption_lost'
  return extractStatus(error) === 409
}

/**
 * Whether a send was refused because everyone else has left the chat: by the
 * label the refusal names, else by its status, 410.
 */
export function refusesAlone(error: unknown): boolean {
  const label = refusalLabel(error)
  if (label !== undefined) return label === 'errors.everyone_left'
  return extractStatus(error) === 410
}

type EditRefusal = 'empty' | 'unchanged' | 'length'

/**
 * Why an edit of a message is not saved, or null where it is: an empty text,
 * the text the message already has, which is no edit, or one over the limit.
 * The timeline's editor and the thread's both judge by it.
 */
export function editRefusal(
  draft: string,
  original: string | undefined,
  maximum: number
): EditRefusal | null {
  const text = draft.trim()
  if (!text) return 'empty'
  if (text === (original ?? '').trim()) return 'unchanged'
  if (messageLength(text) > maximum) return 'length'
  return null
}

/**
 * What the chat page renders for the URL it was given. A chat id the list has
 * settled on and does not hold is "notfound", not the picker, and never while
 * the list is still (re)fetching: the new-chat dialog navigates to a freshly
 * created id before the invalidated list has landed.
 */
type ChatView = 'skeleton' | 'notfound' | 'picker' | 'chat'

export function resolveChatView(input: {
  selectedChatId: string | undefined
  found: boolean
  loading: boolean
  fetching: boolean
  failed: boolean
}): ChatView {
  if (!input.selectedChatId) return 'picker'
  if (input.found) return 'chat'
  if (input.loading || input.fetching) return 'skeleton'
  if (input.failed) return 'picker'
  return 'notfound'
}

/** A count badge capped at 99, every digit in the reader's locale. */
export function formatCountBadge(
  count: number,
  formatNumber: (value: number) => string
): string {
  return count > 99 ? `${formatNumber(99)}+` : formatNumber(count)
}
