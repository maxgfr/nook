import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { Vault } from '../../core/vault'
import type { VaultIndex } from '../../core/model/types'
import { drafts } from '../editor/drafts'

/**
 * Opens the vault once for the whole application and makes it available.
 *
 * The subscription goes through `useSyncExternalStore`: the vault reports its
 * changes with a plain callback, knowing nothing about React. That is what lets
 * `src/core` stay an ordinary TypeScript library, testable without a render.
 *
 * Locking is handled here rather than in the vault, because "locked" is a state
 * of the *session*, not of the data. Locking simply drops the instance; the key
 * goes with it, and nothing on disk changes.
 */

type State =
  | { readonly status: 'opening' }
  | { readonly status: 'locked'; readonly error?: string }
  | { readonly status: 'ready'; readonly vault: Vault }
  | { readonly status: 'failed'; readonly error: Error }

/** What the application shows while the vault is not open yet. */
export type BootState = Exclude<State, { status: 'ready' }>

export type LockControls = {
  readonly unlock: (passphrase: string) => Promise<void>
  readonly lock: () => void
}

const VaultContext = createContext<Vault | null>(null)
const LockContext = createContext<LockControls | null>(null)

/** Minutes of inactivity before a passphrase vault locks itself. */
export const AUTO_LOCK_MINUTES = 15

export function VaultProvider({
  children,
  fallback: Fallback,
}: {
  children: ReactNode
  /**
   * A component, not a render function: an arrow function written in the
   * parent's JSX would create a brand-new component type on every render, and
   * React would remount its whole subtree each time.
   */
  fallback: ComponentType<{ state: BootState; controls: LockControls }>
}) {
  const [state, setState] = useState<State>({ status: 'opening' })
  /** Counts the openings: another window can force a new one. */
  const [opening, setOpening] = useState(0)

  const lock = useCallback(() => setState({ status: 'locked' }), [])

  const unlock = useCallback(async (passphrase: string) => {
    try {
      const vault = await Vault.unlock(passphrase)
      // Before anything reads a page: what was typed and could not be saved
      // when the notebook locked goes in first.
      drafts.saveIn(vault)
      setState({ status: 'ready', vault })
    } catch (cause) {
      setState({ status: 'locked', error: cause instanceof Error ? cause.message : String(cause) })
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    Vault.inspect()
      .then(async (protection) => {
        if (cancelled) return
        // A passphrase vault must not be opened here: there is nothing to open
        // it with until the user supplies the secret.
        if (protection?.kind === 'passphrase') {
          setState({ status: 'locked' })
          return
        }

        const vault = await Vault.open()
        // In strict mode React mounts the effect twice: the first opening is
        // cancelled and must be closed, otherwise two connections to the
        // database stay open and block any migration.
        if (cancelled) {
          vault.close()
          return
        }
        drafts.saveIn(vault)
        setState({ status: 'ready', vault })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            status: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          })
        }
      })

    return () => {
      cancelled = true
    }
    // `opening` is not read above: a new count is what asks for a new opening.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [opening])

  /*
   * A vault is closed when the screen stops using it — on locking, and on the
   * way out, not just when an opening is cancelled.
   *
   * From an effect rather than from `lock` itself, because the editor saves
   * what is left as it disappears and needs a vault to save it in. By the time
   * this runs, it has asked.
   *
   * On the way out too: this provider is also mounted by the reader when
   * someone imports a page they were sent, and importing then moves the
   * application to that page, which unmounts this one and mounts another. Two
   * live connections to the same database is not an error in itself, but
   * IndexedDB blocks a version upgrade while any are open, so the leak would
   * surface as a migration that hangs on the next release.
   */
  const vault = state.status === 'ready' ? state.vault : null
  useEffect(() => {
    if (!vault) return
    // Erased or given another passphrase in another window: start over, which
    // leads to the lock screen or to an empty notebook, whichever is true.
    const unsubscribe = vault.subscribe(() => {
      if (!vault.superseded) return
      setState({ status: 'opening' })
      setOpening((current) => current + 1)
    })
    return () => {
      unsubscribe()
      vault.close()
    }
  }, [vault])

  useSavingOnTheWayOut()

  const controls = useMemo<LockControls>(() => ({ unlock, lock }), [unlock, lock])
  // Followed rather than read once: turning the passphrase on or off changes
  // neither the vault nor anything else this component would redraw for.
  const protection = useSyncExternalStore(
    useCallback((onChange: () => void) => vault?.subscribe(onChange) ?? (() => {}), [vault]),
    () => vault?.protection.kind,
  )
  useAutoLock(protection === 'passphrase', lock)

  return (
    <LockContext value={controls}>
      {state.status === 'ready' ? (
        <VaultContext value={state.vault}>{children}</VaultContext>
      ) : (
        <Fallback state={state} controls={controls} />
      )}
    </LockContext>
  )
}

/**
 * Saves at the moments only a browser knows about: the tab goes to the
 * background or closes, and a pending timer will never fire. When the window is
 * about to close with something still unsaved, the browser asks before leaving.
 *
 * Here rather than in the editor, because a page can be closed, or locked, with
 * something in it that could not be written yet.
 */
function useSavingOnTheWayOut() {
  useEffect(() => {
    const onHidden = () => {
      // `visibilitychange` is the last reliable signal on mobile: `unload`
      // is not guaranteed there when the system closes the tab.
      if (document.visibilityState === 'hidden') void drafts.flush()
    }
    const onPageHide = () => void drafts.flush()
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!drafts.unsaved) return
      // Encrypting and writing takes longer than a closing page is given.
      void drafts.flush()
      event.preventDefault()
    }

    document.addEventListener('visibilitychange', onHidden)
    globalThis.addEventListener('pagehide', onPageHide)
    globalThis.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      globalThis.removeEventListener('pagehide', onPageHide)
      globalThis.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [])
}

/**
 * Locks the vault after a spell of inactivity.
 *
 * Only for passphrase vaults: locking a device-protected vault would ask for a
 * secret that does not exist, which is theatre rather than security.
 *
 * The timer restarts on real input, not on any event — a page scrolling under a
 * cat is not someone still working.
 */
function useAutoLock(enabled: boolean, lock: () => void) {
  useEffect(() => {
    if (!enabled) return

    let timer = setTimeout(lock, AUTO_LOCK_MINUTES * 60_000)
    const restart = () => {
      clearTimeout(timer)
      timer = setTimeout(lock, AUTO_LOCK_MINUTES * 60_000)
    }

    const events = ['keydown', 'pointerdown'] as const
    for (const event of events) globalThis.addEventListener(event, restart)

    return () => {
      clearTimeout(timer)
      for (const event of events) globalThis.removeEventListener(event, restart)
    }
  }, [enabled, lock])
}

export function useVault(): Vault {
  const vault = useContext(VaultContext)
  if (!vault) throw new Error('useVault must be called inside a <VaultProvider>.')
  return vault
}

/**
 * The vault if there is one, `null` otherwise.
 *
 * For components that render both inside the notebook and outside it — the
 * editor's blocks are shown again, read-only, when someone opens a page shared
 * with them, and that reader deliberately has no vault open. Throwing there
 * would be right for `useVault` and wrong here: the absence is expected, and
 * what changes is which actions the block offers.
 */
export function useOptionalVault(): Vault | null {
  return useContext(VaultContext)
}

export function useLockControls(): LockControls {
  const controls = useContext(LockContext)
  if (!controls) throw new Error('useLockControls must be called inside a <VaultProvider>.')
  return controls
}

/** Redraws the component on every change to the index. */
export function useVaultIndex(): VaultIndex {
  const vault = useVault()
  return useSyncExternalStore(
    useCallback((onChange: () => void) => vault.subscribe(onChange), [vault]),
    useCallback(() => vault.index, [vault]),
  )
}
