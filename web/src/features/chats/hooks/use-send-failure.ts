// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useCallback, useEffect, useState } from 'react'

export interface SendFailure {
  chatId: string
  error: unknown
  attachments: number
}

/**
 * A send that failed and went back into the empty composer, to say under it:
 * kept with its chat and shown only while that chat is open, and forgotten
 * when another is opened, so no other chat's composer is told its message
 * was refused, nor offered to send it unencrypted. Forgotten too once the
 * user rewrites the draft (typed): what they then send is no longer the send
 * that failed. The failed send's own return into the composer sets the text
 * without typed, and keeps it.
 */
export function useSendFailure(chatId: string | undefined) {
  const [failed, setFailed] = useState<SendFailure | null>(null)
  useEffect(() => {
    setFailed(null)
  }, [chatId])
  const clear = useCallback(() => setFailed(null), [])
  /** The composer's setter for what the user types, given the draft's own. */
  const typed = useCallback(
    (set: (text: string) => void) => (text: string) => {
      set(text)
      setFailed(null)
    },
    []
  )
  return {
    shown: failed && failed.chatId === chatId ? failed : null,
    fail: setFailed,
    clear,
    typed,
  }
}
