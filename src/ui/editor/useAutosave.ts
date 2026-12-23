import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { SaveQueue, type SaveState } from './saveQueue'

/**
 * Debounced autosave, tied to the life of the page being edited.
 *
 * What to write and when to try again is `SaveQueue`'s business. This adds the
 * moments only a browser knows about:
 *
 *   - the tab goes to the background or closes, and a pending timer will never
 *     fire;
 *   - the component goes away, typically when changing page;
 *   - the window is about to close with something still unsaved: the browser
 *     then asks before leaving.
 */

export type { SaveState } from './saveQueue'

export function useAutosave<Patch extends object>(save: (patch: Patch) => Promise<unknown>) {
  const [state, setState] = useState<SaveState>('saved')
  const [error, setError] = useState<unknown>(null)
  const [queue] = useState(
    () =>
      new SaveQueue<Patch>(save, {
        onState: (next, cause) => {
          setState(next)
          if (next === 'error') setError(cause)
        },
      }),
  )

  // The save function changes identity on every render. Handed over after the
  // render is committed: a render React discards must not decide where the next
  // save goes.
  useLayoutEffect(() => queue.writeWith(save))

  useEffect(() => {
    const onHidden = () => {
      // `visibilitychange` is the last reliable signal on mobile: `unload`
      // is not guaranteed there when the system closes the tab.
      if (document.visibilityState === 'hidden') void queue.flush()
    }
    const onPageHide = () => void queue.flush()
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!queue.unsaved) return
      // Encrypting and writing takes longer than a closing page is given.
      void queue.flush()
      event.preventDefault()
    }

    document.addEventListener('visibilitychange', onHidden)
    globalThis.addEventListener('pagehide', onPageHide)
    globalThis.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      globalThis.removeEventListener('pagehide', onPageHide)
      globalThis.removeEventListener('beforeunload', onBeforeUnload)
      queue.release()
    }
  }, [queue])

  const schedule = useCallback((patch: Partial<Patch>) => queue.schedule(patch), [queue])
  const flush = useCallback(() => queue.flush(), [queue])
  const isUnsaved = useCallback(() => queue.unsaved, [queue])

  return { state, error: state === 'error' ? error : null, schedule, flush, isUnsaved }
}
