import { describe, expect, it } from 'vitest'
import { mergeContent, mergePages } from './merge'
import { isReadable, pageKey, fileKey, placeOf, same, type SyncedPage } from './synced'
import { HISTORY_LIMIT, type JsonValue, type Snapshot } from './types'

const at = (minute: number) => new Date(Date.UTC(2026, 7, 4, 10, minute)).toISOString()

const block = (id: string, text: string, children: JsonValue[] = []): JsonValue => ({
  id,
  type: 'paragraph',
  props: { textColor: 'default' },
  content: [{ type: 'text', text, styles: {} }],
  children,
})

const page = (more: Partial<SyncedPage> = {}): SyncedPage => ({
  id: 'p',
  parentId: null,
  title: 'Trip',
  icon: null,
  createdAt: at(0),
  updatedAt: at(0),
  order: 0,
  content: [block('a', 'Train'), block('b', 'Hotel')],
  ...more,
})

const BASE = page()

const filed = (minute: number, text = String(minute), by?: 'hand'): Snapshot => ({
  at: at(minute),
  content: [block('a', text)],
  ...(by && { by }),
})

const table = (cells: string[], color: string): JsonValue => ({
  id: 't',
  type: 'table',
  props: { textColor: color },
  content: { type: 'tableContent', rows: cells },
  children: [],
})

const list = (one: string, two: string) => [
  block('a', 'List', [block('a1', one), block('a2', two)]),
]

describe('merging a page', () => {
  it('keeps what each device wrote in blocks of its own', () => {
    const mine = page({
      updatedAt: at(1),
      content: [block('a', 'Train at ten'), block('b', 'Hotel')],
    })
    const theirs = page({
      updatedAt: at(2),
      content: [block('a', 'Train'), block('b', 'Hotel'), block('c', 'Ticket')],
    })
    const merged = mergePages(BASE, mine, theirs)
    expect(merged?.content).toEqual([
      block('a', 'Train at ten'),
      block('b', 'Hotel'),
      block('c', 'Ticket'),
    ])
    // After both: a window that shows one of them has to read this one
    expect(merged!.updatedAt > at(2)).toBe(true)
    expect(mergePages(BASE, theirs, mine)).toEqual(merged)
  })

  it('leaves to the reader a block, a title or an icon that both changed', () => {
    const text = (value: string) => page({ content: [block('a', value), block('b', 'Hotel')] })
    expect(mergePages(BASE, text('Train at ten'), text('Train at nine'))).toBeUndefined()
    expect(mergePages(BASE, page({ title: 'Porto' }), page({ title: 'Lisbon' }))).toBeUndefined()
    expect(mergePages(BASE, page({ icon: 'a' }), page({ icon: 'b' }))).toBeUndefined()
    expect(mergePages(undefined, page({ title: 'Porto' }), BASE)).toBeUndefined()
    // The same change on both is not one
    expect(mergePages(BASE, text('Train at ten'), text('Train at ten'))?.content).toEqual(
      text('Train at ten').content,
    )
  })

  it('never mixes the inside of a block of two devices', () => {
    expect(
      mergeContent(
        [table(['1'], 'default')],
        [table(['1', '2'], 'default')],
        [table(['1'], 'red')],
      ),
    ).toBeUndefined()
  })

  it('merges the blocks inside a block', () => {
    expect(mergeContent(list('x', 'y'), list('x1', 'y'), list('x', 'y1'))).toEqual(list('x1', 'y1'))
  })

  it('never shows twice a block moved on one device and changed on the other', () => {
    const base = [block('a', 'A'), block('b', 'B')]
    const moved = [block('a', 'A', [block('b', 'B')])]
    const changed = [block('a', 'A'), block('b', 'B, longer')]
    const merged = mergeContent(base, moved, changed)
    expect(merged === undefined || !JSON.stringify(merged).match(/"id":"b".*"id":"b"/)).toBe(true)
  })

  it('never shows twice a paragraph joined to another on one device and changed on the other', () => {
    const base = [block('a', 'Book '), block('b', 'the train'), block('c', 'Hotel')]
    const joined = [block('a', 'Book the train'), block('c', 'Hotel')]
    const changed = [block('a', 'Book '), block('b', 'the train to Porto'), block('c', 'Hotel')]
    expect(mergeContent(base, joined, changed)).toBeUndefined()
    expect(mergeContent(base, changed, joined)).toBeUndefined()
    // Only deleted, it comes back changed, as before
    const deleted = [block('a', 'Book '), block('c', 'Hotel, two nights')]
    expect(mergeContent(base, deleted, changed)).toEqual([
      block('a', 'Book '),
      block('b', 'the train to Porto'),
      block('c', 'Hotel, two nights'),
    ])
    // Joined, with the other device writing elsewhere
    const elsewhere = [block('a', 'Book '), block('b', 'the train'), block('c', 'Hotel, one')]
    expect(mergeContent(base, joined, elsewhere)).toEqual([
      block('a', 'Book the train'),
      block('c', 'Hotel, one'),
    ])
  })

  it('takes a page out of the tree of neither: moved twice, it is where the last one has it', () => {
    const mine = page({ parentId: 'x', order: 3, updatedAt: at(1) })
    const theirs = page({ parentId: 'y', order: 1, updatedAt: at(2) })
    expect(mergePages(BASE, mine, theirs)).toMatchObject({ parentId: 'y', order: 1 })
    expect(mergePages(BASE, theirs, mine)).toMatchObject({ parentId: 'y', order: 1 })
    // Moved here, written there: both hold
    const written = page({ title: 'Porto', updatedAt: at(5) })
    expect(mergePages(BASE, mine, written)).toMatchObject({ parentId: 'x', title: 'Porto' })
  })

  it('keeps the place on the map, moved or taken away', () => {
    const placed = page({ position: { x: 1, y: 2 } })
    const moved = page({ position: { x: 5, y: 6 }, updatedAt: at(1) })
    const written = page({ position: { x: 1, y: 2 }, title: 'Porto', updatedAt: at(2) })
    expect(mergePages(placed, moved, written)).toMatchObject({ position: { x: 5, y: 6 } })
    const { position: _gone, ...away } = moved
    expect(mergePages(placed, away, written)).not.toHaveProperty('position')
  })

  it('gives back a page only one of them changed, field for field', () => {
    const theirs = page({ title: 'Porto', updatedAt: at(2) })
    expect(mergePages(BASE, BASE, theirs)).toBe(theirs)
  })

  it('keeps once the version that both devices filed of the page they started from', () => {
    const old = Array.from({ length: HISTORY_LIMIT }, (_, i) => filed(HISTORY_LIMIT - i))
    const base = page({ history: old })
    const side = (minute: number, by?: 'hand') =>
      page({ history: [filed(minute, 'before', by), ...old.slice(0, -1)], updatedAt: at(minute) })
    const merged = mergePages(base, side(40), side(45))?.history
    expect(merged).toEqual([filed(45, 'before'), ...old.slice(0, -1)])
    expect(mergePages(base, side(45), side(40))?.history).toEqual(merged)
    // Asked for, it stays
    const asked = mergePages(base, side(40, 'hand'), side(45))?.history
    expect(asked?.slice(0, 2)).toEqual([filed(45, 'before'), filed(40, 'before', 'hand')])
  })

  it('keeps the versions of both, without those one of them deleted', () => {
    const past = (minute: number, by?: 'hand'): Snapshot => ({
      at: at(minute),
      content: [block('a', String(minute))],
      ...(by && { by }),
    })
    const base = page({ history: [past(2), past(1)] })
    const mine = page({ history: [past(3), past(2), past(1)], updatedAt: at(3) })
    const theirs = page({ history: [past(4), past(2)], updatedAt: at(4) })
    expect(mergePages(base, mine, theirs)?.history?.map((one) => one.at)).toEqual([
      at(4),
      at(3),
      at(2),
    ])

    const many = (from: number, by?: 'hand') =>
      Array.from({ length: HISTORY_LIMIT }, (_, i) => past(from + HISTORY_LIMIT - i, by))
    const merged = mergePages(
      page(),
      page({ history: many(100, 'hand') }),
      page({ history: many(0) }),
    )!.history!
    expect(merged.filter(({ by }) => by === 'hand')).toHaveLength(HISTORY_LIMIT)
    expect(merged.length).toBeLessThanOrEqual(HISTORY_LIMIT + 1)
  })
})

const row = (id: string, cells: Record<string, JsonValue>): JsonValue => ({ id, cells })

describe('merging a database', () => {
  const columns = [
    { id: 'name', name: 'Name', type: 'text', options: [] },
    { id: 'pages', name: 'Pages', type: 'number', options: [] },
  ]
  const database = (rows: JsonValue[], properties = columns): JsonValue => ({
    kind: 'collection',
    properties,
    rows,
    views: [{ id: 'v', name: 'Table', kind: 'table', filters: [], sorts: [] }],
  })
  const base = database([row('1', { name: 'Maias', pages: null })])

  it('cell by cell, and row by row', () => {
    const mine = database([row('1', { name: 'The Maias', pages: null })])
    const theirs = database([
      row('1', { name: 'Maias', pages: 700 }),
      row('2', { name: 'Blindness', pages: null }),
    ])
    expect(mergeContent(base, mine, theirs)).toEqual(
      database([
        row('1', { name: 'The Maias', pages: 700 }),
        row('2', { name: 'Blindness', pages: null }),
      ]),
    )
    const other = database([row('1', { name: 'Os Maias', pages: null })])
    expect(mergeContent(base, mine, other)).toBeUndefined()
  })

  it('deletes a column with its empty cells, never with what was written in it meanwhile', () => {
    const without = database([row('1', { name: 'Maias' })], columns.slice(0, 1))
    const added = database([
      row('1', { name: 'Maias', pages: null }),
      row('2', { name: 'Blindness', pages: null }),
    ])
    expect(mergeContent(base, without, added)).toEqual(
      database([row('1', { name: 'Maias' }), row('2', { name: 'Blindness' })], columns.slice(0, 1)),
    )
    const filled = database([row('1', { name: 'Maias', pages: 700 })])
    expect(mergeContent(base, without, filled)).toBeUndefined()
  })

  it('keeps deleted a row that another device only took a column from', () => {
    const rows = [row('1', { name: 'Maias', pages: null }), row('2', { name: 'Os', pages: 9 })]
    const before = database(rows)
    const fewerRows = database([])
    const fewerColumns = database(
      [row('1', { name: 'Maias' }), row('2', { name: 'Os' })],
      columns.slice(0, 1),
    )
    const both = database([], columns.slice(0, 1))
    expect(mergeContent(before, fewerRows, fewerColumns)).toEqual(both)
    expect(mergeContent(before, fewerColumns, fewerRows)).toEqual(both)
  })

  it('never empties a column renamed on one device and deleted on the other', () => {
    const before = database([row('1', { name: 'Maias', pages: 700 })])
    const deleted = database([row('1', { name: 'Maias' })], columns.slice(0, 1))
    const renamed = database(
      [row('1', { name: 'Maias', pages: 700 })],
      [columns[0]!, { ...columns[1]!, name: 'Length' }],
    )
    expect(mergeContent(before, deleted, renamed)).toBeUndefined()
    expect(mergeContent(before, renamed, deleted)).toBeUndefined()
  })
})

describe('what comes from another device', () => {
  it('is refused as a database without what one needs to be shown', () => {
    const database = {
      kind: 'collection',
      properties: [{ id: 'name', name: 'Name', type: 'text', options: [] }],
      rows: [{ id: '1', cells: { name: 'Maias' } }],
      views: [{ id: 'v', name: 'Table', kind: 'table', filters: [], sorts: [] }],
    }
    expect(isReadable('page/p', { ...page(), content: database })).toBe(true)
    for (const broken of [
      { kind: 'collection' },
      { kind: 'drawing', strokes: [] },
      ['text'],
      { ...database, rows: [{ id: '1' }] },
      { ...database, properties: [{ id: 'name', name: 'Name', type: 'text' }] },
      { ...database, views: [{ id: 'v', name: 'Table', kind: 'table' }] },
    ])
      expect(isReadable('page/p', { ...page(), content: broken })).toBe(false)
  })

  it('names a page and a file, and no other kind', () => {
    expect(placeOf(pageKey('x'))).toEqual({ kind: 'page', id: 'x' })
    expect(placeOf(fileKey('x'))).toEqual({ kind: 'file', id: 'x' })
    expect(placeOf('drawing/x')).toBeUndefined()
  })

  it('is refused when this version cannot show it', () => {
    expect(isReadable('page/p', page({ position: { x: 1, y: 2 }, history: [] }))).toBe(true)
    for (const broken of [
      null,
      { ...page(), id: 'other' },
      { ...page(), title: 3 },
      { ...page(), order: null },
      { ...page(), updatedAt: 'yesterday' },
      { ...page(), content: 'text' },
      { ...page(), history: [{ at: at(1) }] },
      { ...page(), position: { x: 1 } },
    ])
      expect(isReadable('page/p', broken)).toBe(false)
    const file = { id: 'f', name: 'a.png', type: 'image/png', bytes: new Uint8Array(2) }
    expect(isReadable('file/f', file)).toBe(true)
    expect(isReadable('file/f', { ...file, bytes: [1, 2] })).toBe(false)
  })

  it('is compared by value', () => {
    expect(same({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1, d: undefined })).toBe(true)
    expect(same({ a: undefined }, { b: undefined })).toBe(true)
    expect(same({ a: null }, {})).toBe(false)
    expect(same([1, 2], [2, 1])).toBe(false)
    expect(same(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true)
    expect(same(Uint8Array.of(1, 2), [1, 2])).toBe(false)
  })
})
