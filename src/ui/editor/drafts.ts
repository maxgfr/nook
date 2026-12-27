/**
 * What has been typed and is not on disk yet, page by page.
 *
 * Kept outside the editors, because it has to outlive them. An editor goes away
 * when its page is closed, when the notebook locks, and when another window
 * changes the passphrase; a write that has failed by then is still owed to
 * whoever typed it. So each page has one draft for the whole session, whichever
 * editor is showing it:
 *
 *   - opening the page again picks the draft up, instead of leaving an older
 *     write to come back and replace what is typed next;
 *   - unlocking hands every draft to the vault that has just been opened.
 *
 * The price is that unsaved text stays in this window's memory while the
 * notebook is locked. It is there only if it could not be written, and only
 * until it is: the alternative is to throw it away.
 */

import {
  MINUTE_MS,
  type Doc,
  type DocId,
  type DocSummary,
  type JsonValue,
} from '../../core/model/types'
import type { Vault } from '../../core/vault'
import { readSnapshotPolicy } from '../app/snapshots'
import { SaveQueue, type SaveState } from './saveQueue'

export type DocPatch = { title: string; content: JsonValue }

/** Joins two edits of one text, `undefined` when they do not go together. */
export type Join = (base: JsonValue, mine: JsonValue, theirs: JsonValue) => JsonValue | undefined

/** What a draft needs of a vault. */
export type DraftStore = Pick<Vault, 'index' | 'saveDoc' | 'superseded'>

export type DraftStatus = { readonly state: SaveState; readonly error: unknown }

const SAVED: DraftStatus = { state: 'saved', error: null }

export class Draft {
  readonly id: DocId
  readonly #drafts: Drafts
  readonly #queue: SaveQueue<DocPatch>
  readonly #listeners = new Set<() => void>()
  #status = SAVED
  /** The content this draft started from, or last handed over to be saved. */
  #base: JsonValue | undefined
  /** The page as last read or saved, should a sync delete it while it is typed in. */
  #stored: Doc | undefined
  /** Which stored version the editor is showing, as the index dates it. */
  #showing: string | undefined

  constructor(id: DocId, drafts: Drafts) {
    this.id = id
    this.#drafts = drafts
    this.#queue = new SaveQueue<DocPatch>((patch) => this.#save(patch), {
      onState: (state, cause) => {
        this.#status = { state, error: state === 'error' ? cause : null }
        for (const listener of this.#listeners) listener()
        drafts.changed(this)
      },
    })
  }

  get status(): DraftStatus {
    return this.#status
  }

  /** True while closing the window would lose something. */
  get unsaved(): boolean {
    return this.#queue.unsaved
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** The page as it is to be shown: what is stored, under what is not yet. */
  over(stored: Doc): Doc {
    const waiting = this.#queue.waiting
    this.#showing = stored.updatedAt
    this.#stored = stored
    if (waiting.content === undefined) this.#base = stored.content
    return { ...stored, ...waiting }
  }

  /** False once the page has been written by somebody else than this draft. */
  isShowing(updatedAt: string): boolean {
    return this.#showing === updatedAt
  }

  /** Whether the stored page still holds the text this draft last knew. */
  holdsTextOf(stored: Doc): boolean {
    return JSON.stringify(stored.content) === JSON.stringify(this.#base)
  }

  schedule(patch: Partial<DocPatch>): void {
    this.#queue.schedule(patch)
  }

  flush(): Promise<boolean> {
    return this.#queue.flush()
  }

  /**
   * Runs `next` once everything typed here is on disk, and not otherwise.
   *
   * For what acts on the stored page in the name of the one on screen: sharing
   * would send, and restoring would file, a text that is not the one shown.
   * Says whether it ran.
   */
  async onceSaved(next: () => unknown): Promise<boolean> {
    // Something typed during the write is not a failure, only one more to do.
    while (!(await this.flush())) if (this.#status.state === 'error') return false
    await next()
    return true
  }

  /** An editor shows this page. Returns what to call when it goes away. */
  hold(): () => void {
    this.#drafts.held(this)
    this.resume()
    return () => {
      this.#queue.release()
      this.#drafts.letGo(this)
    }
  }

  /** Tries again, for as long as it takes, what has not been written. */
  resume(): void {
    this.#queue.hold()
    if (this.unsaved) void this.#queue.flush()
  }

  discard(): void {
    this.#queue.discard()
  }

  async #save(patch: Partial<DocPatch>): Promise<void> {
    const base = this.#base
    if (patch.content !== undefined) this.#base = patch.content
    try {
      const saved = await this.#drafts.write(this.id, patch, base, this.#stored)
      if (!saved || !this.#stored) return
      // With something written elsewhere in it, the editor has yet to show it.
      const { joined, ...summary } = saved
      const named = patch.title ?? this.#stored.title
      if (!joined && summary.title === named) this.#showing = summary.updatedAt
      this.#stored = {
        ...this.#stored,
        ...summary,
        title: named,
        ...(patch.content === undefined ? {} : { content: patch.content }),
      }
    } catch (cause) {
      // Not stored after all: the next attempt still starts from what is.
      if (patch.content !== undefined && this.#base === patch.content) this.#base = base
      throw cause
    }
  }
}

export class Drafts {
  /** The pages being edited, and the ones closed with something unsaved. */
  readonly #pages = new Map<DocId, Draft>()
  readonly #open = new Set<Draft>()
  readonly #listeners = new Set<() => void>()
  #store: DraftStore | null = null
  /** Set once the notebook is synced: pages may then change while they are typed in. */
  join: Join | null = null
  /** Whether the notebook is synced: a page may then be deleted while it is typed in. */
  synced: () => boolean = () => false

  /** The draft of a page: the one it already has, or a new one. */
  of(id: DocId): Draft {
    return this.#pages.get(id) ?? new Draft(id, this)
  }

  /**
   * Changes where drafts go, and sends there what the previous vault could not
   * take. A page this vault does not hold was deleted or erased, and its draft
   * goes the same way.
   */
  saveIn(store: DraftStore): void {
    this.#store = store
    for (const draft of this.#pages.values()) {
      if (store.index.docs[draft.id]) {
        draft.resume()
      } else {
        draft.discard()
        this.#pages.delete(draft.id)
      }
    }
    this.#tell()
  }

  get unsaved(): boolean {
    return [...this.#pages.values()].some((draft) => draft.unsaved)
  }

  /** The same, for the pages that `concerned` names. */
  unsavedIn(concerned: (id: DocId) => boolean): boolean {
    return [...this.#pages.values()].some((draft) => draft.unsaved && concerned(draft.id))
  }

  /** Sends everything that is waiting, and says whether it all reached the disk. */
  async flush(): Promise<boolean> {
    const saved = await Promise.all([...this.#pages.values()].map((draft) => draft.flush()))
    return saved.every(Boolean)
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  held(draft: Draft): void {
    this.#open.add(draft)
    this.#pages.set(draft.id, draft)
  }

  letGo(draft: Draft): void {
    this.#open.delete(draft)
    this.changed(draft)
  }

  /** A closed page is remembered for as long as something of it is unsaved. */
  changed(draft: Draft): void {
    if (!this.#open.has(draft) && !draft.unsaved && this.#pages.get(draft.id) === draft) {
      this.#pages.delete(draft.id)
    }
    this.#tell()
  }

  async write(
    id: DocId,
    patch: Partial<DocPatch>,
    base: JsonValue | undefined,
    stored?: Doc,
  ): Promise<(DocSummary & { readonly joined: boolean }) | undefined> {
    const store = this.#store
    if (!store) throw new Error('The notebook is not open.')
    // Read at each save, so changing it in Settings applies from the next
    // keystroke instead of the next reload.
    const policy = readSnapshotPolicy()
    const { join } = this
    let joined = false
    try {
      const saved = await store.saveDoc(id, patch, {
        snapshot: policy.automatic ? 'auto' : 'never',
        intervalMs: policy.everyMinutes * MINUTE_MS,
        ...(base === undefined ? {} : { base }),
        ...(stored && this.synced() ? { gone: stored } : {}),
        ...(join && {
          merge: (from, mine, theirs) => {
            const both = join(from, mine, theirs)
            joined = both !== undefined
            return both
          },
        }),
      })
      return { ...saved, joined }
    } catch (cause) {
      // The page was deleted, and not by a sync: there is nowhere left to write,
      // and trying again would only keep saying so.
      if (!store.superseded && !store.index.docs[id]) return undefined
      throw cause
    }
  }

  #tell(): void {
    for (const listener of this.#listeners) listener()
  }
}

/** The drafts of this window. */
export const drafts = new Drafts()
