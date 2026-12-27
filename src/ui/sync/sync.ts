/**
 * The notebook on a storage that belongs to the reader (GitHub, GitLab,
 * Codeberg, S3, WebDAV or a folder), with localkeep, which encrypts it end to
 * end under a key of its own: the setup code.
 *
 * Every device keeps its own vault, with its own passphrase; neither goes
 * there. What localkeep stores on this device is sealed under a key the vault
 * holds, so a keep exists only while the notebook is open.
 */

import { createKeep, KeepError, type Adapter, type Keep } from 'localkeep'
import { mergeContent, mergePages } from '../../core/model/merge'
import {
  fileKey,
  isReadable,
  pageKey,
  placeOf,
  type SyncedFile,
  type SyncedPage,
  type SyncedRecords,
} from '../../core/model/synced'
import { referencedBlobIds } from '../../core/model/blobs'
import { UNTITLED } from '../../core/model/types'
import type { Vault } from '../../core/vault'
import { drafts } from '../editor/drafts'
import { openVault, sync } from './switch'

export { mountPanel } from 'localkeep/panel'

const APP = { app: 'nook', schema: 1 }

/** Pages and files of this device that do not open: neither sent, nor taken for deleted. */
let unreadable: ReadonlySet<string> = new Set()
export const countUnreadable = (): number => unreadable.size

/** What came and this version cannot show. For one sync: the next may bring what it can. */
const refused = new Set<string>()

/**
 * The files of a page that comes back because it was changed elsewhere, after
 * it was deleted here and they were with it. For one sync, they are not
 * deleted there either: the next one brings them.
 */
const awaited = new Set<string>()

/**
 * Asks the other windows to save what is typed in them. A page to be deleted
 * where somebody is typing has then changed: it stays, with its pictures.
 */
const typing = new BroadcastChannel('nook.typing')
typing.addEventListener('message', () => {
  if (openVault()) void drafts.flush()
})
// Node keeps a process alive for an open channel.
;(typing as { unref?: () => void }).unref?.()
/** The time they take to do it. */
const SAVING_MS = 300

function filesOf(put: SyncedRecords): string[] {
  const texts = [...put.values()].flatMap((page) =>
    'content' in page ? [page.content, ...(page.history ?? []).map((past) => past.content)] : [],
  )
  return referencedBlobIds(texts).map(fileKey)
}

export function adapterOf(vault: Vault): Adapter {
  return {
    ...APP,
    // `writeSynced` compares under the lock that every window writes under.
    atomic: true,
    owns: (key) => (refused.has(key) ? undefined : placeOf(key) !== undefined),
    skip: (key) => unreadable.has(key) || refused.has(key) || awaited.has(key),
    label: (_key, value) => {
      const record = value as SyncedPage | SyncedFile
      return ('bytes' in record ? record.name : record.title) || UNTITLED
    },
    date: (_key, value) =>
      'bytes' in (value as object) ? undefined : (value as SyncedPage).updatedAt,
    merge(key, base, mine, theirs) {
      if (placeOf(key)?.kind !== 'page' || !isReadable(key, theirs)) return undefined
      return mergePages(base as SyncedPage | undefined, mine as SyncedPage, theirs as SyncedPage)
    },

    async read() {
      // What was just typed is not saved yet.
      await drafts.flush()
      const kept = await vault.readSynced()
      unreadable = kept.unreadable
      return new Map(kept.records)
    },

    async apply({ put, remove, expected, signal, wrote }) {
      await drafts.flush()
      const given = new Map<string, SyncedPage | SyncedFile>()
      for (const [key, value] of put) {
        if (isReadable(key, value)) given.set(key, value)
        else refused.add(key)
      }
      const touched = new Set([...given.keys(), ...remove].map((key) => placeOf(key)?.id ?? ''))
      // A page being typed in may be about to show a file that is to be deleted.
      const anyPage = remove.some((key) => placeOf(key)?.kind === 'file')
      if (remove.some((key) => placeOf(key)?.kind === 'page')) {
        // A BroadcastChannel only reaches this origin: it has no target to name.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        typing.postMessage('save')
        await new Promise((resolve) => setTimeout(resolve, SAVING_MS))
      }
      const outcome = await vault.writeSynced(
        { put: given satisfies SyncedRecords, remove, expected },
        () => {
          if (signal?.aborted) throw new KeepError('stopped')
          return !drafts.unsavedIn((id) => anyPage || touched.has(id))
        },
      )
      if (outcome === 'changed') return false
      const missing = filesOf(given).filter((key) => !given.has(key) && !awaited.has(key))
      const here = missing.length > 0 ? await vault.fileKeys() : new Set()
      const absent = missing.filter((key) => !here.has(key))
      for (const key of absent) awaited.add(key)
      if (outcome === 'written' && absent.length === 0) return true
      wrote?.()
      return false
    },
  }
}

/** Erases what localkeep keeps on this device. It needs no key: nothing of it is read. */
async function forgetAll(): Promise<void> {
  const closed: Adapter = {
    ...APP,
    read: () => Promise.reject(new KeepError('stopped')),
    apply: () => false,
  }
  const made = createKeep({ adapter: closed })
  await made.forget()
  await made.close()
}

let current: { readonly vault: Vault; readonly keep: Promise<Keep> } | undefined

/**
 * One per window, while the notebook is open. Rejects with `LostSyncKeyError`
 * when what this device keeps of the sync no longer opens; `anew` forgets it.
 */
export function getKeep({ anew = false } = {}): Promise<Keep> {
  const vault = openVault()
  if (!vault) return Promise.reject(new Error('The notebook is locked.'))
  if (current?.vault === vault) return current.keep

  const keep = vault.syncKey(forgetAll, { anew }).then((atRest) => {
    const made = createKeep({
      adapter: adapterOf(vault),
      atRest,
      courier: `${import.meta.env.BASE_URL}localkeep.html`,
    })
    made.subscribe(({ syncing }) => {
      if (syncing) return
      refused.clear()
      if (awaited.size === 0) return
      awaited.clear()
      // Asked for, and not only said to be needed: the sync may be a manual one.
      void made.sync()
    })
    vault.isSetAside = (id) => made.state.aside.some(({ key }) => key === pageKey(id))
    return made
  })
  const mine = { vault, keep }
  current = mine
  keep.catch(() => {
    if (current === mine) current = undefined
  })
  return keep
}

export async function closeKeep(): Promise<void> {
  const closing = current
  current = undefined
  unreadable = new Set()
  // Made while the notebook was being locked, it is closed all the same.
  const made = await closing?.keep.catch(() => undefined)
  await made?.close()
}

/** What the switch needs of it, whether the notebook is open or not. */
export const keep = {
  changed(): void {
    // Another window may have set it up since this one was opened; or erased it.
    if (!current && !sync.isSetUp()) return
    getKeep()
      .then((made) => made.changed())
      .catch(() => undefined)
  },
  async forget(): Promise<void> {
    // First: it stops what runs, here and in every window. Closing would wait
    // for a setup to end.
    await forgetAll()
    await closeKeep()
  },
}

// A sync may write in a page while something is typed in it.
drafts.join = (base, mine, theirs) =>
  sync.isSetUp() ? mergeContent(base, mine, theirs) : undefined
