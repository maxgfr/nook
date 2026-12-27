import { afterEach, describe, expect, it } from 'vitest'
import { fileKey, pageKey, type SyncedPage } from '../../core/model/synced'
import { Vault } from '../../core/vault'
import { drafts } from '../editor/drafts'
import { adapterOf } from './sync'

let counter = 0
const freshVault = () => Vault.open(`nook-adapter-${++counter}`)

const given = (put: [string, unknown][], remove: string[], expected: Map<string, unknown>) => ({
  put: new Map(put),
  remove,
  expected,
  wrote: () => undefined,
})

describe('what localkeep is told of the notebook', () => {
  afterEach(() => drafts.of('a').discard())

  it('has every page and file, what was just typed included', async () => {
    const vault = await freshVault()
    drafts.saveIn(vault)
    const { id } = await vault.createDoc({ title: 'Trip' })
    const file = await vault.putBlob({ name: 'a.png', type: 'image/png', bytes: Uint8Array.of(1) })
    const draft = drafts.of(id)
    draft.hold()
    draft.schedule({ title: 'Trip to Porto' })
    const adapter = adapterOf(vault)
    const records = await adapter.read()
    expect([...records.keys()].toSorted()).toEqual([fileKey(file), pageKey(id)].toSorted())
    expect(records.get(pageKey(id))).toMatchObject({ title: 'Trip to Porto' })
    expect(adapter.label?.(pageKey(id), records.get(pageKey(id)))).toBe('Trip to Porto')
    expect(adapter.label?.(fileKey(file), records.get(fileKey(file)))).toBe('a.png')
    draft.discard()
  })

  it('leaves alone a kind of record, or a page, that this version cannot show', async () => {
    const vault = await freshVault()
    drafts.saveIn(vault)
    await vault.createDoc({ title: 'Trip' })
    const adapter = adapterOf(vault)
    const now = await adapter.read()
    expect(adapter.owns?.('drawing/x')).toBe(false)
    const [key, page] = [...now][0]! as [string, SyncedPage]
    expect(adapter.skip?.(key)).toBeFalsy()
    const broken = { ...page, order: 'first' }
    expect(await adapter.apply(given([[key, broken]], [], now))).toBe(true)
    expect(Object.values(vault.index.docs)[0]?.title).toBe('Trip')
    // Neither sent nor taken for deleted during this sync
    expect(adapter.skip?.(key)).toBe(true)
  })

  it('writes nothing once it was stopped', async () => {
    const vault = await freshVault()
    drafts.saveIn(vault)
    await vault.createDoc({ title: 'Trip' })
    const adapter = adapterOf(vault)
    const now = await adapter.read()
    const [key] = [...now.keys()]
    const stopped = { ...given([], [key!], now), signal: AbortSignal.abort() }
    await expect(Promise.resolve(adapter.apply(stopped))).rejects.toThrow()
    expect(Object.keys(vault.index.docs)).toHaveLength(1)
  })
})
