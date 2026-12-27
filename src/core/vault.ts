/**
 * The vault — the only API the interface consumes.
 *
 * Everything underneath (IndexedDB, pqbox, the tree, the migrations) is a
 * detail `src/ui` is not allowed to know. A test enforces it: see
 * `core/architecture.test.ts`.
 *
 * Two guarantees are kept here, and nowhere else:
 *
 * 1. **The index and the documents never diverge.** Every mutation encrypts
 *    what it must write, *then* writes the document and the index in a
 *    single transaction. A crash at the wrong moment leaves the previous
 *    state, never an index referencing a missing document.
 *
 * 2. **The index lives in memory, decrypted once.** The sidebar, the command
 *    palette and the breadcrumbs therefore never have to decrypt a document
 *    in order to render.
 *
 * Several windows may have the same notebook open. Each holds its own copy of
 * the index, so every operation takes a lock shared by all of them and first
 * adopts whatever another window has written — see `#serialised`.
 */

import { DecryptionError, open, openJson, seal, sealJson, type Envelope } from './crypto/envelope'
import {
  createVault,
  generateMasterKey,
  openVault,
  passphraseProtection,
  protectionEntries,
  readVaultMeta,
  unlockVault,
  type MasterKey,
  type Protection,
  type VaultMeta,
} from './crypto/keys'
import { defaultKdfParams } from './crypto/kdf'
import {
  listKeys,
  openDatabase,
  read,
  requestPersistentStorage,
  writeBatch,
  type BatchEntry,
} from './storage/idb'
import { withVaultLock } from './storage/lock'
import { surveyStorage, wipeEverything, type StorageSurvey } from './storage/wipe'
import { fromBase64, toBase64 } from './base64'
import { checkedExport, renamed } from './exportFile'
import { referencedBlobIds } from './model/blobs'
import type { SharedFile } from './share'
import { buildFacets, type DocFacets } from './model/facets'
import {
  childrenOf,
  descendantIdsOf,
  docOrThrow,
  moveDoc,
  nextOrder,
  removeAll,
  rooted,
  upsert,
} from './model/tree'
import {
  fileKey,
  pageKey,
  idsOf,
  placeOf,
  same,
  type SyncedChanges,
  type SyncedFile,
  type SyncedPage,
  type SyncedRecords,
} from './model/synced'
import {
  EMPTY_INDEX,
  INDEX_SCHEMA,
  newId,
  nextHistory,
  snapshotNow,
  UNTITLED,
  type Doc,
  type DocId,
  type DocSummary,
  type JsonValue,
  type Snapshot,
  type SnapshotMode,
  type VaultIndex,
} from './model/types'

const INDEX_KEY = 'index'
const indexContext = () => `index/${INDEX_KEY}`
const docContext = (id: DocId) => `docs/${id}`
const blobContext = (id: string) => `blobs/${id}`

/** Seals what the sync stores on this device: its settings, its safety copies. */
const SYNC_KEY = 'syncKey'
const syncKeyContext = () => `meta/${SYNC_KEY}`

/**
 * A file kept in the vault.
 *
 * Bytes travel as a plain array because that is what survives being encrypted,
 * stored and exported without a second representation to keep in step.
 */
export type StoredBlob = {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly bytes: readonly number[]
}

/** Content of a fresh document: an empty paragraph, ready for the caret. */
const EMPTY_CONTENT: JsonValue = []

export type VaultExport = {
  readonly format: 'nook-export'
  readonly version: 1
  readonly exportedAt: string
  readonly docs: readonly Doc[]
  /** Absent in exports written before files were supported. */
  readonly blobs?: readonly StoredBlob[]
}

/**
 * `replace` erases the vault before importing; `merge` keeps what is there and
 * reassigns an identifier to documents that would collide. There is no default
 * mode: overwriting notes must always be an explicit choice.
 */
export type ImportMode = 'replace' | 'merge'

export type SaveOptions = {
  readonly snapshot?: SnapshotMode
  readonly intervalMs?: number
  /**
   * The content this edit started from. When the stored page no longer holds
   * it, another window has written in between, and what is about to be replaced
   * is kept as a snapshot whatever the automatic rule says.
   */
  readonly base?: JsonValue
  /**
   * Joins this edit and the one written in between, `undefined` when they do
   * not go together. Given while the notebook is synced: what came from another
   * device then stays on the page.
   */
  readonly merge?: (base: JsonValue, mine: JsonValue, theirs: JsonValue) => JsonValue | undefined
  /**
   * The page as its editor had it. When a sync has deleted it meanwhile, it is
   * made again from this, with the edit: what was being typed is not lost.
   */
  readonly gone?: Doc
}

/**
 * What may actually be sitting on disk. A vault created before schema 2 has no
 * facets; `Vault.open` upgrades it by reading every document once.
 */
type LegacyDocs = Readonly<Record<DocId, DocSummary>>
type StoredIndex =
  | VaultIndex
  | { readonly schema: 1; readonly docs: LegacyDocs }
  | { readonly schema: 2; readonly docs: LegacyDocs; readonly facets: VaultIndex['facets'] }

/**
 * Presents an older index in the current shape.
 *
 * Missing pieces get their empty value rather than a guess: facets are then
 * rebuilt from the documents, and an unplaced page simply falls back to the
 * automatic layout.
 */
function upgraded(stored: StoredIndex): VaultIndex {
  if (stored.schema === INDEX_SCHEMA) return stored
  return {
    schema: INDEX_SCHEMA,
    docs: stored.docs,
    facets: stored.schema === 2 ? stored.facets : {},
    positions: {},
  }
}

/**
 * This window can no longer read the notebook: another one erased it, or put it
 * behind a different passphrase. Only opening it again helps.
 */
export class SupersededVaultError extends Error {
  override readonly name = 'SupersededVaultError'
}

/**
 * What the sync stores on this device no longer opens: a window still running
 * an earlier release has changed the passphrase without knowing of it.
 */
export class LostSyncKeyError extends Error {
  override readonly name = 'LostSyncKeyError'
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false
  for (let at = 0; at < a.length; at++) if (a[at] !== b[at]) return false
  return true
}

function contextFor(store: string, key: string): string {
  return store === 'blobs' ? blobContext(key) : docContext(key)
}

function withFacets(index: VaultIndex, id: DocId, facets: DocFacets): VaultIndex {
  return { ...index, facets: { ...index.facets, [id]: facets } }
}

function withoutFacets(index: VaultIndex, ids: readonly DocId[]): VaultIndex {
  const facets = { ...index.facets }
  const positions = { ...index.positions }
  for (const id of ids) {
    delete facets[id]
    delete positions[id]
  }
  return { ...index, facets, positions }
}

export class Vault {
  // Fields declared then assigned rather than constructor properties:
  // `erasableSyntaxOnly` forbids the latter, because they produce
  // code at runtime and therefore cannot simply be erased by a transpiler
  // transpiler that only strips types.
  readonly #db: IDBDatabase
  #key: MasterKey
  #meta: VaultMeta
  #index: VaultIndex
  readonly #listeners = new Set<() => void>()
  readonly #writers = new Set<() => void>()
  /**
   * The files, opened, once the notebook is synced: each sync reads them all,
   * and one is a long list of numbers to parse. What a file holds never changes.
   */
  readonly #files = new Map<string, SyncedPage | SyncedFile>()
  /** Pages deleted from this window: what was still typed in one goes with it. */
  readonly #deleted = new Set<DocId>()
  /**
   * Whether the sync still has another version of a page, to be put back. The
   * files of that page then stay when it is deleted.
   */
  isSetAside: (id: DocId) => boolean = () => false
  /** Tail of the queue every key-using operation joins — see `#serialised`. */
  #queue: Promise<void> = Promise.resolve()
  /** Keys whose bytes have been zeroed. Using one is a bug, and fails loudly. */
  readonly #retired = new WeakSet<MasterKey>()
  /**
   * The index envelope this window last read or wrote. Its nonce is random, so
   * comparing the bytes says whether another window has written since, without
   * decrypting anything.
   */
  #seen: Uint8Array | undefined
  #superseded = false
  /** Erased from this very window, which knows and shows what remains. */
  #erased = false
  /** Tells the other windows to look again. Absent where unsupported. */
  readonly #channel: BroadcastChannel | null

  private constructor(
    db: IDBDatabase,
    key: MasterKey,
    meta: VaultMeta,
    index: VaultIndex,
    seen: Uint8Array | undefined,
  ) {
    this.#db = db
    this.#key = key
    this.#meta = meta
    this.#index = index
    this.#seen = seen
    this.#channel =
      typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`nook.vault.${db.name}`)
    if (this.#channel) {
      this.#channel.addEventListener('message', ({ data }) => {
        if (data === 'files') this.#files.clear()
        this.#noticeOthers()
      })
      // Node keeps a process alive for an open channel; a browser has no such
      // method, and no such problem.
      ;(this.#channel as { unref?: () => void }).unref?.()
    }
  }

  /**
   * Says how this device's vault is protected, without opening it.
   *
   * The interface needs this before it can decide what to show: a passphrase
   * vault must ask for the secret, and there is nothing to ask when no vault
   * exists yet.
   */
  static async inspect(databaseName?: string): Promise<Protection | null> {
    const db = await openDatabase(databaseName)
    try {
      return (await readVaultMeta(db))?.protection ?? null
    } finally {
      db.close()
    }
  }

  static async unlock(passphrase: string, databaseName?: string): Promise<Vault> {
    return Vault.#opened(databaseName, (db) => unlockVault(db, passphrase))
  }

  /**
   * True once another window has erased this notebook or changed its passphrase.
   * Every operation then fails; the interface has to open the vault again.
   */
  get superseded(): boolean {
    return this.#superseded
  }

  get protection(): Protection {
    return this.#meta.protection
  }

  /** Opens this device's vault, or creates it on the very first launch. */
  static async open(databaseName?: string): Promise<Vault> {
    // Requested as soon as we open, before any write: a refusal blocks nothing,
    // it only makes the notes evictable after a long spell of inactivity.
    void requestPersistentStorage()

    // Under the lock, so that two windows opened together on a first launch
    // cannot both find no vault and each write a key of its own.
    return Vault.#opened(
      databaseName,
      async (db) => (await openVault(db)) ?? (await createVault(db)),
    )
  }

  static async #opened(
    databaseName: string | undefined,
    keyFor: (db: IDBDatabase) => Promise<MasterKey>,
  ): Promise<Vault> {
    const db = await openDatabase(databaseName)
    try {
      return await withVaultLock(db.name, async () => Vault.#load(db, await keyFor(db)))
    } catch (cause) {
      // A mistyped passphrase must not leave a connection behind each time.
      db.close()
      throw cause
    }
  }

  static async #load(db: IDBDatabase, key: MasterKey): Promise<Vault> {
    const meta = await readVaultMeta(db)
    if (!meta) throw new Error('The vault record disappeared while opening.')

    const stored = await read<Envelope>(db, 'index', INDEX_KEY)
    const onDisk = stored ? await openJson<StoredIndex>(key, stored, indexContext()) : EMPTY_INDEX

    const vault = new Vault(db, key, meta, upgraded(onDisk), stored?.ct)
    // Facets are derived data, so an older vault is repaired by recomputing
    // them rather than by a migration that could get them wrong.
    if (onDisk.schema !== INDEX_SCHEMA) await vault.#rebuildFacets()
    return vault
  }

  get index(): VaultIndex {
    return this.#index
  }

  /** Tells the interface it must redraw. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Told of what this window writes and another device may want. Not of what
   * came from one, nor of what another window wrote.
   */
  onWrite(listener: () => void): () => void {
    this.#writers.add(listener)
    return () => this.#writers.delete(listener)
  }

  children(parentId: DocId | null): DocSummary[] {
    return childrenOf(this.#index, parentId)
  }

  createDoc(options: { parentId?: DocId | null; title?: string } = {}): Promise<DocSummary> {
    return this.#serialised(async () => {
      const parentId = options.parentId ?? null
      const now = new Date().toISOString()
      const summary: DocSummary = {
        id: newId(),
        parentId,
        title: options.title ?? '',
        icon: null,
        createdAt: now,
        updatedAt: now,
        order: nextOrder(this.#index, parentId),
      }

      const next = withFacets(
        upsert(this.#index, summary),
        summary.id,
        buildFacets(summary.title, EMPTY_CONTENT),
      )
      await this.#commit(next, [
        {
          op: 'put',
          store: 'docs',
          key: summary.id,
          value: { ...summary, content: EMPTY_CONTENT },
        },
      ])
      return summary
    })
  }

  readDoc(id: DocId): Promise<Doc> {
    return this.#serialised(() => this.#readDoc(id))
  }

  async #readDoc(id: DocId): Promise<Doc> {
    const summary = docOrThrow(this.#index, id)
    const stored = await read<Envelope>(this.#db, 'docs', id)
    if (!stored) {
      throw new Error(`The content of document "${summary.title || UNTITLED}" cannot be found.`)
    }
    const doc = await openJson<Doc>(this.#liveKey(), stored, docContext(id))
    // Back since, from a file or a sync.
    this.#deleted.delete(id)
    // The index is authoritative for metadata: it is what
    // moves and renames update.
    return { ...doc, ...summary }
  }

  saveDoc(
    id: DocId,
    patch: { title?: string; icon?: string | null; content?: JsonValue },
    /**
     * How this save should treat the history. Defaults to the automatic rule
     * at its default interval; the interface passes whatever the reader chose
     * in Settings, and `restore` forces a snapshot — see `nextHistory`.
     */
    options: SaveOptions = {},
  ): Promise<DocSummary> {
    return this.#serialised(() => this.#saveDoc(id, patch, options))
  }

  async #saveDoc(
    id: DocId,
    patch: { title?: string; icon?: string | null; content?: JsonValue },
    options: SaveOptions,
  ): Promise<DocSummary> {
    const again = !this.#index.docs[id] && !this.#deleted.has(id) ? options.gone : undefined
    const current = again ?? (await this.#readDoc(id))
    const now = new Date()
    const writtenElsewhere =
      options.base !== undefined && JSON.stringify(options.base) !== JSON.stringify(current.content)
    const joined = writtenElsewhere
      ? options.merge?.(options.base, patch.content ?? options.base, current.content)
      : undefined
    const content = joined ?? patch.content
    // Only a content change is worth remembering; renaming a page is not the
    // kind of edit anyone needs to undo from a list of timestamps.
    const contentChanged =
      content !== undefined && JSON.stringify(content) !== JSON.stringify(current.content)
    // Joined, nothing is replaced that would have to be kept.
    const mode: SnapshotMode | undefined =
      writtenElsewhere && joined === undefined ? 'always' : options.snapshot

    const updated: Doc = {
      ...current,
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.icon === undefined ? {} : { icon: patch.icon }),
      ...(content === undefined ? {} : { content }),
      ...(contentChanged
        ? {
            history: nextHistory(current.history, current.content, now, {
              ...(mode === undefined ? {} : { mode }),
              ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
            }),
          }
        : {}),
      updatedAt: now.toISOString(),
    }

    const { content: _content, history: _history, ...summary } = updated
    const index = withFacets(
      upsert(this.#index, summary),
      id,
      buildFacets(updated.title, updated.content),
    )
    // Its parent may have been deleted with it.
    const next = again ? rooted(index) : index
    await this.#commit(next, [{ op: 'put', store: 'docs', key: id, value: updated }])
    return summary
  }

  /** Past states of a document, most recent first. */
  async history(id: DocId): Promise<readonly Snapshot[]> {
    return (await this.readDoc(id)).history ?? []
  }

  /**
   * Keeps the page as it stands right now, because someone asked.
   *
   * The automatic rule can only ever be a guess about which moments matter.
   * This is the answer to that: the one moment somebody actually chose. It
   * ignores the interval entirely — waiting out a clock is not a thing to ask
   * of someone who has just decided this version is worth keeping.
   *
   * Returns `false` when nothing has changed since the newest snapshot, so
   * pressing twice does not spend two of the twenty slots on the same text.
   */
  snapshot(id: DocId): Promise<boolean> {
    return this.#serialised(async () => {
      const doc = await this.#readDoc(id)
      const now = new Date()
      const history = snapshotNow(doc.history, doc.content, now)
      if (!history) return false

      /*
       * The summary is rewritten too, and it has to be.
       *
       * Keeping a version really does change the stored document, so `updatedAt`
       * moves with it — and that is also the signal the interface watches. A
       * commit that wrote the document but left the index untouched would put a
       * snapshot on disk that nothing on screen could see until the next reload,
       * which is precisely the defect this feature was added to answer.
       *
       * The facets are not recomputed: the content is unchanged, so what the
       * page says and what it links to are unchanged.
       */
      const updated: Doc = { ...doc, history, updatedAt: now.toISOString() }
      const { content: _content, history: _history, ...summary } = updated

      await this.#commit(upsert(this.#index, summary), [
        { op: 'put', store: 'docs', key: id, value: updated },
      ])
      return true
    })
  }

  /**
   * Drops one kept version.
   *
   * Genuinely irreversible: a snapshot exists nowhere but inside this
   * document's own encrypted record, so nothing here or anywhere else can get
   * it back. The interface makes you say so twice; this does exactly what it
   * is told and no more.
   *
   * Removes one entry rather than every entry sharing that timestamp. Two
   * snapshots filed in the same millisecond is not a thing that happens, but
   * "delete one thing" quietly deleting two is not a behaviour worth leaving
   * available for the day it does.
   *
   * Returns `false` when there was nothing there to remove — a second click on
   * a list the interface has not caught up with, rather than an error worth
   * putting on screen.
   */
  deleteSnapshot(id: DocId, at: string): Promise<boolean> {
    return this.#serialised(async () => {
      const doc = await this.#readDoc(id)
      const history = [...(doc.history ?? [])]
      const position = history.findIndex((candidate) => candidate.at === at)
      if (position === -1) return false
      history.splice(position, 1)

      // Same reasoning as `snapshot`: the stored document changed, so the summary
      // moves with it and the interface has a signal to redraw from.
      const updated: Doc = { ...doc, history, updatedAt: new Date().toISOString() }
      const { content: _content, history: _history, ...summary } = updated

      await this.#commit(upsert(this.#index, summary), [
        { op: 'put', store: 'docs', key: id, value: updated },
      ])
      return true
    })
  }

  /**
   * Puts a past state back.
   *
   * Restoring is an ordinary edit, so the state being replaced is itself
   * snapshotted: changing your mind about changing your mind must also work.
   */
  restore(id: DocId, at: string): Promise<void> {
    return this.#serialised(async () => {
      const doc = await this.#readDoc(id)
      const snapshot = doc.history?.find((candidate) => candidate.at === at)
      if (!snapshot) throw new Error('That version is no longer available.')
      await this.#saveDoc(id, { content: snapshot.content }, { snapshot: 'always' })
    })
  }

  /** Remembers where a page was dragged to on the canvas. */
  placeOnCanvas(id: DocId, point: { x: number; y: number }): Promise<void> {
    return this.#serialised(async () => {
      docOrThrow(this.#index, id)
      await this.#commit(
        { ...this.#index, positions: { ...this.#index.positions, [id]: point } },
        [],
      )
    })
  }

  moveDoc(id: DocId, parentId: DocId | null, position?: number): Promise<void> {
    return this.#serialised(async () => {
      await this.#commit(moveDoc(this.#index, id, parentId, position), [])
    })
  }

  /**
   * Deletes a document and its whole subtree. Without the cascade, child
   * pages would stay in the database referencing a parent that no longer
   * exists, invisible and never recoverable.
   *
   * Their files go too: nothing would show them any more, and every export
   * would still hand them over.
   */
  deleteDoc(id: DocId): Promise<DocId[]> {
    return this.#serialised(async () => {
      docOrThrow(this.#index, id)
      const removed = [id, ...descendantIdsOf(this.#index, id)]

      const files = await this.#filesOnlyIn(removed.filter((page) => !this.isSetAside(page)))
      for (const page of removed) this.#deleted.add(page)
      await this.#commit(withoutFacets(removeAll(this.#index, removed), removed), [
        ...removed.map((key) => ({ op: 'delete', store: 'docs', key }) as const),
        ...files.map((key) => ({ op: 'delete', store: 'blobs', key }) as const),
      ])
      return removed
    })
  }

  /** The files these pages refer to, now or in a kept version, and no other page does. */
  async #filesOnlyIn(ids: readonly DocId[]): Promise<string[]> {
    const files = new Set<string>()
    // One of them that cannot be read must not become impossible to delete.
    for (const id of ids) {
      for (const file of await this.#filesOf(id).catch(() => [])) files.add(file)
    }
    for (const id of Object.keys(this.#index.docs)) {
      if (files.size === 0) break
      if (ids.includes(id)) continue
      try {
        for (const file of await this.#filesOf(id)) files.delete(file)
      } catch {
        // What this page shows is unknown, so nothing can be said to be unused.
        return []
      }
    }
    return [...files]
  }

  /**
   * The stored files no page shows, now or in a kept version. Pages deleted
   * before `deleteDoc` took their files along left theirs, and every export
   * still hands them over. A page that cannot be read makes this fail: what it
   * shows is unknown.
   */
  unusedFiles(): Promise<{ id: string; name: string }[]> {
    return this.#serialised(async () => {
      const found = []
      for (const id of await this.#unusedIds()) {
        found.push({ id, name: (await this.#readBlob(id))?.name ?? '' })
      }
      return found
    })
  }

  /** Deletes those of `ids` that no page shows by now; resolves to how many. */
  deleteUnusedFiles(ids: readonly string[]): Promise<number> {
    return this.#serialised(async () => {
      const unused = (await this.#unusedIds()).filter((id) => ids.includes(id))
      await writeBatch(
        this.#db,
        unused.map((key) => ({ op: 'delete', store: 'blobs', key }) as const),
      )
      this.#forgetFiles(unused)
      this.#written()
      return unused.length
    })
  }

  async #unusedIds(): Promise<string[]> {
    const unused = new Set(await listKeys(this.#db, 'blobs'))
    for (const id of Object.keys(this.#index.docs)) {
      if (unused.size === 0) break
      for (const file of await this.#filesOf(id)) unused.delete(file)
    }
    return [...unused]
  }

  async #filesOf(id: DocId): Promise<string[]> {
    const { content, history = [] } = await this.#readDoc(id)
    return referencedBlobIds([content, ...history.map((past) => past.content)])
  }

  /**
   * Stores a file, encrypted like everything else.
   *
   * Images live in the vault rather than on a server, so a note with a picture
   * in it is as private as a note without one. The cost is that the file is in
   * the export and in the backup, which is the correct trade for a notebook
   * that promises nothing leaves the machine.
   */
  putBlob(file: { name: string; type: string; bytes: Uint8Array }): Promise<string> {
    return this.#serialised(async () => {
      const id = newId()
      const record: StoredBlob = {
        id,
        name: file.name,
        type: file.type,
        bytes: [...file.bytes],
      }
      await writeBatch(this.#db, [
        {
          op: 'put',
          store: 'blobs',
          key: id,
          value: await sealJson(this.#liveKey(), record as unknown as JsonValue, blobContext(id)),
        },
      ])
      this.#written()
      return id
    })
  }

  readBlob(id: string): Promise<StoredBlob | undefined> {
    return this.#serialised(() => this.#readBlob(id))
  }

  async #readBlob(id: string): Promise<StoredBlob | undefined> {
    const stored = await read<Envelope>(this.#db, 'blobs', id)
    if (!stored) return undefined
    return openJson<StoredBlob>(this.#liveKey(), stored, blobContext(id))
  }

  /**
   * Gathers what a page needs to be readable somewhere else.
   *
   * **The history does not go.** `readDoc` returns every past state of the
   * document, and a page shared with its history would hand the recipient every
   * draft, every sentence written and deleted, and every earlier version of
   * anything that was corrected. Nobody sharing a page means to share that. Only
   * the title, the current content and the files it points at are taken.
   *
   * Files are looked up from the content rather than from the whole store, so a
   * share carries the pictures on that page and no others.
   */
  buildShare(id: DocId): Promise<{
    title: string
    content: JsonValue
    files: SharedFile[]
  }> {
    return this.#serialised(async () => {
      const doc = await this.#readDoc(id)
      const files: SharedFile[] = []

      for (const blobId of referencedBlobIds(doc.content)) {
        const blob = await this.#readBlob(blobId)
        if (!blob) continue
        files.push({
          id: blob.id,
          name: blob.name,
          type: blob.type,
          base64: toBase64(Uint8Array.from(blob.bytes)),
        })
      }

      return { title: doc.title, content: doc.content, files }
    })
  }

  /**
   * Takes a page someone shared and makes it one of yours.
   *
   * It arrives at the top level with a fresh identifier and no history: it is a
   * new page in this notebook, not a continuation of the sender's. The files
   * keep the identifiers they had, exactly as an import does, unless one of
   * them already names another file here — see `#filesToAdd`.
   */
  adoptShare(page: {
    title: string
    content: JsonValue
    files: readonly SharedFile[]
  }): Promise<DocSummary> {
    return this.#serialised(async () => {
      const now = new Date().toISOString()
      const summary: DocSummary = {
        id: newId(),
        parentId: null,
        title: page.title,
        icon: null,
        createdAt: now,
        updatedAt: now,
        order: nextOrder(this.#index, null),
      }

      const files = await this.#filesToAdd(
        page.files.map((file) => ({
          id: file.id,
          name: file.name,
          type: file.type,
          bytes: [...fromBase64(file.base64)],
        })),
      )
      const content = renamed(page.content, files.names)

      await this.#commit(
        withFacets(upsert(this.#index, summary), summary.id, buildFacets(page.title, content)),
        [
          { op: 'put', store: 'docs', key: summary.id, value: { ...summary, content } },
          ...files.writes,
        ],
      )
      return summary
    })
  }

  /**
   * Prepares files coming from outside.
   *
   * One that is already here is left alone. One whose identifier names a
   * different file gets a new name rather than taking its place: the pages of
   * this notebook must not wake up with somebody else's pictures in them.
   */
  async #filesToAdd(
    files: readonly StoredBlob[],
  ): Promise<{ writes: BatchEntry[]; names: Map<string, string> }> {
    const writes: BatchEntry[] = []
    const names = new Map<string, string>()
    const taken = new Set(await listKeys(this.#db, 'blobs'))

    for (const file of files) {
      let id = file.id
      if (taken.has(id)) {
        const existing = await this.#readBlob(id)
        if (
          existing?.type === file.type &&
          sameBytes(Uint8Array.from(existing.bytes), Uint8Array.from(file.bytes))
        ) {
          continue
        }
        id = newId()
        names.set(file.id, id)
      }
      taken.add(id)
      // Passed unsealed: `#commit` encrypts every entry it is given, binding
      // each to its own store. Sealing here as well produced an envelope
      // wrapped twice, the outer one bound to the wrong place.
      writes.push({ op: 'put', store: 'blobs', key: id, value: { ...file, id } })
    }
    return { writes, names }
  }

  exportAll(): Promise<VaultExport> {
    return this.#serialised(async () => {
      const docs = await Promise.all(Object.keys(this.#index.docs).map((id) => this.#readDoc(id)))
      // Files are exported too. An export that silently dropped the images would
      // look complete and restore a notebook full of holes.
      const ids = await listKeys(this.#db, 'blobs')
      const blobs = (await Promise.all(ids.map((id) => this.#readBlob(id)))).filter(
        (blob): blob is StoredBlob => blob !== undefined,
      )

      return {
        format: 'nook-export',
        version: 1,
        exportedAt: new Date().toISOString(),
        docs,
        blobs,
      }
    })
  }

  importAll(file: VaultExport, mode: ImportMode): Promise<number> {
    return this.#serialised(async () => {
      const data = checkedExport(file)
      let index = mode === 'replace' ? EMPTY_INDEX : this.#index
      const writes: BatchEntry[] = []

      if (mode === 'replace') {
        for (const id of Object.keys(this.#index.docs)) {
          writes.push({ op: 'delete', store: 'docs', key: id })
          this.#deleted.add(id)
        }
      }

      // A remapping pass first: an imported document may carry
      // the identifier of an existing document, and its parent must then point
      // at the new identifier, not at the old namesake.
      const remap = new Map<DocId, DocId>()
      for (const doc of data.docs) {
        remap.set(doc.id, mode === 'merge' && index.docs[doc.id] ? newId() : doc.id)
      }

      // A page that embeds another one must show the copy that came with it.
      const files = await this.#filesToAdd(data.blobs ?? [])
      const names = new Map([...files.names, ...remap].filter(([from, to]) => from !== to))

      for (const doc of data.docs) {
        const id = remap.get(doc.id) as DocId
        const parentId = doc.parentId === null ? null : (remap.get(doc.parentId) ?? null)
        // The history goes with the page and stays out of the index, which is
        // decrypted whole at every start.
        const { content: raw, history, ...rest } = doc
        const content = renamed(raw, names)
        const summary: DocSummary = { ...rest, id, parentId }
        const kept = history?.map((past) => ({ ...past, content: renamed(past.content, names) }))
        index = withFacets(upsert(index, summary), id, buildFacets(summary.title, content))
        writes.push({
          op: 'put',
          store: 'docs',
          key: id,
          value: { ...summary, content, ...(kept ? { history: kept } : {}) },
        })
      }

      await this.#commit(index, [...writes, ...files.writes])
      return data.docs.length
    })
  }

  /**
   * Puts the vault behind a passphrase.
   *
   * Everything is re-encrypted under a brand-new key, so the key that was
   * usable without a secret stops being able to open anything. A backup taken
   * before this call cannot be read with the passphrase, and vice versa —
   * which is the point.
   */
  async enablePassphrase(passphrase: string): Promise<void> {
    const alreadyProtected = () => {
      if (this.#meta.protection.kind === 'passphrase') {
        throw new Error('This vault is already protected by a passphrase.')
      }
    }
    alreadyProtected()

    // The key derivation is deliberately slow, and it touches nothing stored:
    // it runs before joining the queue, so edits are not held up behind it.
    const nextKey = generateMasterKey()
    const protection = await passphraseProtection(passphrase, nextKey, defaultKdfParams())
    await this.#serialised(async () => {
      // Checked again in turn: another change may have landed meanwhile.
      alreadyProtected()
      await this.#rotate(nextKey, protection)
    })
  }

  /** Goes back to device protection, rotating the key just the same. */
  disablePassphrase(): Promise<void> {
    return this.#serialised(async () => {
      if (this.#meta.protection.kind !== 'passphrase') {
        throw new Error('This vault is not protected by a passphrase.')
      }
      const deviceKey = generateMasterKey()
      await this.#rotate(deviceKey, { kind: 'device' }, deviceKey)
    })
  }

  /**
   * Re-encrypts the whole vault under `nextKey` and swaps the protection.
   *
   * Every record and the protection itself are written in a single
   * transaction. Splitting them would allow a state where the data is
   * encrypted with a key the vault record does not describe — that is, notes
   * nobody can ever open again. All the sealing is finished before that
   * transaction opens: awaiting anything else inside it would let IndexedDB
   * commit it half-written.
   *
   * Runs only inside `#serialised`: no other operation can read the old key
   * while the records move to the new one, or still hold it once it is zeroed.
   */
  async #rotate(nextKey: MasterKey, protection: Protection, deviceKey?: MasterKey): Promise<void> {
    const entries: BatchEntry[] = []
    for (const id of Object.keys(this.#index.docs)) {
      const doc = await this.#readDoc(id)
      entries.push({
        op: 'put',
        store: 'docs',
        key: id,
        value: await sealJson(nextKey, doc as unknown as JsonValue, docContext(id)),
      })
    }
    // Files are encrypted with the same key, so they rotate with everything
    // else. Leaving them behind would produce a vault whose notes open and
    // whose pictures do not.
    for (const id of await listKeys(this.#db, 'blobs')) {
      const blob = await this.#readBlob(id)
      if (!blob) continue
      entries.push({
        op: 'put',
        store: 'blobs',
        key: id,
        value: await sealJson(nextKey, blob as unknown as JsonValue, blobContext(id)),
      })
    }

    const sealedIndex = await sealJson(nextKey, this.#index as unknown as JsonValue, indexContext())
    entries.push({ op: 'put', store: 'index', key: INDEX_KEY, value: sealedIndex })

    // Sealed again rather than replaced: what it seals stays as it is.
    const syncKey = await this.#openSyncKey()
    if (syncKey) {
      entries.push(await this.#syncKeyEntry(nextKey, syncKey))
      syncKey.fill(0)
    }

    const meta: VaultMeta = { ...this.#meta, protection }
    entries.push(...protectionEntries(meta, deviceKey ? { deviceKey } : {}))
    await writeBatch(this.#db, entries)

    // The retired key encrypts nothing any more; its bytes are overwritten
    // rather than left for the garbage collector.
    this.#retire(this.#key)
    this.#key = nextKey
    this.#meta = meta
    this.#seen = sealedIndex.ct
    this.#emit()
    this.#tellOthers()
  }

  /**
   * Everything another device needs, opened: the pages as they are shown, with
   * their kept versions and their place on the map, and the files.
   *
   * A page or a file that does not open is named rather than left out: missing,
   * it would pass for one that was deleted.
   */
  readSynced(): Promise<{ records: SyncedRecords; unreadable: ReadonlySet<string> }> {
    return this.#serialised(async () => {
      const records = new Map<string, SyncedPage | SyncedFile>()
      const unreadable = new Set<string>()
      const keys = [
        ...Object.keys(this.#index.docs).map(pageKey),
        ...(await listKeys(this.#db, 'blobs')).map(fileKey),
      ]
      for (const key of keys) {
        const record = this.#files.get(key) ?? (await this.#synced(key))
        if (record) records.set(key, record)
        else unreadable.add(key)
        if (record && 'bytes' in record) this.#files.set(key, record)
      }
      return { records, unreadable }
    })
  }

  /** The files this notebook has, by the name of their record. */
  fileKeys(): Promise<Set<string>> {
    return this.#serialised(
      async () => new Set((await listKeys(this.#db, 'blobs')).map((id) => fileKey(id))),
    )
  }

  /**
   * Writes what came from another device, all of it or nothing.
   *
   * - `changed`: a record is no longer what it was when it was read, or
   *   `mayWrite` refused. Nothing is written.
   * - `adjusted`: written, but not as given. A page whose parent was deleted
   *   meanwhile goes to the top, and a file that a page here shows stays.
   */
  writeSynced(
    { put, remove, expected }: SyncedChanges,
    mayWrite: () => boolean = () => true,
  ): Promise<'changed' | 'written' | 'adjusted'> {
    return this.#serialised(async () => {
      for (const key of [...put.keys(), ...remove]) {
        const here = await this.#synced(key)
        if (here === null || !same(here, expected.get(key))) return 'changed'
      }

      let index = this.#index
      const writes: BatchEntry[] = []
      const files: SyncedFile[] = []
      for (const value of put.values()) {
        if ('bytes' in value) {
          files.push(value)
          const record: StoredBlob = { ...value, bytes: Array.from(value.bytes) }
          writes.push({ op: 'put', store: 'blobs', key: value.id, value: record })
          continue
        }
        const { position, ...doc } = value
        const { content, history: _history, ...summary } = doc
        index = withFacets(upsert(index, summary), doc.id, buildFacets(doc.title, content))
        const { [doc.id]: _moved, ...positions } = index.positions
        index = { ...index, positions: position ? { ...positions, [doc.id]: position } : positions }
        writes.push({ op: 'put', store: 'docs', key: doc.id, value: doc })
      }

      const pages = idsOf('page', remove)
      const removedFiles = idsOf('file', remove)
      index = withoutFacets(removeAll(index, pages), pages)
      const shown = removedFiles.length > 0 ? await this.#filesShown(index, put) : new Set()
      // `null` when a page does not open: what it shows is unknown.
      const lost = removedFiles.filter((id) => shown !== null && !shown.has(id))
      for (const key of pages) writes.push({ op: 'delete', store: 'docs', key })
      for (const key of lost) writes.push({ op: 'delete', store: 'blobs', key })

      const inReach = rooted(index)
      if (!(await this.#commit(inReach, writes, { mayWrite }))) return 'changed'

      for (const file of files) this.#files.set(fileKey(file.id), file)
      if (files.some(({ id }) => expected.has(fileKey(id)))) this.#tellOthers('files')
      return inReach === index && lost.length === removedFiles.length ? 'written' : 'adjusted'
    })
  }

  /** The files that the pages of `index` show, those of `put` as they are about to be. */
  async #filesShown(index: VaultIndex, put: SyncedRecords): Promise<Set<string> | null> {
    const shown = new Set<string>()
    for (const id of Object.keys(index.docs)) {
      const page = put.get(pageKey(id)) ?? (await this.#synced(pageKey(id)))
      if (!page || !('content' in page)) return null
      const texts = [page.content, ...(page.history ?? []).map((past) => past.content)]
      for (const file of referencedBlobIds(texts)) shown.add(file)
    }
    return shown
  }

  /** One record as it is shared: `undefined` when there is none, `null` when it does not open. */
  async #synced(key: string): Promise<SyncedPage | SyncedFile | undefined | null> {
    const { kind, id = '' } = placeOf(key) ?? {}
    try {
      if (kind === 'file') {
        const blob = await this.#readBlob(id)
        return blob && { ...blob, bytes: Uint8Array.from(blob.bytes) }
      }
      const summary = kind === 'page' ? this.#index.docs[id] : undefined
      if (!summary) return undefined
      const stored = await read<Envelope>(this.#db, 'docs', id)
      if (!stored) return null
      const doc = await openJson<Doc>(this.#liveKey(), stored, docContext(id))
      const position = this.#index.positions[id]
      return { ...doc, ...summary, ...(position ? { position } : {}) }
    } catch (cause) {
      if (cause instanceof DecryptionError) return null
      throw cause
    }
  }

  /**
   * The key that seals what the sync stores on this device. It follows the
   * notebook from one passphrase to the next, and never leaves it.
   *
   * @param beforeNew Called when there is none: what is left of an earlier one
   *   has to go first.
   * @param anew One that no longer opens is replaced. Not without asking: what
   *   it sealed, the setup code and the safety copies of this device, goes too.
   */
  async syncKey(
    beforeNew: () => Promise<void>,
    { anew = false }: { anew?: boolean } = {},
  ): Promise<CryptoKey> {
    let raw = await this.#serialised(() => this.#openSyncKey())
    if (raw === null && !anew) throw new LostSyncKeyError('The key of the sync does not open.')
    if (!raw) {
      // Outside the lock: a sync in another window may be waiting for it.
      await beforeNew()
      raw = await this.#serialised(async () => {
        const other = await this.#openSyncKey()
        if (other) return other
        const made = generateMasterKey()
        await writeBatch(this.#db, [await this.#syncKeyEntry(this.#liveKey(), made)])
        return made
      })
    }
    try {
      return await crypto.subtle.importKey('raw', Uint8Array.from(raw), 'AES-GCM', false, [
        'encrypt',
        'decrypt',
      ])
    } finally {
      raw.fill(0)
    }
  }

  /** `undefined` when there is none, `null` when it does not open. */
  async #openSyncKey(): Promise<Uint8Array | undefined | null> {
    const stored = await read<Envelope>(this.#db, 'meta', SYNC_KEY)
    if (!stored) return undefined
    try {
      return await open(this.#liveKey(), stored, syncKeyContext())
    } catch (cause) {
      if (cause instanceof DecryptionError) return null
      throw cause
    }
  }

  async #syncKeyEntry(key: MasterKey, raw: Uint8Array): Promise<BatchEntry> {
    return {
      op: 'put',
      store: 'meta',
      key: SYNC_KEY,
      value: await seal(key, raw, syncKeyContext()),
    }
  }

  /**
   * Destroys everything, then returns an inventory of what actually remains.
   *
   * Waits its turn, so a write already under way finishes rather than failing
   * against a closed database.
   */
  wipe(): Promise<StorageSurvey> {
    // Nothing to catch up with: a notebook this window can no longer read must
    // still be one it can erase.
    return this.#serialised(
      async () => {
        this.#db.close()
        this.#erased = true
        const remaining = await wipeEverything()
        this.#index = EMPTY_INDEX
        this.#emit()
        this.#tellOthers()
        return remaining
      },
      { catchUp: false },
    )
  }

  survey(): Promise<StorageSurvey> {
    return surveyStorage()
  }

  /**
   * Lets go of the database once everything already asked for is done.
   *
   * Closing at once would fail the save an editor starts as it disappears —
   * and the last sentence typed is exactly what is in it. Joining the queue one
   * microtask later leaves room for the saves that the same screen change
   * triggers.
   */
  close(): void {
    this.#listeners.clear()
    this.#writers.clear()
    this.#files.clear()
    this.#channel?.close()
    void Promise.resolve().then(() => {
      this.#queue = this.#queue.then(() => this.#db.close())
    })
  }

  /**
   * Runs `run` once every operation queued before it has settled.
   *
   * Everything that uses the master key goes through here — reads, writes, and
   * the rotation that replaces the key. Without it, a save started during a
   * passphrase change could seal its record with the old key after the vault
   * record stopped describing it, or with a key whose bytes had already been
   * zeroed: notes nobody could open again. In turn, a write waits for a
   * rotation in flight and then uses the new key, and a rotation waits for the
   * writes in flight. It also keeps read-modify-write operations such as
   * `saveDoc` from overwriting each other's index.
   *
   * Operations inside call the private, unqueued variants (`#readDoc`,
   * `#saveDoc`, …): queueing again from inside would wait on itself forever.
   *
   * The queue orders this window; the lock orders all of them. Under it, the
   * vault first adopts what another window has written, so that what gets
   * written back is always the notebook as it is and not as it was here.
   */
  #serialised<T>(run: () => Promise<T>, { catchUp = true } = {}): Promise<T> {
    const result = this.#queue.then(() =>
      withVaultLock(this.#db.name, async () => {
        if (catchUp) await this.#catchUp()
        return run()
      }),
    )
    // The next operation waits for this one to settle, not to succeed: one
    // failed write must not block every write after it.
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Adopts what another window has written since this one last looked. */
  async #catchUp(): Promise<void> {
    let meta: VaultMeta | undefined
    let stored: Envelope | undefined
    try {
      meta = await readVaultMeta(this.#db)
      stored = await read<Envelope>(this.#db, 'index', INDEX_KEY)
    } catch (cause) {
      // The connection is gone: another window erased or upgraded the database.
      if ((cause as { name?: unknown } | null)?.name !== 'InvalidStateError') throw cause
    }
    if (!meta) {
      throw this.#leaveBehind(
        'This notebook was closed or erased by another window. Reload the page to open it again.',
      )
    }

    if (meta.protection.kind === 'passphrase') {
      const ours = this.#meta.protection
      const unchanged =
        ours.kind === 'passphrase' && sameBytes(meta.protection.wrapped.ct, ours.wrapped.ct)
      if (!unchanged) {
        throw this.#leaveBehind(
          'The passphrase of this notebook was changed in another window. Copy what you have just written, then reload the page.',
        )
      }
    } else {
      const key = await openVault(this.#db)
      if (key && !sameBytes(key, this.#key)) {
        this.#retire(this.#key)
        this.#key = key
      }
    }
    this.#meta = meta

    if (!stored || sameBytes(stored.ct, this.#seen)) return
    const index = await openJson<StoredIndex>(this.#liveKey(), stored, indexContext())
    this.#index = upgraded(index)
    this.#seen = stored.ct
    this.#emit()
  }

  #leaveBehind(message: string): SupersededVaultError {
    if (!this.#superseded && !this.#erased) {
      this.#superseded = true
      this.#emit()
    }
    return new SupersededVaultError(message)
  }

  #retire(key: MasterKey): void {
    this.#retired.add(key)
    key.fill(0)
  }

  /** `files`: one of them no longer holds what it did. */
  #tellOthers(what: 'changed' | 'files' = 'changed'): void {
    try {
      this.#channel?.postMessage(what)
    } catch {
      // Closed meanwhile. The other windows still look before every operation.
    }
  }

  /** Another window wrote something: look now rather than at the next click. */
  #noticeOthers(): void {
    this.#serialised(() => Promise.resolve()).catch(() => undefined)
  }

  /** The current master key, refusing to hand out one that has been zeroed. */
  #liveKey(): MasterKey {
    if (this.#retired.has(this.#key)) {
      throw new Error('The vault key was retired; refusing to use it.')
    }
    return this.#key
  }

  /**
   * Encrypts, writes in one transaction, and only then publishes the new index
   * in memory. If the write fails, the visible state stays the previous one —
   * the interface never shows a change that did not reach the disk.
   *
   * `synced` marks what came from another device. It is asked last, once
   * everything is sealed, whether the write may still happen; `false` when not.
   */
  async #commit(
    index: VaultIndex,
    writes: readonly BatchEntry[],
    synced?: { readonly mayWrite: () => boolean },
  ): Promise<boolean> {
    const entries: BatchEntry[] = []
    for (const write of writes) {
      entries.push(
        write.op === 'delete'
          ? write
          : {
              ...write,
              value: await sealJson(
                this.#liveKey(),
                write.value as JsonValue,
                // Each record is bound to its own store. Using one context for
                // everything would let a file be read as a document, which is
                // exactly what binding an envelope to its location prevents.
                contextFor(write.store, write.key),
              ),
            },
      )
    }
    const sealedIndex = await sealJson(
      this.#liveKey(),
      index as unknown as JsonValue,
      indexContext(),
    )
    entries.push({ op: 'put', store: 'index', key: INDEX_KEY, value: sealedIndex })

    if (synced && !synced.mayWrite()) return false
    await writeBatch(this.#db, entries)
    this.#index = index
    this.#seen = sealedIndex.ct
    this.#emit()
    this.#tellOthers()
    this.#forgetFiles(
      writes.flatMap(({ op, store, key }) => (op === 'delete' && store === 'blobs' ? [key] : [])),
    )
    if (!synced) this.#written()
    return true
  }

  /** Deleted, here and for every window: another file may take that name. */
  #forgetFiles(ids: readonly string[]): void {
    for (const id of ids) this.#files.delete(fileKey(id))
    if (ids.length > 0) this.#tellOthers('files')
  }

  #written(): void {
    for (const listener of this.#writers) listener()
  }

  /**
   * Recomputes every document's facets, and stores them.
   *
   * Runs once, when a vault written before facets existed is opened. It is the
   * only operation that decrypts the whole notebook — acceptable for a one-off
   * upgrade, and it keeps the derived data honest instead of migrating a shape
   * we would have to guess at.
   */
  async #rebuildFacets(): Promise<void> {
    let index = this.#index
    for (const id of Object.keys(index.docs)) {
      try {
        const doc = await this.#readDoc(id)
        index = withFacets(index, id, buildFacets(doc.title, doc.content))
      } catch {
        // A document whose content is missing keeps empty facets rather than
        // aborting the upgrade: the rest of the notebook stays searchable.
      }
    }
    await this.#commit(index, [])
  }

  #emit(): void {
    for (const listener of this.#listeners) listener()
  }
}
