/**
 * The export, as a file: written so that it can always be written, and read
 * without trusting it.
 *
 * A backup is opened on the worst day, sometimes after a sync client or an
 * editor has been at it. So reading refuses what is not an export, and repairs
 * what is: a page with a broken date or a missing parent is still a page
 * someone wants back.
 */

import { BLOB_PREFIX } from './model/blobs'
import { newId, type Doc, type JsonValue, type Snapshot } from './model/types'
import type { StoredBlob, VaultExport } from './vault'

export class ImportError extends Error {
  override readonly name = 'ImportError'
}

/**
 * The text of an export, in pieces.
 *
 * In pieces because one string has a maximum length — about half a gigabyte —
 * and files are stored as arrays of numbers: a few dozen photos were enough for
 * a notebook to become impossible to export, and with it impossible to protect
 * with a passphrase. The bytes are written on one line for the same reason.
 */
export function exportParts(data: VaultExport): string[] {
  const { docs, blobs, ...head } = data
  const parts = [`${JSON.stringify(head, null, 2).slice(0, -2)},\n  "docs": [`]
  list(parts, docs, (doc) => JSON.stringify(doc, null, 2))
  if (blobs) {
    parts.push('],\n  "blobs": [')
    list(parts, blobs, (blob) => JSON.stringify(blob))
  }
  parts.push(']\n}\n')
  return parts
}

function list<T>(parts: string[], items: readonly T[], text: (item: T) => string): void {
  items.forEach((item, at) => parts.push(at === 0 ? '\n' : ',\n', text(item)))
  if (items.length > 0) parts.push('\n  ')
}

/** Reads the text of an export back. */
export function parseExport(text: string): VaultExport {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ImportError('This file is not a Nook export, or only a part of it was copied.')
  }
  return checkedExport(parsed)
}

/** Presents an export in the shape the vault expects, or refuses it. */
export function checkedExport(data: unknown, now: Date = new Date()): VaultExport {
  if (!isRecord(data) || data['format'] !== 'nook-export' || data['version'] !== 1) {
    throw new ImportError('This file is not a Nook export this version can read.')
  }
  if (!Array.isArray(data['docs'])) {
    throw new ImportError('This export is damaged: its list of pages is missing.')
  }

  const exportedAt = dateOr(data['exportedAt'], now.toISOString())
  const docs = new Map<string, Doc>()
  data['docs'].forEach((raw: unknown, at) => {
    if (!isRecord(raw) || typeof raw['id'] !== 'string' || raw['id'] === '') {
      throw new ImportError(`This export is damaged: page ${at + 1} cannot be read.`)
    }
    const createdAt = dateOr(raw['createdAt'], exportedAt)
    const history = snapshots(raw['history'])
    const page = {
      id: raw['id'],
      parentId: typeof raw['parentId'] === 'string' ? raw['parentId'] : null,
      title: typeof raw['title'] === 'string' ? raw['title'] : '',
      icon: typeof raw['icon'] === 'string' ? raw['icon'] : null,
      createdAt,
      updatedAt: dateOr(raw['updatedAt'], createdAt),
      order: typeof raw['order'] === 'number' && Number.isFinite(raw['order']) ? raw['order'] : at,
      content: isRecord(raw['content']) || Array.isArray(raw['content']) ? raw['content'] : [],
      ...(history.length > 0 ? { history } : {}),
    } as Doc
    // Two pages under one name, as when two exports were joined by hand. The
    // first keeps it, because that is the one links and embeds may mean; the
    // other is still a page someone wrote. Written twice, it is one page.
    const namesake = docs.get(page.id)
    if (namesake && JSON.stringify(namesake) === JSON.stringify(page)) return
    const id = namesake ? newId() : page.id
    docs.set(id, { ...page, id })
  })

  return {
    format: 'nook-export',
    version: 1,
    exportedAt,
    docs: rooted(docs),
    blobs: Array.isArray(data['blobs']) ? data['blobs'].filter(isBlob) : [],
  }
}

/**
 * Makes sure every page can be reached from the top.
 *
 * Two pages each inside the other appear nowhere, and neither does a page
 * inside one the file does not hold.
 */
function rooted(docs: ReadonlyMap<string, Doc>): Doc[] {
  const parents = new Map<string, string | null>()
  for (const doc of docs.values()) {
    const seen = new Set([doc.id])
    let above = doc.parentId
    while (above !== null && !seen.has(above) && docs.has(above)) {
      seen.add(above)
      above = parents.has(above)
        ? (parents.get(above) ?? null)
        : (docs.get(above)?.parentId ?? null)
    }
    const lost = doc.parentId !== null && !docs.has(doc.parentId)
    parents.set(doc.id, lost || above === doc.id ? null : doc.parentId)
  }
  return [...docs.values()].map((doc) => ({ ...doc, parentId: parents.get(doc.id) ?? null }))
}

/**
 * Points content at the new names of the pages and files it refers to.
 *
 * Only where a reference is kept: `docId` names an embedded page, and `url`
 * names a stored file after `nook:`. The same characters anywhere else — in a
 * sentence, a caption, the cell of a table — are something a person wrote, and
 * an import has no business changing it.
 */
export function renamed(content: JsonValue, names: ReadonlyMap<string, string>): JsonValue {
  if (names.size === 0) return content
  if (Array.isArray(content)) return content.map((child) => renamed(child, names))
  if (content === null || typeof content !== 'object') return content
  return Object.fromEntries(
    Object.entries(content).map(([key, child]) => [
      key,
      typeof child === 'string' ? renamedReference(key, child, names) : renamed(child, names),
    ]),
  )
}

function renamedReference(key: string, value: string, names: ReadonlyMap<string, string>): string {
  if (key === 'docId') return names.get(value) ?? value
  if (key !== 'url' || !value.startsWith(BLOB_PREFIX)) return value
  const next = names.get(value.slice(BLOB_PREFIX.length))
  return next === undefined ? value : `${BLOB_PREFIX}${next}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dateOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : fallback
}

function snapshots(value: unknown): Snapshot[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (candidate): candidate is Snapshot =>
      isRecord(candidate) &&
      dateOr(candidate['at'], '') !== '' &&
      (isRecord(candidate['content']) || Array.isArray(candidate['content'])),
  )
}

function isBlob(value: unknown): value is StoredBlob {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    value['id'] !== '' &&
    typeof value['name'] === 'string' &&
    typeof value['type'] === 'string' &&
    Array.isArray(value['bytes']) &&
    value['bytes'].every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  )
}
