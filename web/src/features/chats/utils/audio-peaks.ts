// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

/** Build a lightweight placeholder waveform (0..1) before real peaks load. */
export function placeholderPeaks(count = 40, seed = 7): number[] {
  const peaks: number[] = []
  let s = seed >>> 0
  for (let i = 0; i < count; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    const noise = (s % 1000) / 1000
    const envelope = 0.35 + 0.65 * Math.sin((i / count) * Math.PI)
    peaks.push(Math.min(1, Math.max(0.12, noise * 0.55 + envelope * 0.45)))
  }
  return peaks
}

// How many bars a voice note's waveform is drawn with, and how their heights
// travel with the note: one base-64 digit a bar after its duration in the
// attachment's caption ("voice:<seconds>:<digits>"), computed by the client
// that recorded it, so a receiver draws the waveform without fetching or
// decoding anything.
export const PEAK_BARS = 36
const PEAK_DIGITS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** A waveform's heights (0..1) as the caption carries them. */
export function encodePeaks(peaks: number[]): string {
  return peaks
    .map((peak) => PEAK_DIGITS[Math.min(63, Math.max(0, Math.round(peak * 63)))])
    .join('')
}

/** A playable attachment's caption read: its duration, and the heights of its
 * waveform where the sender sent them. */
export function playableCaption(caption: string): {
  duration: number
  peaks?: number[]
} {
  const [, seconds = '', digits = ''] = caption.split(':')
  const peaks: number[] = []
  for (const digit of digits) {
    const value = PEAK_DIGITS.indexOf(digit)
    if (value < 0) return { duration: parseInt(seconds, 10) || 0 }
    peaks.push(value / 63)
  }
  return {
    duration: parseInt(seconds, 10) || 0,
    peaks: peaks.length ? peaks : undefined,
  }
}

// The largest note decoded to draw its waveform: the recorder's own cap. A
// note that came without its heights is decoded on its first play, and only
// up to this: its size is its sender's choice.
export const PEAK_DECODE_LIMIT = 16 * 1024 * 1024

/** The waveform of a note the user recorded, to send with it; undefined
 * where it cannot be decoded. */
export async function recordedPeaks(note: Blob): Promise<number[] | undefined> {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') {
    return undefined
  }
  const peaks = await decodePeaks(note, PEAK_BARS)
  return isPlaceholder(peaks) ? undefined : peaks
}

// Peaks per URL, so a voice note scrolled out of view and back is not fetched
// and decoded again (up to 16MB each). Keyed by URL only: a Blob or ArrayBuffer
// has no stable identity. At most PEAK_CACHE_MAXIMUM, the least recently
// used going first: a long session of notes kept every one.
const peakCache = new Map<string, number[]>()
const PEAK_CACHE_MAXIMUM = 200

function remember(key: string, peaks: number[]) {
  peakCache.delete(key)
  peakCache.set(key, peaks)
  while (peakCache.size > PEAK_CACHE_MAXIMUM) {
    const oldest = peakCache.keys().next().value
    if (oldest === undefined) break
    peakCache.delete(oldest)
  }
}

// One in-flight decode per URL. Several players showing the same note - or one
// remounting while its first decode is still running - would otherwise each
// open an AudioContext for the same bytes, and browsers cap how many may be
// open at once.
const peaksInFlight = new Map<string, Promise<number[]>>()

/**
 * Decode an audio source and downsample to peak amplitudes (0..1).
 * Returns placeholderPeaks on failure. A note's caller asks only on its first
 * play and only for one under PEAK_DECODE_LIMIT (VoiceNotePlayer).
 */
export async function extractAudioPeaks(
  source: string | Blob | ArrayBuffer,
  barCount = 48
): Promise<number[]> {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') {
    return placeholderPeaks(barCount)
  }

  // barCount is part of the identity: the same audio downsampled to a
  // different number of bars is a different answer.
  const cacheKey = typeof source === 'string' ? `${barCount}:${source}` : null
  if (cacheKey) {
    const cached = peakCache.get(cacheKey)
    if (cached) {
      remember(cacheKey, cached)
      return cached
    }
    const pending = peaksInFlight.get(cacheKey)
    if (pending) return pending
  }

  const work = decodePeaks(source, barCount)
  if (cacheKey) {
    peaksInFlight.set(cacheKey, work)
    void work
      .then((peaks) => {
        // A placeholder is what failure returns, and caching it would make the
        // failure permanent for the session.
        if (!isPlaceholder(peaks)) remember(cacheKey, peaks)
      })
      .finally(() => peaksInFlight.delete(cacheKey))
  }
  return work
}

// Marks the peaks a failure produced, so they are never cached as an answer.
const placeholders = new WeakSet<number[]>()

function isPlaceholder(peaks: number[]): boolean {
  return placeholders.has(peaks)
}

function failed(barCount: number): number[] {
  const peaks = placeholderPeaks(barCount)
  placeholders.add(peaks)
  return peaks
}

async function decodePeaks(
  source: string | Blob | ArrayBuffer,
  barCount: number
): Promise<number[]> {
  // decodeAudioData DETACHES the buffer it is given. Bytes we fetched or read
  // ourselves are ours to hand over; an ArrayBuffer the caller passed is not,
  // so only that case is copied. Copying unconditionally, as this did, doubled
  // peak memory for every note.
  let decodable: ArrayBuffer
  try {
    if (typeof source === 'string') {
      const res = await fetch(source) // method-ok: an audio attachment's address, an asset route
      if (!res.ok) return failed(barCount)
      decodable = await res.arrayBuffer()
    } else if (source instanceof Blob) {
      decodable = await source.arrayBuffer()
    } else {
      decodable = source.slice(0)
    }
  } catch {
    return failed(barCount)
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  if (!AudioCtx) return failed(barCount)

  const ctx = new AudioCtx()
  try {
    const audioBuffer = await ctx.decodeAudioData(decodable)
    const channel = audioBuffer.getChannelData(0)
    const blockSize = Math.max(1, Math.floor(channel.length / barCount))
    const peaks: number[] = []
    for (let i = 0; i < barCount; i++) {
      const start = i * blockSize
      const end = Math.min(channel.length, start + blockSize)
      let max = 0
      for (let j = start; j < end; j++) {
        const v = Math.abs(channel[j])
        if (v > max) max = v
      }
      peaks.push(max)
    }
    const peakMax = Math.max(...peaks, 0.01)
    return peaks.map((p) => Math.min(1, Math.max(0.08, p / peakMax)))
  } catch {
    return failed(barCount)
  } finally {
    void ctx.close().catch(() => {})
  }
}
