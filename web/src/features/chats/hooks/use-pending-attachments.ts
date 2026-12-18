// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useState, type ChangeEvent } from 'react'
import { plural } from '@lingui/core/macro'
import { toast } from '@mochi/web'
import {
  type PendingAttachment,
  createPendingAttachment,
  createPendingAudioAttachment,
  createPendingVoiceNote,
  probeAudioDuration,
  revokePendingAttachmentPreview,
} from '../utils'
import { encodePeaks, recordedPeaks } from '../utils/audio-peaks'

/**
 * The files, audio and voice notes a composer holds before they are sent:
 * the main conversation's and a thread's, which offer the same picker and
 * the same recorder.
 */
export function usePendingAttachments() {
  const [pendingAttachments, setPendingAttachments] = useState<
    PendingAttachment[]
  >([])

  const onAttachmentSelection = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length === 0) return

    const newAttachments = files.map(createPendingAttachment)
    setPendingAttachments((prev) => [...prev, ...newAttachments])
  }

  const onAudioAttachmentSelection = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length === 0) return

    const audioFiles = files.filter(
      (file) =>
        file.type.startsWith('audio/') ||
        /\.(mp3|m4a|aac|ogg|opus|wav|webm|flac)$/i.test(file.name)
    )
    const skippedCount = files.length - audioFiles.length
    if (skippedCount > 0) {
      toast.warning(
        plural(skippedCount, {
          one: 'Skipped # file that is not audio',
          other: 'Skipped # files that are not audio',
        })
      )
    }
    if (audioFiles.length === 0) return

    const newAttachments = audioFiles.map((file) =>
      createPendingAudioAttachment(file)
    )
    setPendingAttachments((prev) => [...prev, ...newAttachments])

    // Fill in real durations once metadata is readable so the caption the
    // recipient sees is not "audio:0".
    for (const attachment of newAttachments) {
      if (!attachment.previewUrl) continue
      void probeAudioDuration(attachment.previewUrl).then((secs) => {
        if (secs <= 0) return
        setPendingAttachments((prev) =>
          prev.map((a) =>
            a.id === attachment.id ? { ...a, duration: secs } : a
          )
        )
      })
    }
  }

  const onAddVoiceNote = (file: File, durationSecs: number) => {
    const note = createPendingVoiceNote(file, durationSecs)
    setPendingAttachments((prev) => [...prev, note])
    // The note's waveform, computed here from the user's own recording,
    // travels with it in its caption.
    void recordedPeaks(file).then((peaks) => {
      if (!peaks) return
      setPendingAttachments((prev) =>
        prev.map((pending) =>
          pending.id === note.id ? { ...pending, peaks } : pending
        )
      )
    })
  }

  const onRemoveAttachment = (id: string) => {
    setPendingAttachments((prev) => {
      const attachment = prev.find((a) => a.id === id)
      if (attachment) {
        revokePendingAttachmentPreview(attachment)
      }
      return prev.filter((a) => a.id !== id)
    })
  }

  const onReorderAttachments = (fromIndex: number, toIndex: number) => {
    setPendingAttachments((prev) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length
      ) {
        return prev
      }
      const next = [...prev]
      const [item] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, item)
      return next
    })
  }

  return {
    pendingAttachments,
    setPendingAttachments,
    onAttachmentSelection,
    onAudioAttachmentSelection,
    onAddVoiceNote,
    onRemoveAttachment,
    onReorderAttachments,
  }
}

/**
 * The captions a send carries for its files: a voice note's length and
 * waveform, an audio file's length, and nothing for the rest. Undefined
 * where no file plays, as the server takes no captions then.
 */
export function attachmentCaptions(
  attachments: PendingAttachment[]
): string[] | undefined {
  if (!attachments.some((a) => a.playable)) return undefined
  return attachments.map((a) => {
    // A recorded note's waveform goes with it, so no receiver fetches or
    // decodes the note to draw one.
    if (a.playable === 'voice') {
      const seconds = Math.round(a.duration ?? 0)
      return a.peaks
        ? `voice:${seconds}:${encodePeaks(a.peaks)}`
        : `voice:${seconds}`
    }
    if (a.playable === 'audio') {
      return `audio:${Math.round(a.duration ?? 0)}`
    }
    return ''
  })
}
