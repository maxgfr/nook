/**
 * Nook's vocabulary.
 *
 * One decision carries all the rest: **the core does not know the format of a
 * document's content**. It stores it, encrypts it, extracts text from it for
 * search, but does not know what a level-2 heading or a checkbox is. Content
 * is opaque JSON.
 *
 * The benefit is direct: changing editor — or supporting two — does not touch
 * a line of storage, encryption or search.
 */

import type { DocFacets } from './facets'

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type DocId = string

/**
 * What the index keeps in memory for each document: enough to fill the
 * sidebar, the palette and the breadcrumbs without decrypting a single
 * piece of content.
 */
export type DocSummary = {
  readonly id: DocId
  readonly parentId: DocId | null
  readonly title: string
  readonly icon: string | null
  readonly createdAt: string
  readonly updatedAt: string
  /** Position among its siblings. See `model/tree.ts` for the mechanics. */
  readonly order: number
}

/**
 * A past state of a document, kept so a bad edit is not final.
 *
 * Snapshots live inside the document's own encrypted record: they are as
 * secret as the text they hold, and they travel with an export without any
 * extra plumbing.
 */
export type Snapshot = {
  readonly at: string
  readonly content: JsonValue
  /**
   * Present only on a snapshot someone asked for by pressing the button.
   *
   * Absent means the automatic rule filed it, which is also what every
   * snapshot taken before this field existed means — so old vaults read
   * correctly with no migration.
   */
  readonly by?: 'hand'
}

/** A complete document, content included. Loaded on open, one at a time. */
export type Doc = DocSummary & {
  readonly content: JsonValue
  /** Most recent first. Bounded — see `HISTORY_LIMIT`. */
  readonly history?: readonly Snapshot[]
}

/**
 * How many past states a document keeps.
 *
 * Bounded on purpose: unlimited history would grow the record that must be
 * decrypted every time the page opens, so old states would slow down the thing
 * they exist to protect.
 */
export const HISTORY_LIMIT = 20

/**
 * How long before an edit earns its own snapshot, by default.
 *
 * Without a rule of this kind, autosave would file one every few seconds and
 * the twenty slots would all hold the same afternoon. It used to be five
 * minutes, which was short enough that twenty snapshots covered under two
 * hours of work — the slots were spent before the day was. An hour makes the
 * automatic history span a week of ordinary use, and anyone who wants a
 * particular moment kept can press the button rather than hope the clock
 * agrees with them.
 */
export const DEFAULT_SNAPSHOT_INTERVAL_MINUTES = 60

export const MINUTE_MS = 60_000

/**
 * - `auto`   — file one only if the last is older than `intervalMs`.
 * - `never`  — automatic snapshots are switched off in Settings.
 * - `always` — a deliberate act: pressing the button, or restoring.
 */
export type SnapshotMode = 'auto' | 'never' | 'always'

/**
 * Decides what history a save should leave behind.
 *
 * Pure, so the rule is testable without a database or a clock.
 *
 * `always` exists because coalescing is right for autosave — the merged edits
 * are one continuous act of typing — and wrong for anything deliberate. A
 * restore replaces the whole page in one step, and merging that into the
 * snapshot before it would drop the text that was on the page a moment earlier
 * with no way to get it back. Changing your mind about changing your mind has
 * to work.
 */
export function nextHistory(
  previous: readonly Snapshot[] | undefined,
  supersededContent: JsonValue,
  now: Date,
  options: { mode?: SnapshotMode; intervalMs?: number } = {},
): Snapshot[] {
  const mode = options.mode ?? 'auto'
  if (mode === 'never') return [...(previous ?? [])]

  const intervalMs = options.intervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MINUTES * MINUTE_MS
  const history = previous ?? []
  const last = history[0]
  const recent = last !== undefined && now.getTime() - new Date(last.at).getTime() < intervalMs

  if (recent && mode !== 'always') return [...history]

  // Every slot may hold a version somebody chose. The clock then has nothing
  // to add: filing its guess would cost one of theirs. A deliberate act still
  // files what it replaces, even if that makes one more than the limit.
  const chosen = history.filter(isByHand)
  const allByHand = chosen.length >= HISTORY_LIMIT
  if (allByHand && mode !== 'always') return [...history]
  const filed: Snapshot = { at: now.toISOString(), content: supersededContent }
  return allByHand ? [filed, ...chosen] : trimmed([filed, ...history])
}

function isByHand(snapshot: Snapshot): boolean {
  return snapshot.by === 'hand'
}

/**
 * Brings a history back to the limit, newest first.
 *
 * The oldest the clock filed goes first, and a version kept by hand only when
 * nothing else is left to drop: it is the one somebody means to come back to.
 */
function trimmed(history: readonly Snapshot[]): Snapshot[] {
  const kept = [...history]
  while (kept.length > HISTORY_LIMIT) {
    const automatic = kept.findLastIndex((snapshot, at) => at > 0 && !isByHand(snapshot))
    kept.splice(automatic === -1 ? kept.length - 1 : automatic, 1)
  }
  return kept
}

/**
 * Records the content as it stands, because someone asked for it.
 *
 * Distinct from `nextHistory`, and the difference matters: that one keeps what
 * an edit is about to replace, this one keeps what is on the page now. Pressing
 * "Snapshot" to mark a good version and getting the *previous* version filed
 * instead would be the opposite of the intent.
 *
 * Returns `null` when the newest snapshot already holds exactly this content,
 * so pressing the button twice does not spend two of the twenty slots on the
 * same text.
 */
export function snapshotNow(
  previous: readonly Snapshot[] | undefined,
  content: JsonValue,
  now: Date,
): Snapshot[] | null {
  const history = previous ?? []
  if (history[0] && JSON.stringify(history[0].content) === JSON.stringify(content)) return null

  const kept: Snapshot = { at: now.toISOString(), content, by: 'hand' }
  return trimmed([kept, ...history])
}

/**
 * The vault's index: a single encrypted record describing everything except
 * the content of the documents.
 *
 * Schema 2 added `facets`, so search and backlinks can answer without opening
 * any document; schema 3 added canvas positions. Older vaults are upgraded on
 * first open — see `Vault.open`.
 */
export type Point = { readonly x: number; readonly y: number }

export type VaultIndex = {
  readonly schema: 3
  readonly docs: Readonly<Record<DocId, DocSummary>>
  readonly facets: Readonly<Record<DocId, DocFacets>>
  /**
   * Where a page sits on the canvas, once someone has moved it.
   *
   * Absent means "wherever the layout puts it". Storing only what was moved
   * keeps the canvas useful from the first visit, with no placement step, and
   * keeps the index small for people who never open it.
   */
  readonly positions: Readonly<Record<DocId, Point>>
}

export const INDEX_SCHEMA = 3

export const EMPTY_INDEX: VaultIndex = {
  schema: INDEX_SCHEMA,
  docs: {},
  facets: {},
  positions: {},
}

export function newId(): DocId {
  return crypto.randomUUID()
}

/** Title shown for a document the user has not named yet. */
export const UNTITLED = 'Untitled'

/**
 * What a tree says about itself rather than to a reader.
 *
 * Names of fields, not a schema: every block carries a `type` and a colour
 * called `default`, so without this a search for "text", "left" or "default"
 * answered with every page there is.
 */
const NOT_WRITTEN = new Set([
  'id',
  'type',
  'kind',
  'docId',
  'propertyId',
  'groupBy',
  'direction',
  'textColor',
  'backgroundColor',
  'textAlignment',
])

/**
 * Extracts every readable string from a content tree, whatever its shape.
 *
 * Deliberately structural rather than semantic: we harvest every string in
 * the JSON tree without knowing anything about the editor's schema. That is
 * what keeps search working the day the content format changes.
 */
export function extractText(content: JsonValue): string {
  const parts: string[] = []
  const visit = (node: JsonValue): void => {
    if (typeof node === 'string') {
      // The address of a stored picture is not something anyone wrote either.
      if (!node.startsWith('nook:')) parts.push(node)
    } else if (Array.isArray(node)) {
      for (const child of node) visit(child)
    } else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        if (!(typeof child === 'string' && NOT_WRITTEN.has(key))) visit(child)
      }
    }
  }
  visit(content)
  return parts.join(' ')
}
