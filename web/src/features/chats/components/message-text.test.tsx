// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MessageText } from './message-text'

describe('MessageText', () => {
  it('draws a mention inside bold text as a pill', () => {
    const { container } = render(
      <MessageText body='**hi @[Ann Lee]**' formatted isSent={false} />
    )
    const pill = container.querySelector('strong span')
    expect(pill?.textContent).toBe('@Ann Lee')
    expect(container.textContent).toBe('hi @Ann Lee')
  })

  it('draws a mention whose name holds a bracket whole', () => {
    const { container } = render(
      <MessageText body={'hi @[a\\] b] there'} formatted isSent={false} />
    )
    expect(container.querySelector('.font-medium')?.textContent).toBe('@a] b')
    expect(container.textContent).toBe('hi @a] b there')
  })

  it('keeps a mention token as text inside code', () => {
    const { container } = render(
      <MessageText body='`@[Ann]`' formatted isSent={false} />
    )
    expect(container.querySelector('code')?.textContent).toBe('@[Ann]')
    expect(container.querySelector('code span')).toBeNull()
  })

  it('highlights a search hit inside formatting', () => {
    const { container } = render(
      <MessageText
        body='see _the plan_ and `plan.md`'
        formatted
        isSent
        highlight={{ query: 'plan', active: true }}
      />
    )
    expect(container.querySelector('em span')?.textContent).toBe('plan')
    expect(container.querySelector('code span')?.textContent).toBe('plan')
  })

  it('leaves plain text as it was', () => {
    const { container } = render(
      <MessageText body={'snake_case_name\n2*3*4'} formatted isSent={false} />
    )
    expect(container.textContent).toBe('snake_case_name\n2*3*4')
    expect(container.querySelector('em, strong')).toBeNull()
  })

  // Written before the composer, or by a client without it: what was typed
  // is what shows.
  it('shows a message written plain as typed, markers and all', () => {
    const { container } = render(
      <MessageText
        body={'**not bold** and _x_\n> not a quote @[Ann]'}
        formatted={false}
        isSent={false}
      />
    )
    expect(container.textContent).toBe(
      '**not bold** and _x_\n> not a quote @Ann'
    )
    expect(container.querySelector('em, strong, blockquote')).toBeNull()
    expect(container.querySelector('.font-medium')?.textContent).toBe('@Ann')
  })

  it('highlights a search hit in a message written plain', () => {
    const { container } = render(
      <MessageText
        body='the *plan*'
        formatted={false}
        isSent={false}
        highlight={{ query: 'plan', active: false }}
      />
    )
    expect(container.textContent).toBe('the *plan*')
    expect(container.querySelector('span')?.textContent).toBe('plan')
  })
})
