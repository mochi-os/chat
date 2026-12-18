// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { Editor, type JSONContent } from '@tiptap/core'
import Mention from '@tiptap/extension-mention'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { stripFormatting } from '@mochi/web/lib/text-format'
import {
  copiedFormats,
  docToMarkdown,
  editable,
  joinedMarkdown,
  MARKDOWN_TYPE,
  markdownToDoc,
  plainToMarkdown,
} from './markdown'

/** Every mark a document's text carries, in order. */
function marks(doc: JSONContent): string[] {
  const out: string[] = []
  const walk = (node: JSONContent) => {
    for (const mark of node.marks ?? []) out.push(mark.type)
    node.content?.forEach(walk)
  }
  walk(doc)
  return out
}

// The schema the composer uses, so documents are checked against it.
const editors: Editor[] = []
function editorWith(markdown: string): Editor {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({
        heading: false,
        horizontalRule: false,
        underline: false,
        hardBreak: false,
        trailingNode: false,
      }),
      Mention,
    ],
    content: markdownToDoc(markdown),
  })
  editors.push(editor)
  return editor
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy())
})

/** Markdown into the editor and straight back out. */
const roundTrip = (markdown: string) =>
  docToMarkdown(editorWith(markdown).getJSON())

describe('round trip through the editor', () => {
  it.each([
    'plain text',
    '**bold** _italic_ ~~gone~~ `code`',
    '**bold _and italic_**',
    'un**believ**able',
    'see [the docs](https://example.com/a_(b))',
    '[**bold label**](https://example.com)',
    'hi @[Ann Lee], see this',
    'one\ntwo\n\nfour',
    '- a\n- **b**',
    '3. c\n4. d',
    '> quoted\n> - with a list',
    '```\nconst a = **b**\n  indented\n```',
    'before\n```\ncode\n```\nafter',
    'snake_case_name and 2*3*4',
  ])('keeps %j', (markdown) => {
    expect(roundTrip(markdown)).toBe(markdown)
  })

  it('writes code holding a backtick with a longer fence', () => {
    const markdown = roundTrip('`` a ` b ``')
    expect(markdown).toBe('``a ` b``')
    const code = editorWith(markdown).getJSON().content?.[0].content?.[0]
    expect(code).toMatchObject({ text: 'a ` b', marks: [{ type: 'code' }] })
  })

  it('reads a list item formatted inside as such', () => {
    const editor = editorWith('- **b**')
    const doc: JSONContent = editor.getJSON()
    const item = doc.content?.[0].content?.[0]
    expect(item?.type).toBe('listItem')
    expect(item?.content?.[0].content?.[0].marks).toEqual([{ type: 'bold' }])
  })

  it('reads a mention as a mention node', () => {
    const json = editorWith('hi @[Ann Lee]').getJSON()
    expect(json.content?.[0].content?.[1]).toMatchObject({
      type: 'mention',
      attrs: { label: 'Ann Lee' },
    })
  })

  // A name holding a bracket travels escaped, as lib/web's mention list
  // writes it, and comes back whole.
  it('reads and writes a mention whose name holds a bracket', () => {
    const json = editorWith('hi @[a\\] b]').getJSON()
    expect(json.content?.[0].content?.[1]).toMatchObject({
      type: 'mention',
      attrs: { label: 'a] b' },
    })
    expect(roundTrip('hi @[a\\] b]')).toBe('hi @[a\\] b]')
  })
})

describe('docToMarkdown', () => {
  it('writes formatting applied in the editor', () => {
    const editor = editorWith('make this bold')
    editor.commands.setTextSelection({ from: 11, to: 15 })
    editor.commands.toggleBold()
    expect(docToMarkdown(editor.getJSON())).toBe('make this **bold**')
  })

  it('keeps spaces outside the markers', () => {
    const editor = editorWith('a bold word')
    editor.commands.setTextSelection({ from: 2, to: 8 })
    editor.commands.toggleBold()
    expect(docToMarkdown(editor.getJSON())).toBe('a **bold** word')
  })

  it('escapes characters typed literally, so they stay literal', () => {
    const typed = editorWith('')
    typed.commands.insertContent('*not italic* and [x](https://a.b)')
    const markdown = docToMarkdown(typed.getJSON())
    expect(markdown).toBe('\\*not italic\\* and \\[x\\](https://a.b)')
    expect(roundTrip(markdown)).toBe(markdown)
  })

  it('escapes a paragraph that would read as a list or quote', () => {
    const typed = editorWith('')
    typed.commands.insertContent('- not a list')
    expect(docToMarkdown(typed.getJSON())).toBe('\\- not a list')
  })

  it('drops italics inside a word, which the stored format cannot hold', () => {
    const editor = editorWith('unbelievable')
    editor.commands.setTextSelection({ from: 3, to: 9 })
    editor.commands.toggleItalic()
    expect(docToMarkdown(editor.getJSON())).toBe('unbelievable')
  })

  it('flattens nested lists to one level', () => {
    expect(
      docToMarkdown({
        type: 'doc',
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
                  {
                    type: 'bulletList',
                    content: [
                      {
                        type: 'listItem',
                        content: [
                          {
                            type: 'paragraph',
                            content: [{ type: 'text', text: 'b' }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      })
    ).toBe('- a\n- b')
  })

  it('writes an empty editor as an empty body', () => {
    expect(docToMarkdown(editorWith('').getJSON())).toBe('')
  })

  it('keeps markers typed on two lines from pairing across them', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a *b' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'c* d' }] },
      ],
    }
    const editor = editorWith(docToMarkdown(doc))
    expect(shown(editor)).toBe('a *b\nc* d')
    expect(marked(editor)).toBe(false)
  })

  it('escapes an earlier line whose backtick a later code span would close', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a `b' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'x', marks: [{ type: 'code' }] }],
        },
      ],
    }
    const blocks = markdownToDoc(docToMarkdown(doc)).content ?? []
    expect(blocks[0].content).toEqual([{ type: 'text', text: 'a `b' }])
    expect(blocks[1].content).toEqual([
      { type: 'text', text: 'x', marks: [{ type: 'code' }] },
    ])
  })

  it("reads a list item's paragraphs as the one line they are written as", () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'a *b' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'c* d' }] },
              ],
            },
          ],
        },
      ],
    }
    expect(docToMarkdown(doc)).toBe('- a \\*b c\\* d')
  })

  it.each([
    ['https://a.com/x y', 'https://a.com/x%20y'],
    ['https://a.com/x)y', 'https://a.com/x%29y'],
    ['https://a.com/A_(b_(c))', 'https://a.com/A_%28b_%28c%29%29'],
    ['https://en.wikipedia.org/wiki/A_(b)', 'https://en.wikipedia.org/wiki/A_(b)'],
  ])('writes a link to %j so it reads back as a link', (href, written) => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see', marks: [{ type: 'link', attrs: { href } }] },
          ],
        },
      ],
    }
    const markdown = docToMarkdown(doc)
    expect(markdown).toBe(`[see](${written})`)
    const node = markdownToDoc(markdown).content?.[0].content?.[0]
    expect(node?.text).toBe('see')
    expect(node?.marks).toEqual([{ type: 'link', attrs: { href: written } }])
  })
})

// The text of an editor document as the reader sees it: its lines, with each
// mention as its token, whatever marks they carry.
function shown(editor: Editor): string {
  const blocks: JSONContent[] = editor.getJSON().content ?? []
  return blocks
    .map((block) =>
      ((block.content ?? []) as JSONContent[])
        .map((node) =>
          node.type === 'mention'
            ? `@[${String(node.attrs?.label)}]`
            : (node.text ?? '')
        )
        .join('')
    )
    .join('\n')
}

const marked = (editor: Editor) =>
  JSON.stringify(editor.getJSON()).includes('"marks"') ||
  (editor.getJSON().content ?? []).some((block) => block.type !== 'paragraph')

describe('plainToMarkdown', () => {
  it.each([
    'plain text',
    '**not bold** and _not italic_ ~~kept~~ `not code`',
    'snake_case_name and 2*3*4',
    '> not a quote',
    '- not a list\n1. nor this',
    '```\nnot a fence\n```',
    '[not a link](https://example.com)',
    'a \\ backslash and \\* one before a star',
    'hi @[Ann Lee], see this',
    'one\ntwo',
    // Markers the parser would pair across lines of one paragraph.
    'a `b\nc` d',
    '*a\nb*',
    'run `npm install\nthen `npm start`',
    'a *b\n\nc* d',
    '~~a\nb~~ and _c\nd_',
  ])('opens %j in the editor as typed, with no formatting', (text) => {
    const markdown = plainToMarkdown(text)
    const editor = editorWith(markdown)
    expect(shown(editor)).toBe(text)
    expect(marked(editor)).toBe(false)
    // Saved untouched, it is the same text again.
    expect(roundTrip(markdown)).toBe(markdown)
  })

  it("escapes a run's literal markers where they pair across its lines", () => {
    expect(plainToMarkdown('snake_case\n*a\nb*')).toBe('snake\\_case\n\\*a\nb\\*')
    const long = Array.from({ length: 400 }, (_, index) =>
      index % 2 ? `see note${index}* below` : `Prices *may change ${index}`
    ).join('\n')
    const markdown = plainToMarkdown(long)
    expect(marks(markdownToDoc(markdown))).toEqual([])
    expect(stripFormatting(markdown)).toBe(long)
  })

  it('leaves text the formatting reads as typed unchanged', () => {
    expect(plainToMarkdown('plain text, @[Ann] too')).toBe(
      'plain text, @[Ann] too'
    )
  })
})

// What the parser reads as one paragraph is checked as one, wherever the
// document's blocks put its lines.
describe('lines the parser reads together', () => {
  const p = (text: string): JSONContent => ({
    type: 'paragraph',
    content: [{ type: 'text', text }],
  })
  const italics = (doc: JSONContent) =>
    marks(markdownToDoc(docToMarkdown(doc)))

  it('checks quotes side by side as the one quote they are written as', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'blockquote', content: [p('a *b')] },
        { type: 'blockquote', content: [p('c* d')] },
      ],
    }
    expect(italics(doc)).toEqual([])
    expect(stripFormatting(docToMarkdown(doc))).toBe('a *b\nc* d')
  })

  it('checks lines either side of a list that writes nothing together', () => {
    const doc = {
      type: 'doc',
      content: [
        p('a *b'),
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
        p('c* d'),
      ],
    }
    expect(italics(doc)).toEqual([])
    expect(stripFormatting(docToMarkdown(doc))).toBe('a *b\nc* d')
  })

  it("checks a list item's code beside its text as the one line it joins", () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p('a *b'),
                { type: 'codeBlock', content: [{ type: 'text', text: 'x' }] },
                p('c* d'),
              ],
            },
          ],
        },
      ],
    }
    expect(italics(doc)).toEqual(['code'])
    expect(stripFormatting(docToMarkdown(doc))).toBe('• a *b x c* d')
  })

  it('reads a letter outside the Basic Multilingual Plane as part of a word', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '𝗵𝗲𝗹𝗹𝗼' },
            { type: 'text', text: 'world', marks: [{ type: 'italic' }] },
          ],
        },
      ],
    }
    expect(docToMarkdown(doc)).toBe('𝗵𝗲𝗹𝗹𝗼world')
  })
})

describe('joinedMarkdown', () => {
  it('writes bodies as one document, so markers cannot pair across them', () => {
    const markdown = joinedMarkdown([
      { body: 'a *b', formatted: false },
      { body: 'c* d', formatted: false },
    ])
    expect(marks(markdownToDoc(markdown))).toEqual([])
    expect(stripFormatting(markdown)).toBe('a *b\n\nc* d')
  })

  it('keeps formatted bodies formatted and plain ones as typed', () => {
    expect(
      joinedMarkdown([
        { body: '**Done**', formatted: true },
        { body: '', formatted: false },
        { body: '*not*', formatted: false },
      ])
    ).toBe('**Done**\n\n\\*not\\*')
  })

  it("carries a copy's Markdown under its own type", () => {
    expect(
      copiedFormats([{ body: '*x*', formatted: 0 }, { body: '_y_', formatted: 1 }])
    ).toEqual({ [MARKDOWN_TYPE]: '\\*x\\*\n\n_y_' })
  })
})

describe('editable', () => {
  it('starts an edit of a formatted message from its text', () => {
    expect(editable({ body: '**bold**', formatted: 1 })).toBe('**bold**')
  })

  it('starts an edit of a message written plain from its text escaped', () => {
    const text = editable({ body: '**not bold**', formatted: 0 })
    expect(shown(editorWith(text))).toBe('**not bold**')
    expect(editable({ body: '**not bold**' })).toBe(text)
  })
})
