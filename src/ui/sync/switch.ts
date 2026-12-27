/**
 * Whether this notebook is also kept on a storage of the reader's own.
 *
 * Everything else about it (`sync.ts`, and localkeep behind it) is loaded once
 * it is set up, or when its panel is opened. While it is off, Nook starts and
 * works as if none of it existed.
 */

import { syncSwitch } from 'localkeep/switch'
import type { Vault } from '../../core/vault'
import { drafts } from '../editor/drafts'

let loading: Promise<typeof import('./sync')> | undefined
let open: Vault | null = null

export const sync = syncSwitch('nook', () => (loading = import('./sync')))

drafts.synced = sync.isSetUp

/** The notebook this window has open, `null` behind the lock screen. */
export const openVault = (): Vault | null => open

/** Syncs this notebook for as long as it is open. Returns what to call when it no longer is. */
export function syncWhileOpen(vault: Vault): () => void {
  open = vault
  const stop = vault.onWrite(() => sync.changed())
  if (sync.isSetUp()) {
    // What fails here is said by the panel, and tried again at the next change.
    void sync
      .load()
      .then(({ getKeep }) => getKeep())
      .catch(() => undefined)
  }
  return () => {
    stop()
    open = null
    void loading?.then(({ closeKeep }) => closeKeep()).catch(() => undefined)
  }
}
