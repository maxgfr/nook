import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Doc } from '../../core/model/types'
import { Drafts, type DraftStore } from './drafts'

const page = (id: string, more: Partial<Doc> = {}): Doc => ({
  id,
  parentId: null,
  title: 'As stored',
  icon: null,
  createdAt: '2026-08-04T10:00:00.000Z',
  updatedAt: '2026-08-04T10:00:00.000Z',
  order: 0,
  content: [{ text: 'as stored' }],
  ...more,
})

/** A notebook in memory, whose disk can be full. */
function notebook(...pages: Doc[]) {
  const docs: Record<string, Doc> = Object.fromEntries(pages.map((doc) => [doc.id, doc]))
  const saves: Parameters<DraftStore['saveDoc']>[] = []
  const store = {
    full: false,
    superseded: false,
    index: { schema: 3 as const, docs, facets: {}, positions: {} },
    saveDoc: (...asked: Parameters<DraftStore['saveDoc']>): ReturnType<DraftStore['saveDoc']> => {
      const [id, patch] = asked
      const doc = docs[id]
      if (store.full || store.superseded || !doc) return Promise.reject(new Error('Not saved.'))
      saves.push(asked)
      const saved = { ...doc, ...patch, updatedAt: `after save ${saves.length}` }
      docs[id] = saved
      return Promise.resolve(saved)
    },
  }
  return { store, docs, saves }
}

describe('what is typed outlives the editor', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('never lets a write that failed come back over a newer one of the same page', async () => {
    const { store, docs, saves } = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn(store)

    store.full = true
    const first = drafts.of('a')
    const close = first.hold()
    first.over(page('a'))
    first.schedule({ title: 'First name' })
    close()
    await vi.advanceTimersByTimeAsync(1000)

    store.full = false
    const second = drafts.of('a')
    second.hold()
    second.schedule({ title: 'Second name' })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(docs['a']?.title).toBe('Second name')
    expect(saves.at(-1)?.[1]).toEqual({ title: 'Second name' })
  })

  it('shows, when the page is opened again, what could not be saved', async () => {
    const { store } = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn(store)
    store.full = true

    const close = drafts.of('a').hold()
    drafts.of('a').schedule({ content: [{ text: 'typed' }] })
    close()
    await vi.advanceTimersByTimeAsync(1000)

    expect(drafts.of('a').over(page('a'))).toMatchObject({
      title: 'As stored',
      content: [{ text: 'typed' }],
    })
  })

  it('saves in the vault that is unlocked what the locked one could not take', async () => {
    const before = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn(before.store)
    const draft = drafts.of('a')
    const close = draft.hold()
    draft.over(page('a'))
    draft.schedule({ content: [{ text: 'typed' }] })

    // Another window turned the passphrase on: this vault can no longer write.
    before.store.superseded = true
    close()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(drafts.unsaved).toBe(true)

    const after = notebook(page('a'))
    drafts.saveIn(after.store)
    await vi.advanceTimersByTimeAsync(0)

    expect(after.docs['a']?.content).toEqual([{ text: 'typed' }])
    // What the draft started from goes with it, so a version written in the
    // other window meanwhile would be kept as a snapshot.
    expect(after.saves[0]?.[2]).toMatchObject({ base: [{ text: 'as stored' }] })
    expect(drafts.unsaved).toBe(false)
  })

  it('lets a page be shared or restored only with its last words on disk', async () => {
    const { store, docs } = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn(store)
    const draft = drafts.of('a')
    draft.hold()
    const seen: unknown[] = []
    const next = () => seen.push(docs['a']?.content)

    draft.schedule({ content: [] })
    store.full = true
    expect(await draft.onceSaved(next)).toBe(false)
    expect(seen).toEqual([])

    store.full = false
    expect(await draft.onceSaved(next)).toBe(true)
    expect(seen).toEqual([[]])
  })

  it('tells an export whether every page has its last words on disk', async () => {
    const { store, docs } = notebook(page('a'), page('b'))
    const drafts = new Drafts()
    drafts.saveIn(store)
    for (const id of ['a', 'b']) {
      const draft = drafts.of(id)
      draft.hold()
      draft.over(page(id))
      draft.schedule({ title: 'Just typed' })
    }

    store.full = true
    expect(await drafts.flush()).toBe(false)

    store.full = false
    expect(await drafts.flush()).toBe(true)
    expect(docs['b']?.title).toBe('Just typed')
    expect(await drafts.flush()).toBe(true)
  })

  it('forgets a page that was deleted, instead of trying forever', async () => {
    const { store, docs } = notebook(page('a'), page('b'))
    const drafts = new Drafts()
    drafts.saveIn(store)

    const close = drafts.of('a').hold()
    drafts.of('a').schedule({ title: 'Too late' })
    delete docs['a']
    close()
    await vi.advanceTimersByTimeAsync(0)
    expect(drafts.unsaved).toBe(false)

    store.superseded = true
    const closeOther = drafts.of('b').hold()
    drafts.of('b').schedule({ title: 'Erased in the other window' })
    closeOther()
    await vi.advanceTimersByTimeAsync(0)
    drafts.saveIn(notebook().store)
    expect(drafts.unsaved).toBe(false)
  })

  it('still has to show a name given elsewhere, once the text is saved', async () => {
    const { store, docs } = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn(store)
    const draft = drafts.of('a')
    draft.hold()
    draft.over(page('a'))
    docs['a'] = page('a', { title: 'Named elsewhere', updatedAt: 'later' })
    draft.schedule({ content: [{ text: 'typed' }] })
    await drafts.flush()
    expect(docs['a']).toMatchObject({ title: 'Named elsewhere', content: [{ text: 'typed' }] })
    expect(draft.isShowing(docs['a']!.updatedAt)).toBe(false)

    draft.over(docs['a']!)
    draft.schedule({ title: 'Named here' })
    await drafts.flush()
    expect(draft.isShowing(docs['a']!.updatedAt)).toBe(true)
  })

  it('shows what another device wrote in the text it has just saved', async () => {
    const { store, docs, saves } = notebook(page('a'))
    const drafts = new Drafts()
    drafts.saveIn({
      ...store,
      index: store.index,
      saveDoc: (id, patch, options) => {
        const both = options?.merge?.(options.base!, patch.content!, [{ text: 'theirs' }])
        return store.saveDoc(id, both ? { ...patch, content: both } : patch, options)
      },
    })
    drafts.join = (_base, mine, theirs) => [...(mine as []), ...(theirs as [])]
    const draft = drafts.of('a')
    draft.hold()
    draft.over(page('a'))
    draft.schedule({ content: [{ text: 'mine' }] })
    expect(drafts.unsavedIn((id) => id === 'a')).toBe(true)
    expect(drafts.unsavedIn((id) => id === 'b')).toBe(false)
    await drafts.flush()
    expect(drafts.unsavedIn(() => true)).toBe(false)
    expect(saves).toHaveLength(1)
    expect(docs['a']?.content).toEqual([{ text: 'mine' }, { text: 'theirs' }])
    // The editor still has to take the other text over
    expect(draft.isShowing(docs['a']!.updatedAt)).toBe(false)

    drafts.join = null
    draft.over(docs['a']!)
    draft.schedule({ content: [{ text: 'mine alone' }] })
    await drafts.flush()
    expect(draft.isShowing(docs['a']!.updatedAt)).toBe(true)
  })
})
