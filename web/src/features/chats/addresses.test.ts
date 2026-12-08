// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { describe, expect, it, vi } from 'vitest'

vi.mock('@mochi/web', async (original) => ({
  ...(await original<typeof import('@mochi/web')>()),
  getAppPath: () => '/chat',
}))

import { attachmentAddress, messageAsset, personAsset } from './addresses'

const CHAT = '0123456789abcdef0123456789abcdef'
const ID = 'fedcba9876543210fedcba9876543210'
const PERSON = '1TestEntityAbcdefghijkmnopqrstuvwxyz23456789ABCDEF'

describe('chat addresses', () => {
  it('builds each address from its ids', () => {
    expect(attachmentAddress(CHAT, ID)).toBe(
      `/chat/${CHAT}/-/attachments/${ID}`
    )
    expect(attachmentAddress(CHAT, ID, 'preview')).toBe(
      `/chat/${CHAT}/-/attachments/${ID}/preview`
    )
    expect(messageAsset({ chat: CHAT, id: ID })).toBe(
      `/chat/${CHAT}/-/${ID}/asset`
    )
    expect(personAsset(PERSON, 'avatar')).toBe(
      `/chat/-/person/${PERSON}/asset/avatar`
    )
    expect(personAsset('abc123XYZ', 'style')).toBe(
      '/chat/-/person/abc123XYZ/asset/style'
    )
  })

  // The route serves a Mochi identity only: a person on another network is
  // given no address, and shows their initials, rather than a request the
  // route refuses.
  it.each([
    ['a fediverse actor', 'https://example.org/users/u'],
    ['a Bluesky identity', 'did:plc:abc'],
    ['a Matrix address', '@ann:matrix.org'],
  ])('gives no person address for %s', (_name, person) => {
    expect(personAsset(person, 'avatar')).toBeUndefined()
  })

  it('gives no address for an id that cannot be one segment', () => {
    for (const hostile of ['.', '..', '']) {
      expect(attachmentAddress(hostile, ID)).toBeUndefined()
      expect(attachmentAddress(CHAT, hostile)).toBeUndefined()
      expect(messageAsset({ chat: CHAT, id: hostile })).toBeUndefined()
      expect(personAsset(hostile, 'style')).toBeUndefined()
    }
  })

  // Core keeps an encoded slash inside its segment, so an id a member chose to
  // climb out of the route stays in the one segment it was given.
  it('keeps a climb or a query inside its segment', () => {
    expect(messageAsset({ chat: CHAT, id: 'x?y=1' })).toBe(
      `/chat/${CHAT}/-/x%3Fy%3D1/asset`
    )
    expect(messageAsset({ chat: CHAT, id: '../delete' })).toBe(
      `/chat/${CHAT}/-/..%2Fdelete/asset`
    )
    expect(attachmentAddress(CHAT, 'a/b')).toBe(
      `/chat/${CHAT}/-/attachments/a%2Fb`
    )
    // A person's id is checked for its shape, so a climb there has no address.
    expect(personAsset('../delete', 'style')).toBeUndefined()
  })
})
