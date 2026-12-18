// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { mentionToken } from '@mochi/web'
import {
  escapeBlockStart,
  parseFormattedText,
  parseInline,
  type FormattedBlock,
  type FormattedInline,
} from '@mochi/web/lib/text-format'
import type { JSONContent } from '@tiptap/core'
import { mentionParts } from '../utils'

/*
 * The composer edits a Tiptap document, and a message body is stored as the
 * Markdown subset of lib/web's text-format.ts. These two functions convert
 * between them, so the server, notifications, bridges and older clients keep
 * seeing plain text with markers, exactly as before the editor.
 *
 * markdownToDoc reads with the same parser the message list renders with, so
 * whatever the list shows bold opens bold in the editor. docToMarkdown writes
 * the fewest markers it can, then checks its own output with that parser; if
 * the parser would read a line differently (a typed `*`, say), the line is
 * written again with its literal characters escaped. The parser reads every
 * line from one quote, list or code block to the next as one paragraph, so a
 * marker on one line can pair with one on another: those lines are checked
 * together too.
 */

type MarkName = 'bold' | 'italic' | 'strike' | 'code' | 'link'

interface Marks {
  bold?: true
  italic?: true
  strike?: true
  code?: true
  link?: string
}

/** One run of inline content: text, or a mention token, with its marks. */
interface Segment {
  text: string
  mention?: true
  marks: Marks
}

// Outermost first. A link wraps any formatting inside its label, and code
// is innermost: Tiptap's code mark excludes every other mark anyway.
const ORDER: MarkName[] = ['link', 'bold', 'italic', 'strike', 'code']

// A word character as lib/web's text-format.ts reads one.
const WORD = /[\p{L}\p{Nd}]/u

// ---------------------------------------------------------------------------
// Markdown to document

/** The editor document for a stored message body. */
export function markdownToDoc(markdown: string): JSONContent {
  const content = blocksToNodes(parseFormattedText(markdown))
  return { type: 'doc', content: content.length ? content : [paragraph([])] }
}

/**
 * A body written as plain text, before the composer or by a client without
 * it, in the composer's Markdown: its characters as they were typed, each
 * one the formatting would read as a marker escaped, so editing it changes
 * nothing it said.
 */
export function plainToMarkdown(text: string): string {
  return docToMarkdown({
    type: 'doc',
    content: splitLines(textNodes(text, {})),
  })
}

/**
 * The clipboard type a copied message carries its Markdown under, beside the
 * text as shown: a paste into the composer reads it back as it was.
 */
export const MARKDOWN_TYPE = 'application/x-mochi-markdown'

/**
 * Bodies, each in the composer's Markdown or plain, a blank line between,
 * written as one document: the parser reads them as one paragraph, so
 * written apart a marker left open in one would pair with one in the next.
 */
export function joinedMarkdown(
  parts: { body: string; formatted: boolean }[]
): string {
  const content: JSONContent[] = []
  for (const { body, formatted } of parts) {
    if (!body.trim()) continue
    if (content.length) content.push(paragraph([]))
    content.push(
      ...(formatted
        ? (markdownToDoc(body).content ?? [])
        : splitLines(textNodes(body, {})))
    )
  }
  return docToMarkdown({ type: 'doc', content })
}

/**
 * What a copy of messages carries beside the text as shown: their Markdown,
 * which a paste into the composer reads back with the formatting, and
 * without reading a literal `*` as a marker.
 */
export function copiedFormats(
  messages: { body?: string; formatted?: number }[]
): Record<string, string> {
  const markdown = joinedMarkdown(
    messages.map((message) => ({
      body: message.body ?? '',
      formatted: Boolean(message.formatted),
    }))
  )
  return { [MARKDOWN_TYPE]: markdown }
}

/** The text an edit of a message starts from, in the composer's Markdown. */
export function editable(message: {
  body?: string
  formatted?: number
}): string {
  const body = message.body ?? ''
  return message.formatted ? body : plainToMarkdown(body)
}

function paragraph(content: JSONContent[]): JSONContent {
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' }
}

function blocksToNodes(blocks: FormattedBlock[]): JSONContent[] {
  const nodes: JSONContent[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'paragraph':
        // The stored body breaks lines with "\n"; the editor has a paragraph
        // per line, which is what Shift+Enter makes.
        nodes.push(...splitLines(inlineToNodes(block.children, {})))
        break
      case 'code':
        nodes.push({
          type: 'codeBlock',
          ...(block.text
            ? { content: [{ type: 'text', text: block.text }] }
            : {}),
        })
        break
      case 'quote': {
        const inner = blocksToNodes(block.children)
        nodes.push({
          type: 'blockquote',
          content: inner.length ? inner : [paragraph([])],
        })
        break
      }
      case 'list':
        nodes.push({
          type: block.ordered ? 'orderedList' : 'bulletList',
          ...(block.ordered ? { attrs: { start: block.start } } : {}),
          content: block.items.map((item) => ({
            type: 'listItem',
            content: [paragraph(inlineToNodes(item, {}).filter(isNode))],
          })),
        })
        break
    }
  }
  return nodes
}

// eslint-disable-next-line lingui/no-unlocalized-strings -- a debugging description, never shown
const LINE_BREAK = Symbol('line break')
type InlineNode = JSONContent | typeof LINE_BREAK

const isNode = (node: InlineNode): node is JSONContent => node !== LINE_BREAK

function toMarks(marks: Marks): JSONContent['marks'] {
  const list: NonNullable<JSONContent['marks']> = []
  if (marks.link) list.push({ type: 'link', attrs: { href: marks.link } })
  if (marks.bold) list.push({ type: 'bold' })
  if (marks.italic) list.push({ type: 'italic' })
  if (marks.strike) list.push({ type: 'strike' })
  return list.length ? list : undefined
}

function textNodes(text: string, marks: Marks): InlineNode[] {
  const nodes: InlineNode[] = []
  text.split('\n').forEach((line, index) => {
    if (index > 0) nodes.push(LINE_BREAK)
    // Read as lib/web reads a token: a `]` or backslash within the name is
    // escaped, and the name runs to the first `]` that is not.
    for (const part of mentionParts(line)) {
      const mark = toMarks(marks)
      if ('mention' in part) {
        nodes.push({
          type: 'mention',
          attrs: { id: part.mention, label: part.mention },
          ...(mark ? { marks: mark } : {}),
        })
      } else if (part.text) {
        nodes.push({
          type: 'text',
          text: part.text,
          ...(mark ? { marks: mark } : {}),
        })
      }
    }
  })
  return nodes
}

function inlineToNodes(nodes: FormattedInline[], marks: Marks): InlineNode[] {
  const out: InlineNode[] = []
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out.push(...textNodes(node.text, marks))
        break
      case 'code':
        // Tiptap's code mark stands alone.
        for (const [index, line] of node.text.split('\n').entries()) {
          if (index > 0) out.push(LINE_BREAK)
          if (line)
            out.push({ type: 'text', text: line, marks: [{ type: 'code' }] })
        }
        break
      case 'strong':
        out.push(...inlineToNodes(node.children, { ...marks, bold: true }))
        break
      case 'emphasis':
        out.push(...inlineToNodes(node.children, { ...marks, italic: true }))
        break
      case 'strike':
        out.push(...inlineToNodes(node.children, { ...marks, strike: true }))
        break
      case 'link':
        out.push(...inlineToNodes(node.children, { ...marks, link: node.href }))
        break
    }
  }
  return out
}

function splitLines(nodes: InlineNode[]): JSONContent[] {
  const paragraphs: JSONContent[] = []
  let line: JSONContent[] = []
  for (const node of nodes) {
    if (node === LINE_BREAK) {
      paragraphs.push(paragraph(line))
      line = []
    } else {
      line.push(node)
    }
  }
  paragraphs.push(paragraph(line))
  return paragraphs
}

// ---------------------------------------------------------------------------
// Document to Markdown

/** The stored message body for an editor document. */
export function docToMarkdown(doc: JSONContent): string {
  return blockLines(doc.content ?? [])
    .join('\n')
    .replace(/^\n+|\n+$/g, '')
}

function blockLines(nodes: JSONContent[]): string[] {
  const lines: string[] = []
  // The paragraphs since the last line a quote, list or code block wrote,
  // blank ones among them: the parser reads them as one.
  let run: Segment[][] = []
  // The content of the quotes side by side so far: they are written as one
  // quote, which the parser reads as one.
  let quoted: JSONContent[] = []
  const write = (block: string[]) => {
    if (!block.length) return
    lines.push(...paragraphLines(run), ...block)
    run = []
  }
  const endQuote = () => {
    if (!quoted.length) return
    write(blockLines(quoted).map((line) => (line ? `> ${line}` : '>')))
    quoted = []
  }
  for (const node of nodes) {
    if (node.type === 'blockquote') {
      quoted.push(...(node.content ?? []))
      continue
    }
    if (node.type === 'paragraph') {
      endQuote()
      run.push(toSegments(node.content ?? []))
      continue
    }
    // A block that writes nothing, such as a list of empty items, leaves
    // what is either side of it meeting.
    const block = otherLines(node)
    if (!block.length) continue
    endQuote()
    write(block)
  }
  endQuote()
  lines.push(...paragraphLines(run))
  return lines
}

/** The lines of a block other than a paragraph or quote. */
function otherLines(node: JSONContent): string[] {
  switch (node.type) {
    case 'codeBlock': {
      const text = (node.content ?? []).map((child) => child.text ?? '').join('')
      return ['```', ...text.split('\n'), '```']
    }
    case 'bulletList':
    case 'orderedList':
      return listLines(node)
    default:
      // Anything else a paste might carry: keep its text.
      if (node.content) return blockLines(node.content)
      return node.text ? [escapeBlockStart(node.text)] : []
  }
}

/**
 * The lines of a run of paragraphs. Each is written with the fewest markers
 * that read back right on its own line. Where the lines then read wrongly
 * together (an unmatched `*` on one closing on another), each is written
 * escaped instead, where that reads right on its line: escaped, a line has
 * no marker another can pair with. One check of the run, so a long message
 * costs no more to write on every key than its length.
 */
function paragraphLines(run: Segment[][]): string[] {
  const fewest = run.map((segments) =>
    escapeBlockStart(segmentMarkdown(segments))
  )
  if (runReads(fewest, run)) return fewest
  return run.map((segments, index) => {
    const escaped = escapeBlockStart(render(segments, 0, true))
    return sameReading(escaped, segments) ? escaped : fewest[index]
  })
}

/** Whether lines read back, as one paragraph, as the run they were written for. */
function runReads(lines: string[], run: Segment[][]): boolean {
  const joined: Segment[] = []
  run.forEach((segments, index) => {
    if (index) joined.push({ text: '\n', marks: {} })
    joined.push(...segments)
  })
  return sameReading(lines.join('\n'), joined)
}

/**
 * The stored format has no nested lists, so a nested list (from a paste)
 * comes out as further items of the same level, and whatever else an item
 * holds joins its first line as text, written and checked as that one line.
 */
function listLines(list: JSONContent): string[] {
  const ordered = list.type === 'orderedList'
  let number = Number(list.attrs?.start ?? 1) || 1
  const lines: string[] = []
  for (const item of list.content ?? []) {
    const joined: Segment[] = []
    const nested: string[] = []
    for (const child of item.content ?? []) {
      if (child.type === 'bulletList' || child.type === 'orderedList') {
        nested.push(...listLines(child))
        continue
      }
      const segments = flatSegments(child)
      if (!segments.length) continue
      if (joined.length) joined.push({ text: ' ', marks: {} })
      joined.push(...segments)
    }
    const text = segmentMarkdown(joined)
    const marker = ordered ? `${number++}. ` : '- '
    // An item needs text after its marker to read back as an item.
    if (text) lines.push(marker + text)
    lines.push(...nested)
  }
  return lines
}

/**
 * A block's text as segments on one line, its lines joined by spaces: a
 * code block's as code, anything else's with the marks its text carries.
 */
function flatSegments(node: JSONContent): Segment[] {
  if (node.type === 'paragraph') return toSegments(node.content ?? [])
  if (node.type === 'codeBlock') {
    const text = (node.content ?? [])
      .map((child) => child.text ?? '')
      .join('')
      .replace(/\s*\n\s*/g, ' ')
      .trim()
    return text ? [{ text, marks: { code: true } }] : []
  }
  const out: Segment[] = []
  for (const child of node.content ?? []) {
    const segments = flatSegments(child)
    if (!segments.length) continue
    if (out.length) out.push({ text: ' ', marks: {} })
    out.push(...segments)
  }
  if (!out.length && node.text) {
    out.push({ text: node.text, marks: nodeMarks(node) })
  }
  return out
}

function nodeMarks(node: JSONContent): Marks {
  const marks: Marks = {}
  for (const mark of node.marks ?? []) {
    if (mark.type === 'link' && typeof mark.attrs?.href === 'string') {
      marks.link = mark.attrs.href
    } else if (
      mark.type === 'bold' ||
      mark.type === 'italic' ||
      mark.type === 'strike' ||
      mark.type === 'code'
    ) {
      marks[mark.type] = true
    }
  }
  return marks
}

function toSegments(nodes: JSONContent[]): Segment[] {
  const segments: Segment[] = []
  for (const node of nodes) {
    if (node.type === 'text' && node.text) {
      segments.push({ text: node.text, marks: nodeMarks(node) })
    } else if (node.type === 'mention') {
      const label = String(node.attrs?.label ?? node.attrs?.id ?? '')
      if (label) {
        segments.push({
          text: mentionToken(label),
          mention: true,
          marks: nodeMarks(node),
        })
      }
    }
  }
  return segments
}

function segmentMarkdown(segments: Segment[]): string {
  const plain = render(segments, 0, false)
  if (sameReading(plain, segments)) return plain
  return render(segments, 0, true)
}

const ESCAPE = /[\\`*_~[\]]/g

/**
 * Inline Markdown for segments, one mark per level, outermost first. before
 * and after are the characters just outside these segments, which decide
 * whether a marker would sit inside a word.
 */
function render(
  segments: Segment[],
  level: number,
  escape: boolean,
  before = '',
  after = ''
): string {
  if (level === ORDER.length) {
    return segments
      .map((segment) =>
        segment.mention || !escape
          ? segment.text
          : segment.text.replace(ESCAPE, '\\$&')
      )
      .join('')
  }

  const mark = ORDER[level]
  const key = (segment: Segment) =>
    mark === 'link'
      ? (segment.marks.link ?? '')
      : segment.marks[mark]
        ? '1'
        : ''

  let out = ''
  let index = 0
  while (index < segments.length) {
    const groupKey = key(segments[index])
    let end = index
    while (end < segments.length && key(segments[end]) === groupKey) end++
    const group = segments.slice(index, end)

    // Whole characters, as the parser reads them: a letter outside the
    // Basic Multilingual Plane is two UTF-16 units.
    const groupBefore =
      Array.from(segments[index - 1]?.text ?? '').pop() ?? before
    const point = segments[end]?.text.codePointAt(0)
    const groupAfter = point === undefined ? after : String.fromCodePoint(point)
    if (!groupKey) {
      out += render(group, level + 1, escape, groupBefore, groupAfter)
    } else if (mark === 'code') {
      out += codeSpan(group.map((segment) => segment.text).join(''))
    } else {
      const inner = render(group, level + 1, escape, groupBefore, groupAfter)
      out += wrap(inner, mark, groupKey, groupBefore, groupAfter)
    }
    index = end
  }
  return out
}

function wrap(
  inner: string,
  mark: MarkName,
  href: string,
  before: string,
  after: string
): string {
  // Markers must touch text: spaces at either end move outside them.
  const lead = /^\s*/.exec(inner)![0]
  const core = inner.slice(lead.length).trimEnd()
  const trail = inner.slice(lead.length + core.length)
  if (!core) return inner

  if (mark === 'link') return `${lead}[${core}](${destination(href)})${trail}`

  if (mark === 'italic') {
    // `_` cannot open or close inside a word in the stored format, so
    // italics on part of a word are dropped rather than written as stray
    // underscores.
    const touchesWord =
      (!lead && WORD.test(before)) || (!trail && WORD.test(after))
    if (touchesWord) return inner
  }

  const marker = mark === 'bold' ? '**' : mark === 'italic' ? '_' : '~~'
  return `${lead}${marker}${core}${marker}${trail}`
}

// What the parser takes as a link's address: no space, and parentheses only
// in balanced pairs one deep.
const DESTINATION = /^[^\s()]*(?:\([^\s()]*\)[^\s()]*)*$/

/**
 * A link's address as written: as it is where the parser reads it back
 * whole, else with its spaces and parentheses percent-encoded, which a
 * browser reads as the same address.
 */
function destination(href: string): string {
  if (DESTINATION.test(href)) return href
  return href.replace(/[\s()]/gu, (char) =>
    char === '(' ? '%28' : char === ')' ? '%29' : encodeURIComponent(char)
  )
}

function codeSpan(text: string): string {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length)
  )
  const fence = '`'.repeat(longest + 1)
  // One space of padding keeps a backtick at either end out of the fence;
  // the parser strips it again.
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

// ---------------------------------------------------------------------------
// Checking a line reads back as written

/** Each character of the text, with a key for the marks it carries. */
function characterKeys(segments: Segment[]): [string, string[]] {
  let text = ''
  const keys: string[] = []
  for (const segment of segments) {
    text += segment.text
    for (const char of segment.text) {
      keys.push(markKey(segment.marks, char))
    }
  }
  return [text, keys]
}

function markKey(marks: Marks, char: string): string {
  // Spaces move outside markers when written, so their marks do not count.
  if (/\s/.test(char)) return ''
  return [
    marks.link ? `link:${destination(marks.link)}` : '',
    marks.bold ? 'b' : '',
    marks.italic ? 'i' : '',
    marks.strike ? 's' : '',
    marks.code ? 'c' : '',
  ].join('|')
}

function parsedSegments(nodes: FormattedInline[], marks: Marks): Segment[] {
  const out: Segment[] = []
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out.push({ text: node.text, marks })
        break
      case 'code':
        out.push({ text: node.text, marks: { code: true } })
        break
      case 'strong':
        out.push(...parsedSegments(node.children, { ...marks, bold: true }))
        break
      case 'emphasis':
        out.push(...parsedSegments(node.children, { ...marks, italic: true }))
        break
      case 'strike':
        out.push(...parsedSegments(node.children, { ...marks, strike: true }))
        break
      case 'link':
        out.push(
          ...parsedSegments(node.children, { ...marks, link: node.href })
        )
        break
    }
  }
  return out
}

function sameReading(markdown: string, segments: Segment[]): boolean {
  const [text, keys] = characterKeys(segments)
  const [readText, readKeys] = characterKeys(
    parsedSegments(parseInline(markdown), {})
  )
  if (text !== readText) return false
  // Italics inside a word are dropped on purpose (see wrap), so a character
  // that reads back without its italic still matches.
  return keys.every(
    (key, index) =>
      key === readKeys[index] || withoutItalic(key) === readKeys[index]
  )
}

function withoutItalic(key: string): string {
  const parts = key.split('|')
  if (parts.length === 5) parts[2] = ''
  return parts.join('|')
}
