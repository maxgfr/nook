import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileKey, pageKey, type SyncedPage } from '../../core/model/synced'
import { Vault } from '../../core/vault'
import { Drafts, drafts } from '../editor/drafts'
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

  it('makes again, with what was being typed, a page that another window synced away', async () => {
    const name = `nook-adapter-${++counter}`
    const [typing, syncing] = [await Vault.open(name), await Vault.open(name)]
    const typed = new Drafts()
    typed.synced = () => true
    typed.saveIn(typing)
    const parent = await typing.createDoc({ title: 'Travel' })
    const { id } = await typing.createDoc({ title: 'Trip', parentId: parent.id })
    const draft = typed.of(id)
    draft.hold()
    draft.over(await typing.readDoc(id))
    draft.schedule({ content: [{ type: 'paragraph', content: 'Train' }] })
    await typed.flush()

    draft.schedule({ title: 'Trip to Porto' })
    const adapter = adapterOf(syncing)
    const now = await adapter.read()
    const gone = [pageKey(id), pageKey(parent.id)]
    expect(await adapter.apply(given([], gone, new Map(now)))).toBe(true)
    expect(await typed.flush()).toBe(true)
    expect((await adapter.read()).get(pageKey(id))).toMatchObject({
      title: 'Trip to Porto',
      parentId: null,
      content: [{ type: 'paragraph', content: 'Train' }],
    })

    // Deleted here, by whoever is typing: it stays deleted
    draft.schedule({ title: 'Too late' })
    await typing.deleteDoc(id)
    await typed.flush()
    expect([...(await adapter.read()).keys()]).toEqual([])
    // Nor is one made again once the sync is off
    const other = await typing.createDoc({ title: 'Alone' })
    typed.synced = () => false
    const alone = typed.of(other.id)
    alone.hold()
    alone.over(await typing.readDoc(other.id))
    alone.schedule({ title: 'Alone, still' })
    await syncing.deleteDoc(other.id)
    await typed.flush()
    expect([...(await adapter.read()).keys()]).toEqual([])
  })

  it('leaves a page, with its pictures, to another window that is typing in it', async () => {
    const name = `nook-adapter-${++counter}`
    const [typing, syncing] = [await Vault.open(name), await Vault.open(name)]
    const typed = new Drafts()
    typed.synced = () => true
    typed.saveIn(typing)
    const window = new BroadcastChannel('nook.typing')
    window.addEventListener('message', () => void typed.flush())
    const file = await typing.putBlob({ name: 'a.png', type: 'image/png', bytes: Uint8Array.of(1) })
    const { id } = await typing.createDoc({ title: 'Trip' })
    const image = { type: 'image', props: { url: `nook:${file}` } }
    await typing.saveDoc(id, { content: [image] })
    const adapter = adapterOf(syncing)
    const now = new Map(await adapter.read())
    const draft = typed.of(id)
    draft.hold()
    draft.over(await typing.readDoc(id))
    draft.schedule({ title: 'Trip to Porto' })
    expect(await adapter.apply(given([], [pageKey(id), fileKey(file)], now))).toBe(false)
    const after = await adapter.read()
    expect(after.get(pageKey(id))).toMatchObject({ title: 'Trip to Porto' })
    expect(after.has(fileKey(file))).toBe(true)
    window.close()
  })

  it('asks for the pictures of a page that comes back, instead of deleting them there', async () => {
    const vault = await freshVault()
    drafts.saveIn(vault)
    const file = await vault.putBlob({ name: 'a.png', type: 'image/png', bytes: Uint8Array.of(1) })
    const { id } = await vault.createDoc({ title: 'Trip' })
    await vault.saveDoc(id, { content: [{ type: 'image', props: { url: `nook:${file}` } }] })
    const adapter = adapterOf(vault)
    const page = (await adapter.read()).get(pageKey(id)) as SyncedPage
    await vault.deleteDoc(id)
    const wrote = vi.fn()
    const back = { ...given([[pageKey(id), { ...page, title: 'Porto' }]], [], new Map()), wrote }
    expect(await adapter.apply(back)).toBe(false)
    expect(wrote).toHaveBeenCalled()
    expect(adapter.skip?.(fileKey(file))).toBe(true)
    // Asked once: a picture that no device has does not make it start again
    const later = { ...given([[pageKey(id), page]], [], await adapter.read()), wrote }
    expect(await adapter.apply(later)).toBe(true)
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
