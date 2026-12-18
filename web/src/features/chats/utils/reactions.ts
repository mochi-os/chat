// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import type { ReactionCounts, ReactionId } from '../constants/reactions'

const applyReaction = (
  counts: ReactionCounts,
  currentReaction: ReactionId | null | undefined,
  reaction: ReactionId | ''
) => {
  const updated: ReactionCounts = { ...counts }
  let nextReaction: ReactionId | null = currentReaction ?? null

  if (reaction === '' || currentReaction === reaction) {
    if (currentReaction) {
      const next = (updated[currentReaction] ?? 0) - 1
      if (next > 0) {
        updated[currentReaction] = next
      } else {
        delete updated[currentReaction]
      }
    }
    nextReaction = null
  } else {
    if (currentReaction) {
      const prev = (updated[currentReaction] ?? 0) - 1
      if (prev > 0) {
        updated[currentReaction] = prev
      } else {
        delete updated[currentReaction]
      }
    }
    updated[reaction] = (updated[reaction] ?? 0) + 1
    nextReaction = reaction
  }

  return { reactions: updated, reaction: nextReaction }
}

export function patchMessageReaction<
  T extends {
    reactions?: ReactionCounts
    reaction?: ReactionId | null
  },
>(message: T, reaction: ReactionId | ''): T {
  const counts = message.reactions ?? {}
  const userReaction = message.reaction ?? null
  return {
    ...message,
    ...applyReaction(counts, userReaction, reaction),
  }
}

/**
 * The message with the user's own reaction put back to held (null for none),
 * counted from the message as it now is: a reaction that failed is undone
 * without touching what arrived since it was made.
 */
export function restoreMessageReaction<
  T extends {
    reactions?: ReactionCounts
    reaction?: ReactionId | null
  },
>(message: T, held: ReactionId | null): T {
  if ((message.reaction ?? null) === held) return message
  return patchMessageReaction(message, held ?? '')
}
