// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { Fragment, type ReactNode } from 'react'
import { cn } from '@mochi/web'
import {
  FormattedText,
  type FormattedTextRenderOptions,
} from '@mochi/web/components/formatted-text'
import { mentionParts } from '../utils'
import { highlightSearchText } from '../utils/highlight-search-text'

interface MessageTextProps {
  body: string
  /**
   * Written in the composer's formatting. Text without it is shown as it
   * was typed: it was written before formatting, or by a client or network
   * with none, and its * and _ are the writer's own.
   */
  formatted: boolean
  isSent: boolean
  /** A search to highlight in the text, and whether it is the current hit. */
  highlight?: { query: string; active: boolean } | null
}

/**
 * A message body with its formatting, its @[Name] mentions as pills, and
 * any search hit highlighted. Mentions stay text inside code.
 */
export function MessageText({
  body,
  formatted,
  isSent,
  highlight,
}: MessageTextProps) {
  const renderText = (text: string, { code }: FormattedTextRenderOptions) => {
    const mark = (part: string): ReactNode =>
      highlight
        ? highlightSearchText(part, highlight.query, highlight.active)
        : part
    if (code) return mark(text)
    return mentionParts(text).map((part, i) =>
      'mention' in part ? (
        <span
          key={i}
          className={cn(
            'rounded-sm px-1 py-0.5 font-medium',
            isSent
              ? 'bg-primary-foreground/20 text-primary-foreground'
              : 'bg-primary/15 text-primary'
          )}
        >
          @{part.mention}
        </span>
      ) : (
        <Fragment key={i}>{mark(part.text)}</Fragment>
      )
    )
  }

  if (!formatted) {
    return (
      <div className='min-w-0 break-words whitespace-pre-wrap'>
        {renderText(body, { code: false })}
      </div>
    )
  }
  return <FormattedText text={body} inverted={isSent} renderText={renderText} />
}
