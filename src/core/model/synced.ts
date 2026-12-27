/**
 * The notebook as records that devices merge one by one.
 *
 * Each page is one record: its text, its kept versions, its place in the tree
 * and on the map. Each file is another. What is derived (search, links) is not
 * sent but rebuilt, and no key is ever part of a record: every device keeps its
 * own, under its own passphrase.
 */

import { isCollection } from './collection'
import type { Doc, DocId, JsonValue, Point } from './types'

export type SyncedPage = Doc & { readonly position?: Point }

/** A file, with its bytes as bytes: an array of numbers is four times their size. */
export type SyncedFile = {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly bytes: Uint8Array
}

export type SyncedRecords = ReadonlyMap<string, SyncedPage | SyncedFile>

export type SyncedChanges = {
  readonly put: SyncedRecords
  readonly remove: readonly string[]
  /** What each of them was when it was read, absent when there was none. */
  readonly expected: ReadonlyMap<string, unknown>
}

const PAGE = 'page/'
const FILE = 'file/'

export const pageKey = (id: DocId): string => PAGE + id
export const fileKey = (id: string): string => FILE + id

/** Which page or file a record is, `undefined` for a kind this version does not know. */
export function placeOf(key: string): { kind: 'page' | 'file'; id: string } | undefined {
  if (key.startsWith(PAGE)) return { kind: 'page', id: key.slice(PAGE.length) }
  if (key.startsWith(FILE)) return { kind: 'file', id: key.slice(FILE.length) }
  return undefined
}

/** The pages, or the files, that some keys name. */
export const idsOf = (kind: 'page' | 'file', keys: readonly string[]): string[] =>
  keys.map(placeOf).flatMap((place) => (place?.kind === kind ? [place.id] : []))

/** By value, whatever the order of the fields. A field that holds `undefined` counts as none. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array && b instanceof Uint8Array) || a.length !== b.length) return false
    return a.every((byte, at) => byte === b[at])
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!(Array.isArray(a) && Array.isArray(b)) || a.length !== b.length) return false
    return a.every((item, at) => same(item, b[at]))
  }
  const [mine, theirs] = [a, b].map((value) =>
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as [[string, unknown][], [string, unknown][]]
  const other = new Map(theirs)
  return (
    mine.length === theirs.length &&
    mine.every(([key, field]) => other.has(key) && same(field, other.get(key)))
  )
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isNumber = (value: unknown): value is number => Number.isFinite(value)
const isDate = (value: unknown): boolean => isText(value) && !Number.isNaN(Date.parse(value))
const isList = (value: unknown, ofItems: (item: Record<string, unknown>) => boolean): boolean =>
  Array.isArray(value) && value.every((item) => isRecord(item) && ofItems(item))
const isNamed = ({ id, name }: Record<string, unknown>): boolean => isText(id) && isText(name)

/** Blocks of text, or a database: no other content shows anything. */
const isContent = (value: JsonValue): boolean =>
  isCollection(value)
    ? isList(
        value.properties,
        (one) => isNamed(one) && isText(one['type']) && Array.isArray(one['options']),
      ) &&
      isList(value.rows, ({ id, cells }) => isText(id) && isRecord(cells)) &&
      isList(
        value.views,
        (one) => isNamed(one) && Array.isArray(one['filters']) && Array.isArray(one['sorts']),
      )
    : isList(value, () => true)

/**
 * Whether this version of Nook can show what came from another device. One
 * broken page in the index is enough to stop the whole notebook from opening.
 */
export function isReadable(key: string, value: unknown): value is SyncedPage | SyncedFile {
  const place = placeOf(key)
  if (!place || !isRecord(value) || value['id'] !== place.id || place.id === '') return false
  if (place.kind === 'file') {
    return isText(value['name']) && isText(value['type']) && value['bytes'] instanceof Uint8Array
  }
  const { parentId, title, icon, createdAt, updatedAt, order, content, history, position } = value
  return (
    (parentId === null || isText(parentId)) &&
    isText(title) &&
    (icon === null || isText(icon)) &&
    isDate(createdAt) &&
    isDate(updatedAt) &&
    isNumber(order) &&
    isContent(content as JsonValue) &&
    (history === undefined ||
      (Array.isArray(history) &&
        history.every(
          (past) => isRecord(past) && isDate(past['at']) && isContent(past['content'] as JsonValue),
        ))) &&
    (position === undefined ||
      (isRecord(position) && isNumber(position['x']) && isNumber(position['y'])))
  )
}
