// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { useEffect, useRef } from 'react'
import { matchRoot } from '../utils'

interface SearchThreadOptions<T> {
  // The search match chosen, and the thread it is a reply in: null for none,
  // or for a match on the main timeline.
  match: string | null
  thread: string | null
  // The messages the timeline holds, and the roots the search brought.
  loaded: readonly T[]
  roots: ReadonlyMap<string, T>
  open: (root: T) => void
}

/**
 * Open the thread of the search match the reader chose, once for each choice
 * of it. Until its root is found, among the messages loaded or the roots the
 * search brought, a change of either is looked through for it; once opened,
 * the panel is the reader's, and a message, reaction or receipt changing the
 * list does not open it again after they close it. Choosing a match again
 * does.
 */
export function useSearchThread<T extends { id: string }>({
  match,
  thread,
  loaded,
  roots,
  open,
}: SearchThreadOptions<T>) {
  const sought = useRef<{ match: string | null; opened: boolean }>({
    match: null,
    opened: false,
  })
  useEffect(() => {
    const chosen = thread ? match : null
    if (sought.current.match !== chosen) {
      sought.current = { match: chosen, opened: false }
    }
    if (!chosen || sought.current.opened) return
    const root = matchRoot(thread, loaded, roots)
    if (!root) return
    sought.current.opened = true
    open(root)
  }, [match, thread, loaded, roots, open])
}
