import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { DocId } from '../../core/model/types'
import { drafts } from './drafts'

/**
 * Debounced autosave, for the page an editor is showing.
 *
 * What to write and when to try again is `SaveQueue`'s business, and what
 * becomes of it once the editor is gone is `Drafts`'. This only ties the draft
 * of a page to the life of its editor: going away, typically when changing
 * page, sends what is left without waiting for a pause in typing.
 */

export type { SaveState } from './saveQueue'

export function useAutosave(docId: DocId) {
  const [draft] = useState(() => drafts.of(docId))
  const { state, error } = useSyncExternalStore(
    useCallback((onChange: () => void) => draft.subscribe(onChange), [draft]),
    () => draft.status,
  )

  useEffect(() => draft.hold(), [draft])

  return { draft, state, error }
}

/**
 * Whether something typed in this window is not saved yet.
 *
 * Also true for a page that is closed, or behind the lock screen: the write
 * that failed there is kept until it can be done.
 */
export function useUnsavedDrafts(): boolean {
  return useSyncExternalStore(
    useCallback((onChange: () => void) => drafts.subscribe(onChange), []),
    () => drafts.unsaved,
  )
}
