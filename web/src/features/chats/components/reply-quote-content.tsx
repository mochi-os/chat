// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { cn } from '@mochi/web'
import { stripFormatting } from '@mochi/web/lib/text-format'

interface ReplyQuoteContentProps {
  body: string
  // Written in the composer's formatting, whose markers the preview drops;
  // text written plain keeps them.
  formatted: boolean
  className?: string
}

export function ReplyQuoteContent({
  body,
  formatted,
  className,
}: ReplyQuoteContentProps) {
  if (!body) return null

  return (
    <div
      className={cn(
        'text-sm leading-relaxed break-words whitespace-pre-wrap',
        'line-clamp-2 overflow-hidden',
        className
      )}
    >
      {formatted ? stripFormatting(body) : body}
    </div>
  )
}
