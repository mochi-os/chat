// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

// Mirrors of the server's limits, kept in one place so the client refuses what
// the server would refuse - and refuses it before an upload, not after. Each
// one is enforced in chat.star; changing a number here alone changes nothing.

/** action_send / action_message_edit: `message_long(body, formatted)`, in code points. */
export const MESSAGE_MAX_LENGTH = 10000

// An escape: a backslash and a character it keeps literal, the set
// text-format.ts's parser and chat.star's PLAIN_ESCAPABLE escape.
const ESCAPE = /\\[\\`*_~[\]()>#+\-.!|{}@]/g

/**
 * A composed message's length as the server counts a formatted one: in code
 * points, so an emoji or any other character past the Basic Multilingual
 * Plane counts once, not as the two UTF-16 units of `text.length`, and an
 * escape once, so a plain message edited here, whose literal markers are
 * written escaped, is no longer for it. An escape counts once inside code
 * too, where both its characters are shown, as chat.star counts it.
 */
export function messageLength(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count - (text.match(ESCAPE)?.length ?? 0)
}

/**
 * mochi.text.valid(name, "display"), the rule every member's server receives a
 * chat's name under: ^[^<>\r\n]{1,1000}$ - hence the first two rules - and no
 * invisible format character (Unicode Cf), which could reorder or hide the
 * text, but the zero-width non-joiner and joiner, which Persian and Indic
 * spelling and every composite emoji need.
 */
export const CHAT_NAME_MAX_LENGTH = 1000
export const CHAT_NAME_FORBIDDEN = /[<>\r\n]/
export const CHAT_NAME_FORMAT = /(?![‌‍])\p{Cf}/u

/** action_send: the mentions array may not exceed this. */
export const MENTIONS_MAX = 50

/** action_send: caption entries. Its per-caption 200-character cap is not
 *  mirrored: captions are generated (`voice:`/`audio:`), never typed. */
export const CAPTIONS_MAX = 100

/** messages/delete and messages/forward: `len(messages) > 100`. */
export const BULK_MESSAGES_MAX = 100

/**
 * action_create stops probing non-friends at _PROBES_MAXIMUM (100), but it also
 * gives the whole probe run _PROBES_BUDGET seconds - so a first batch of 100
 * slow strangers fails the entire create with errors.too_many_to_check rather
 * than the friendly refusal this bound is meant to produce. Held to what the
 * time budget can actually clear.
 */
export const CREATE_NON_FRIENDS_MAX = 25
