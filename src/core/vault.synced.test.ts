import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { fileKey, pageKey, type SyncedChanges, type SyncedPage } from './model/synced'
import type { JsonValue } from './model/types'
import { openDatabase, read, readAll, STORES, write, type StoreName } from './storage/idb'
import { LostSyncKeyError, Vault, type VaultExport } from './vault'

let counter = 0
const freshName = () => `nook-synced-${++counter}`
const PASSPHRASE = 'correct horse battery'

const text = (value: string, id = 'a'): JsonValue => ({
  id,
  type: 'paragraph',
  props: {},
  content: [{ type: 'text', text: value, styles: {} }],
  children: [],
})
const picture = (file: string): JsonValue => ({
  id: 'i',
  type: 'image',
  props: { url: `nook:${file}` },
  children: [],
})

/** What a sync asks: `now` is what it read, `change` what it wants instead. */
const changes = (
  now: ReadonlyMap<string, unknown>,
  put: SyncedPage[],
  remove: string[] = [],
): SyncedChanges => ({
  put: new Map(put.map((page) => [pageKey(page.id), page])),
  remove,
  expected: new Map(now),
})

async function contentsOf(name: string) {
  const db = await openDatabase(name)
  const all: Record<string, unknown> = {}
  for (const store of STORES) all[store] = await readAll(db, store)
  db.close()
  return all
}

describe('a notebook of the version before the sync', () => {
  type Stored = Record<StoreName, [string, unknown][]>
  const saved = JSON.parse(readFileSync('e2e/fixtures/vaults-0.4.6.json', 'utf8')) as {
    device: Stored
    passphrase: Stored
    opened: Pick<VaultExport, 'docs' | 'blobs'>
  }
  const revive = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(revive)
    if (typeof value !== 'object' || value === null) return value
    if ('$bytes' in value) return Uint8Array.from(Buffer.from(String(value.$bytes), 'base64'))
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, revive(field)]))
  }

  it.each(['device', 'passphrase'] as const)(
    'opens as it was (%s), and is only read',
    async (kind) => {
      const name = freshName()
      const db = await openDatabase(name)
      for (const store of STORES)
        for (const [key, value] of saved[kind][store]) await write(db, store, key, revive(value))
      db.close()
      const before = await contentsOf(name)

      const vault = await (kind === 'device' ? Vault.open(name) : Vault.unlock(PASSPHRASE, name))
      const exported = await vault.exportAll()
      expect(exported.docs.map(({ title }) => title).toSorted()).toEqual([
        'Budget',
        'Reading list',
        'Trip to Porto',
      ])
      if (kind === 'device')
        expect(exported.docs.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
          saved.opened.docs.toSorted((a, b) => a.id.localeCompare(b.id)),
        )
      const { records, unreadable } = await vault.readSynced()
      expect(records.size).toBe(4)
      expect(unreadable.size).toBe(0)
      const books = [...records.values()].find(
        (one) => 'title' in one && one.title.startsWith('Rea'),
      )
      expect(books).toMatchObject({ position: { x: 40, y: -120 } })
      expect(await contentsOf(name)).toEqual(before)
      vault.close()
    },
  )
})

async function notebook() {
  const vault = await Vault.open(freshName())
  const trip = await vault.createDoc({ title: 'Trip' })
  await vault.saveDoc(trip.id, { content: [text('Train')] })
  const budget = await vault.createDoc({ title: 'Budget', parentId: trip.id })
  const { records } = await vault.readSynced()
  return { vault, trip: records.get(pageKey(trip.id)) as SyncedPage, budget, records }
}

describe('what a sync reads and writes', () => {
  it('writes a page with its versions, its place and what the search knows of it', async () => {
    const { vault, trip, records } = await notebook()
    const told = vi.fn()
    vault.onWrite(told)
    const theirs: SyncedPage = {
      ...trip,
      title: 'Porto',
      content: [text('Boat #river')],
      history: [{ at: trip.createdAt, content: [text('Train')] }],
      position: { x: 3, y: 4 },
    }
    expect(await vault.writeSynced(changes(records, [theirs]))).toBe('written')
    expect((await vault.readSynced()).records.get(pageKey(trip.id))).toEqual(theirs)
    expect(vault.index.facets[trip.id]?.terms).toContain('boat')
    expect(vault.index.positions[trip.id]).toEqual({ x: 3, y: 4 })
    // It came from there: nothing to send
    expect(told).not.toHaveBeenCalled()
    await vault.saveDoc(trip.id, { title: 'Lisbon' })
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('writes nothing once a page is no longer what the sync read, or when told not to', async () => {
    const { vault, trip, records } = await notebook()
    await vault.saveDoc(trip.id, { title: 'Typed meanwhile' })
    const theirs = { ...trip, title: 'Porto' }
    expect(await vault.writeSynced(changes(records, [theirs]))).toBe('changed')
    expect(await vault.writeSynced(changes(records, [], [pageKey(trip.id)]))).toBe('changed')
    const { records: now } = await vault.readSynced()
    expect(await vault.writeSynced(changes(now, [theirs]), () => false)).toBe('changed')
    expect(vault.index.docs[trip.id]?.title).toBe('Typed meanwhile')
    expect(await vault.writeSynced(changes(now, [theirs]))).toBe('written')
  })

  it('brings to the top a page whose parent the other device deleted', async () => {
    const { vault, trip, budget, records } = await notebook()
    expect(await vault.writeSynced(changes(records, [], [pageKey(trip.id)]))).toBe('adjusted')
    expect(vault.children(null).map(({ id }) => id)).toEqual([budget.id])
    expect((await vault.readDoc(budget.id)).title).toBe('Budget')
  })

  it('keeps a file that a page here still shows, and deletes one that none does', async () => {
    const { vault, trip } = await notebook()
    const bytes = Uint8Array.of(1, 2, 3)
    const shown = await vault.putBlob({ name: 'a.png', type: 'image/png', bytes })
    const alone = await vault.putBlob({ name: 'b.png', type: 'image/png', bytes })
    await vault.saveDoc(trip.id, { content: [picture(shown)] })
    const { records } = await vault.readSynced()
    expect(records.get(fileKey(shown))).toEqual({
      id: shown,
      name: 'a.png',
      type: 'image/png',
      bytes,
    })
    const both = [fileKey(shown), fileKey(alone)]
    expect(await vault.writeSynced(changes(records, [], both))).toBe('adjusted')
    const { records: now } = await vault.readSynced()
    expect([...now.keys()].filter((key) => key.startsWith('file/'))).toEqual([fileKey(shown)])
    // Only an older version of the page shows it: still needed
    await vault.saveDoc(trip.id, { content: [text('none')] }, { snapshot: 'always' })
    const later = (await vault.readSynced()).records
    expect(await vault.writeSynced(changes(later, [], [fileKey(shown)]))).toBe('adjusted')
  })

  it('reads a file again once another one has taken its place', async () => {
    const name = freshName()
    const vault = await Vault.open(name)
    const other = await Vault.open(name)
    const trip = await vault.createDoc({ title: 'Trip' })
    const file = { name: 'a.png', type: 'image/png', bytes: Uint8Array.of(1) }
    const id = await vault.putBlob(file)
    await vault.saveDoc(trip.id, { content: [picture(id)] })
    for (const one of [vault, other]) await one.readSynced()
    const saved = await vault.exportAll()
    await vault.deleteDoc(trip.id)
    const blobs = [{ ...file, id, bytes: [2] }]
    await vault.importAll({ ...saved, blobs }, 'merge')
    for (const one of [vault, other])
      await vi.waitFor(async () =>
        expect((await one.readSynced()).records.get(fileKey(id))).toMatchObject({
          bytes: Uint8Array.of(2),
        }),
      )
    vault.close()
    other.close()
  })

  it('names what no longer opens instead of taking it for deleted', async () => {
    const name = freshName()
    const vault = await Vault.open(name)
    const { id } = await vault.createDoc({ title: 'Trip' })
    const db = await openDatabase(name)
    const envelope = (await read<{ ct: Uint8Array }>(db, 'docs', id))!
    await write(db, 'docs', id, { ...envelope, ct: envelope.ct.slice(0, 20) })
    db.close()
    const { records, unreadable } = await vault.readSynced()
    expect(records.size).toBe(0)
    expect([...unreadable]).toEqual([pageKey(id)])
    expect(await vault.writeSynced(changes(records, [], [pageKey(id)]))).toBe('changed')
  })

  it('joins what is typed here with what came meanwhile, and keeps a version only when it cannot', async () => {
    const { vault, trip, records } = await notebook()
    const base = trip.content
    const theirs = { ...trip, content: [text('Train'), text('Hotel', 'b')] }
    await vault.writeSynced(changes(records, [theirs]))
    const mine = [text('Train at ten')]
    const joined = [text('Train at ten'), text('Hotel', 'b')]
    await vault.saveDoc(trip.id, { content: mine }, { base, merge: () => joined })
    const once = await vault.readDoc(trip.id)
    expect(once.content).toEqual(joined)
    expect(JSON.stringify(once.history ?? [])).not.toContain('Hotel')

    await vault.saveDoc(trip.id, { content: mine }, { base, merge: () => undefined })
    const twice = await vault.readDoc(trip.id)
    expect(twice.content).toEqual(mine)
    expect(twice.history?.[0]?.content).toEqual(joined)
  })
})

/** What a key makes of three bytes: the same one makes the same. */
const sealed = async (key: CryptoKey) =>
  Buffer.from(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: new Uint8Array(12) },
      key,
      Uint8Array.of(1, 2, 3),
    ),
  ).toString('hex')

describe('the key of what the sync stores here', () => {
  it('is made once, cannot leave, and follows the notebook through its passphrases', async () => {
    const name = freshName()
    const vault = await Vault.open(name)
    expect(Object.keys((await contentsOf(name))['meta'] as object)).toHaveLength(2)
    const beforeNew = vi.fn(() => Promise.resolve())
    const key = await vault.syncKey(beforeNew)
    expect(beforeNew).toHaveBeenCalledTimes(1)
    expect(key.extractable).toBe(false)
    const once = await sealed(key)

    await vault.enablePassphrase(PASSPHRASE)
    expect(await sealed(await vault.syncKey(beforeNew))).toBe(once)
    vault.close()
    const reopened = await Vault.unlock(PASSPHRASE, name)
    expect(await sealed(await reopened.syncKey(beforeNew))).toBe(once)
    await reopened.disablePassphrase()
    expect(await sealed(await reopened.syncKey(beforeNew))).toBe(once)
    expect(beforeNew).toHaveBeenCalledTimes(1)
  })

  it('is made again once it no longer opens, but only when told to let go of what it sealed', async () => {
    const name = freshName()
    const vault = await Vault.open(name)
    const once = await sealed(await vault.syncKey(() => Promise.resolve()))
    const db = await openDatabase(name)
    const envelope = (await read<{ ct: Uint8Array }>(db, 'meta', 'syncKey'))!
    await write(db, 'meta', 'syncKey', { ...envelope, ct: envelope.ct.toReversed() })
    db.close()
    const beforeNew = vi.fn(() => Promise.resolve())
    await expect(vault.syncKey(beforeNew)).rejects.toThrow(LostSyncKeyError)
    expect(beforeNew).not.toHaveBeenCalled()
    expect(await sealed(await vault.syncKey(beforeNew, { anew: true }))).not.toBe(once)
    expect(beforeNew).toHaveBeenCalledTimes(1)
  })
})

it('keeps the files of a deleted page that the sync can still put back', async () => {
  const vault = await Vault.open(freshName())
  const file = (name: string) =>
    vault.putBlob({ name, type: 'image/png', bytes: Uint8Array.of(name.length) })
  const [kept, gone] = [await file('kept.png'), await file('gone')]
  const { id } = await vault.createDoc({ title: 'Trip' })
  const child = await vault.createDoc({ title: 'Budget', parentId: id })
  await vault.saveDoc(id, { content: [picture(kept)] })
  await vault.saveDoc(child.id, { content: [picture(gone)] })
  vault.isSetAside = (page) => page === id
  await vault.deleteDoc(id)
  expect([...(await vault.readSynced()).records.keys()]).toEqual([fileKey(kept)])
})
