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
 * was refused, nor offered to send it unencrypted.
 */
export function useSendFailure(chatId: string | undefined) {
  const [failed, setFailed] = useState<SendFailure | null>(null)
  useEffect(() => {
    setFailed(null)
  }, [chatId])
  const clear = useCallback(() => setFailed(null), [])
  return {
    shown: failed && failed.chatId === chatId ? failed : null,
    fail: setFailed,
    clear,
  }
}
