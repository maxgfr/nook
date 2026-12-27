/**
 * A page changed on two devices: what each one changed since the version both
 * started from.
 *
 * Text is merged block by block and a database cell by cell, never inside a
 * paragraph. `undefined` means that both changed the same thing: the most
 * recent page then shows, and the other is set aside whole, to be put back.
 *
 * Loaded with the sync, and only then: `localkeep` is not part of the notebook.
 */

import { mergeJson } from 'localkeep'
import { isCollection, type CollectionContent } from './collection'
import { same, type SyncedPage } from './synced'
import { HISTORY_LIMIT, type JsonValue, type Snapshot } from './types'

/** One field: the side that changed it. `null` when both did, or when nobody knows. */
function changed<T>(base: { value: T } | undefined, mine: T, theirs: T): { value: T } | null {
  if (same(mine, theirs)) return { value: mine }
  if (!base) return null
  if (same(base.value, mine)) return { value: theirs }
  if (same(base.value, theirs)) return { value: mine }
  return null
}

const time = (page: SyncedPage): number => Date.parse(page.updatedAt)

/** Merged by a rule of their own, below. */
const APART = new Set(['content', 'history', 'updatedAt', 'parentId', 'order', 'position'])

const field = (from: SyncedPage | undefined, name: string): unknown =>
  (from as Record<string, unknown> | undefined)?.[name]

const inTree = ({ parentId, order }: SyncedPage) => ({ parentId, order })

const holds = (list: readonly Snapshot[], one: Snapshot): boolean =>
  list.some((past) => past.at === one.at && same(past, one))

export function mergePages(
  base: SyncedPage | undefined,
  mine: SyncedPage,
  theirs: SyncedPage,
): SyncedPage | undefined {
  // The same one on both devices, whichever of them is merging.
  const mineIsLast =
    time(mine) === time(theirs)
      ? JSON.stringify(mine) > JSON.stringify(theirs)
      : time(mine) > time(theirs)
  const last = mineIsLast ? mine : theirs

  const content = mergeContent(base?.content, mine.content, theirs.content)
  if (content === undefined) return undefined
  const page: Record<string, unknown> = { content }

  for (const name of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (APART.has(name)) continue
    const from = base && { value: field(base, name) }
    const one = changed(from, field(mine, name), field(theirs, name))
    if (!one) return undefined
    if (one.value !== undefined) page[name] = one.value
  }

  // Where a page sits is not text: moved on both sides, it goes where the page
  // written last has it, and nothing is set aside for that.
  const place = changed(base && { value: inTree(base) }, inTree(mine), inTree(theirs))
  Object.assign(page, place ? place.value : inTree(last))
  const onMap = changed(base && { value: base.position }, mine.position, theirs.position)
  const position = onMap ? onMap.value : last.position
  if (position) page['position'] = position

  if (mine.history || theirs.history) {
    page['history'] = mergeHistory(base?.history, mine.history, theirs.history)
  }

  page['updatedAt'] = last.updatedAt
  if (same(page, last)) return last
  // Neither device had this page: dated after both, or a window showing one of
  // them would take it for the page it already shows.
  return { ...page, updatedAt: new Date(time(last) + 1).toISOString() } as SyncedPage
}

/**
 * The versions either side kept, without those one of them deleted. What both
 * started from, which the clock filed on each side, is there once. Over the
 * limit, the oldest the clock filed go: never one that somebody asked for.
 */
function mergeHistory(
  base: readonly Snapshot[] = [],
  mine: readonly Snapshot[] = [],
  theirs: readonly Snapshot[] = [],
): Snapshot[] {
  const isFiled = (past: Snapshot) => past.by !== 'hand' && !holds(base, past)
  const kept = [...mine, ...theirs.filter((past) => !holds(mine, past))]
    .filter((past) => (holds(mine, past) && holds(theirs, past)) || !holds(base, past))
    .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .filter((past, at, all) => {
      const twin = (one: Snapshot) =>
        isFiled(one) && holds(mine, one) !== holds(mine, past) && same(one.content, past.content)
      return !isFiled(past) || !all.slice(0, at).some(twin)
    })
  while (kept.length > HISTORY_LIMIT) {
    const automatic = kept.findLastIndex(({ by }, at) => at > 0 && by !== 'hand')
    if (automatic === -1) break
    kept.splice(automatic, 1)
  }
  return kept
}

/** `undefined` when both changed the same block or cell, or when `base` is not known and they differ. */
export function mergeContent(
  base: JsonValue | undefined,
  mine: JsonValue,
  theirs: JsonValue,
): JsonValue | undefined {
  const one = changed(base === undefined ? undefined : { value: base }, mine, theirs)
  if (one) return one.value
  if (base === undefined) return undefined

  if (isCollection(base) && isCollection(mine) && isCollection(theirs)) {
    const [from, ...sides] = withoutLostColumns(base, mine, theirs) ?? []
    return from && (mergeJson(from, sides[0], sides[1]) as JsonValue | undefined)
  }
  if (!Array.isArray(base) || !Array.isArray(mine) || !Array.isArray(theirs)) return undefined

  const merged = mergeJson(base.map(closed), mine.map(closed), theirs.map(closed))
  if (merged === undefined) return undefined
  const blocks = (merged as ClosedBlock[]).map(opened)
  // Moved on one side and changed on the other, a block would be there twice.
  const ids = idsOf(blocks)
  if (new Set(ids).size < ids.length) return undefined
  const from = ownOf(base)
  const [here, there] = [ownOf(mine), ownOf(theirs)]
  return isJoined(from, here, there) || isJoined(from, there, here) ? undefined : blocks
}

/**
 * Whether `side` may have joined to the block above it one that `other` has
 * changed: its text would be there twice.
 */
function isJoined(base: OwnFields, side: OwnFields, other: OwnFields): boolean {
  const differs = (one: OwnFields, id: JsonValue) => !same(one.get(id), base.get(id))
  let above: JsonValue | undefined
  for (const id of base.keys()) {
    if (side.has(id)) above = id
    else if (above !== undefined && differs(side, above) && other.has(id) && differs(other, id))
      return true
  }
  return false
}

/**
 * A block whose own fields merge as one: half of a table from one device and
 * half from the other is not a table. The blocks inside it merge one by one.
 */
type ClosedBlock = { id?: JsonValue; own: [JsonValue]; children?: ClosedBlock[] }

function closed(block: JsonValue): ClosedBlock {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return { own: [block] }
  const { id, children, ...own } = block
  return {
    ...(id === undefined ? {} : { id }),
    own: [own],
    ...(Array.isArray(children) ? { children: children.map(closed) } : {}),
  }
}

function opened({ id, own: [own], children }: ClosedBlock): JsonValue {
  return {
    ...(id === undefined ? {} : { id }),
    ...(own as { [key: string]: JsonValue }),
    ...(children ? { children: children.map(opened) } : {}),
  }
}

function idsOf(blocks: readonly JsonValue[]): JsonValue[] {
  return blocks.flatMap((block) => {
    const { id, children } = block as { id?: JsonValue; children?: JsonValue[] }
    return [id ?? null, ...(children ? idsOf(children) : [])]
  })
}

/** What each block holds, by its id and in their order, without the blocks inside it. */
type OwnFields = Map<JsonValue, unknown>

function ownOf(blocks: readonly JsonValue[]): OwnFields {
  return new Map(
    blocks.flatMap((block) => {
      const { id, children, ...own } = block as { id?: JsonValue; children?: JsonValue[] }
      return [[id ?? null, own] as const, ...(children ? ownOf(children) : [])]
    }),
  )
}

const columnOf = (from: CollectionContent, id: string) =>
  from.properties.find((column) => column.id === id)

/**
 * The three versions without the cells of the columns that one side deleted: a
 * row that only lost them has not changed. `undefined` when the other side has
 * written in one of those columns, or renamed it.
 */
function withoutLostColumns(
  base: CollectionContent,
  mine: CollectionContent,
  theirs: CollectionContent,
): CollectionContent[] | undefined {
  const lost = base.properties.filter(({ id }) => !columnOf(mine, id) || !columnOf(theirs, id))
  const before = new Map(base.rows.map(({ id, cells }) => [id, cells]))
  for (const { id } of lost) {
    for (const side of [mine, theirs]) {
      const column = columnOf(side, id)
      if (!column) continue
      const written = side.rows.some(({ id: row, cells: { [id]: cell = null } }) => {
        return cell !== null && cell !== '' && cell !== before.get(row)?.[id]
      })
      if (written || !same(column, columnOf(base, id))) return undefined
    }
  }
  const ids = new Set(lost.map(({ id }) => id))
  return [base, mine, theirs].map((side) => ({
    ...side,
    rows: side.rows.map((row) => ({
      ...row,
      cells: Object.fromEntries(Object.entries(row.cells).filter(([id]) => !ids.has(id))),
    })),
  }))
}
