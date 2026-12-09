// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { useLingui } from '@lingui/react/macro'
import {
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  formatVideoDuration,
} from '@mochi/web'
import { Headphones, Pause, Play, X } from 'lucide-react'
import { claimActiveAudio, releaseActiveAudio } from '../utils/active-audio'
import {
  PEAK_BARS,
  PEAK_DECODE_LIMIT,
  extractAudioPeaks,
  placeholderPeaks,
} from '../utils/audio-peaks'
import { VoiceWaveform } from './voice-waveform'

type PlayableAudioKind = 'voice' | 'audio'

interface VoiceNotePlayerProps {
  src: string
  durationSecs: number
  /** Mic voice note (waveform) vs attached audio file (headphones + bar). */
  kind?: PlayableAudioKind
  /** Visual treatment */
  variant?: 'composer' | 'sent' | 'received'
  /** The waveform's heights (0..1) the recorder sent with the note; without
   *  them a placeholder, decoded from the note on its first play. */
  peaks?: number[]
  /** The note's size: one without peaks is decoded only up to
   *  PEAK_DECODE_LIMIT, and one of no known size not at all. */
  size?: number
  /** Shown under audio-file chrome (filename). */
  title?: string
  onRemove?: () => void
  className?: string
}

// formatVideoDuration is the shared clock format, and unlike the local version
// it handles durations past an hour.
function formatTime(seconds: number) {
  return formatVideoDuration(Math.max(0, seconds))
}

function seekRatioFromClientX(el: HTMLElement, clientX: number): number {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
}

export function VoiceNotePlayer({
  src,
  durationSecs,
  kind = 'voice',
  variant = 'received',
  peaks: peaksProp,
  size,
  title,
  onRemove,
  className,
}: VoiceNotePlayerProps) {
  const { t } = useLingui()
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const scrubRef = useRef<HTMLDivElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [duration, setDuration] = useState(Math.max(1, durationSecs))
  const [peaks, setPeaks] = useState<number[]>(
    () =>
      peaksProp ??
      placeholderPeaks(PEAK_BARS, Math.round(durationSecs * 10) || 7)
  )

  const isAudioFile = kind === 'audio'

  useEffect(() => {
    if (peaksProp) setPeaks(peaksProp)
  }, [peaksProp])

  // A note that came without its waveform is fetched and decoded for one
  // only when it is played, never as it is drawn: what a voice note is, and
  // how large, is its sender's word, and a page of them each fetched and
  // decoded whole stalled the tab. Once, and only under the recorder's cap.
  const decoded = useRef(false)
  const unmounted = useRef(false)
  useEffect(() => {
    unmounted.current = false
    return () => {
      unmounted.current = true
    }
  }, [])
  const decode = () => {
    if (isAudioFile || peaksProp || decoded.current || !src) return
    if (size === undefined || size > PEAK_DECODE_LIMIT) return
    decoded.current = true
    void extractAudioPeaks(src, PEAK_BARS).then((next) => {
      if (!unmounted.current && next.length > 0) setPeaks(next)
    })
  }

  useEffect(() => {
    setDuration(Math.max(1, durationSecs))
  }, [durationSecs])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const onTimeUpdate = () => setProgress(audio.currentTime)
    const onEnded = () => {
      setIsPlaying(false)
      setProgress(0)
      releaseActiveAudio(audio)
    }
    const onPause = () => {
      if (!audio.paused) return
      setIsPlaying(false)
    }
    const onLoaded = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration)
      }
    }

    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('loadedmetadata', onLoaded)
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('loadedmetadata', onLoaded)
      releaseActiveAudio(audio)
    }
  }, [src])

  const togglePlay = () => {
    const audio = audioRef.current
    if (!audio) return
    if (isPlaying) {
      audio.pause()
      setIsPlaying(false)
      releaseActiveAudio(audio)
    } else {
      decode()
      claimActiveAudio(audio)
      void audio.play().then(
        () => setIsPlaying(true),
        () => {
          setIsPlaying(false)
          releaseActiveAudio(audio)
        }
      )
    }
  }

  const seekRatio = useCallback(
    (ratio: number) => {
      const audio = audioRef.current
      if (!audio) return
      const next = ratio * duration
      audio.currentTime = next
      setProgress(next)
    },
    [duration]
  )

  const handleScrubPointer = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!scrubRef.current) return
      e.preventDefault()
      e.stopPropagation()
      scrubRef.current.setPointerCapture(e.pointerId)
      seekRatio(seekRatioFromClientX(scrubRef.current, e.clientX))
    },
    [seekRatio]
  )

  const handleScrubMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!scrubRef.current?.hasPointerCapture(e.pointerId)) return
      seekRatio(seekRatioFromClientX(scrubRef.current, e.clientX))
    },
    [seekRatio]
  )

  const handleScrubKey = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const ratio = duration > 0 ? progress / duration : 0
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        seekRatio(Math.max(0, ratio - 0.05))
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        seekRatio(Math.min(1, ratio + 0.05))
      }
    },
    [duration, progress, seekRatio]
  )

  const tone =
    variant === 'sent'
      ? 'sent'
      : variant === 'composer'
        ? 'composer'
        : 'received'

  const displayTime = isPlaying || progress > 0 ? progress : duration
  const playLabel = isPlaying
    ? isAudioFile
      ? t`Pause audio`
      : t`Pause voice note`
    : isAudioFile
      ? t`Play audio`
      : t`Play voice note`
  const removeLabel = isAudioFile ? t`Remove audio` : t`Remove voice note`
  const isBubble = variant === 'sent' || variant === 'received'
  const progressRatio = duration > 0 ? progress / duration : 0
  // An attached audio file in a bubble is a file attachment like the document
  // rows beside it, so it takes the same bordered card. On that card the sent
  // bubble's inverted palette would be near-invisible, so its controls fall
  // back to the standard tone. Voice notes keep the bubble palette.
  const isAudioCard = isAudioFile && isBubble
  const controlVariant = isAudioCard ? 'received' : variant

  const playButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type='button'
          variant='ghost'
          size='icon'
          aria-label={playLabel}
          onClick={(e) => {
            e.stopPropagation()
            togglePlay()
          }}
          className={cn(
            'size-9 shrink-0 rounded-full',
            controlVariant === 'sent' &&
              'bg-primary-foreground/20 text-primary-foreground hover:bg-primary-foreground/30 hover:text-primary-foreground',
            controlVariant === 'received' &&
              'bg-primary text-primary-foreground hover:bg-primary/90',
            controlVariant === 'composer' &&
              'bg-primary text-primary-foreground hover:bg-primary/90'
          )}
        >
          {isPlaying ? (
            <Pause className='size-3.5' fill='currentColor' />
          ) : (
            <Play className='ms-0.5 size-3.5' fill='currentColor' />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{playLabel}</TooltipContent>
    </Tooltip>
  )

  const durationEl = (
    <span
      className={cn(
        'shrink-0 text-[11px] font-medium tracking-wide tabular-nums',
        controlVariant === 'sent' && 'text-primary-foreground/85',
        controlVariant === 'received' && 'text-muted-foreground',
        controlVariant === 'composer' && 'text-muted-foreground'
      )}
      aria-label={t`Duration ${formatTime(displayTime)}`}
    >
      {formatTime(displayTime)}
    </span>
  )

  const removeButton =
    onRemove && variant === 'composer' ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type='button'
            variant='ghost'
            size='icon'
            aria-label={removeLabel}
            className='text-muted-foreground hover:text-destructive size-8 shrink-0'
            onClick={(e) => {
              e.stopPropagation()
              onRemove()
            }}
          >
            <X className='size-3.5' />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{removeLabel}</TooltipContent>
      </Tooltip>
    ) : null

  // Attached audio file: headphones badge + linear scrubber (WhatsApp-style).
  if (isAudioFile) {
    return (
      <div
        className={cn(
          'flex items-center gap-2.5',
          variant === 'composer' &&
            'border-border/60 bg-muted/30 w-full max-w-full rounded-2xl border px-2.5 py-1.5 sm:max-w-[28rem]',
          isAudioCard &&
            'bg-card text-card-foreground w-full max-w-full min-w-0 rounded-xl border px-2 py-1.5',
          className
        )}
      >
        <audio ref={audioRef} src={src} preload='metadata' />
        <div
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-full',
            controlVariant === 'sent' &&
              'bg-primary-foreground/20 text-primary-foreground',
            (controlVariant === 'received' || controlVariant === 'composer') &&
              'bg-primary text-primary-foreground'
          )}
          aria-hidden
        >
          <Headphones className='size-4' strokeWidth={2} />
        </div>
        {playButton}
        <div className='flex min-w-0 flex-1 flex-col gap-1 py-0.5'>
          {title ? (
            <span
              className={cn(
                'truncate text-xs leading-tight font-medium',
                controlVariant === 'sent' && 'text-primary-foreground/90',
                (controlVariant === 'received' ||
                  controlVariant === 'composer') &&
                  'text-foreground'
              )}
            >
              {title}
            </span>
          ) : null}
          <div className='flex items-center gap-2'>
            <div
              ref={scrubRef}
              role='slider'
              tabIndex={0}
              aria-label={t`Seek in audio`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progressRatio * 100)}
              onPointerDown={handleScrubPointer}
              onPointerMove={handleScrubMove}
              onKeyDown={handleScrubKey}
              className='flex h-5 min-w-0 flex-1 cursor-pointer touch-none items-center'
            >
              <div
                className={cn(
                  'relative h-1 w-full rounded-full',
                  controlVariant === 'sent' && 'bg-primary-foreground/30',
                  (controlVariant === 'received' ||
                    controlVariant === 'composer') &&
                    'bg-muted-foreground/30'
                )}
              >
                <div
                  className={cn(
                    'absolute inset-y-0 start-0 rounded-full',
                    controlVariant === 'sent' && 'bg-primary-foreground',
                    (controlVariant === 'received' ||
                      controlVariant === 'composer') &&
                      'bg-primary'
                  )}
                  style={{ width: `${progressRatio * 100}%` }}
                />
                <div
                  className={cn(
                    'absolute top-1/2 size-2.5 -translate-y-1/2 rounded-full',
                    controlVariant === 'sent' && 'bg-primary-foreground',
                    (controlVariant === 'received' ||
                      controlVariant === 'composer') &&
                      'bg-primary'
                  )}
                  style={{
                    left: `calc(${progressRatio * 100}% - 5px)`,
                  }}
                />
              </div>
            </div>
            {durationEl}
          </div>
        </div>
        {removeButton}
      </div>
    )
  }

  const waveform = (
    <VoiceWaveform
      peaks={peaks}
      progress={progressRatio}
      interactive
      onSeek={seekRatio}
      tone={tone}
      className='min-w-0 flex-1'
    />
  )

  return (
    <div
      className={cn(
        'flex items-center gap-2.5',
        variant === 'composer' &&
          'border-border/60 bg-muted/30 w-full max-w-full rounded-2xl border px-2.5 py-1.5 sm:max-w-[28rem]',
        isBubble && 'w-full max-w-full min-w-0 bg-transparent p-0',
        className
      )}
    >
      <audio ref={audioRef} src={src} preload='metadata' />

      {variant === 'composer' ? (
        <>
          {playButton}
          {waveform}
          {durationEl}
          {removeButton}
        </>
      ) : (
        <>
          {playButton}
          {waveform}
          {durationEl}
        </>
      )}
    </div>
  )
}
