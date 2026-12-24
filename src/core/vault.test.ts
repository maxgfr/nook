import { afterEach, describe, expect, it, vi } from 'vitest'
import { Vault } from './vault'
import { isEnvelope } from './crypto/envelope'
import { openDatabase, read, readAll, STORES, write } from './storage/idb'

let counter = 0
const freshVault = () => Vault.open(`nook-vault-${++counter}`)

/**
 * Test texts named exactly once. Repeating them in the data and then in the
 * assertion lets the two diverge in silence — and makes it impossible to tell
 * a displayed string from an identifier.
 */
const SECRET_TITLE = 'door code'
const SECRET_BODY = 'the code is 4271'
const IMPORTED_TITLE = 'Imported notebook'
const SURVIVING_TITLE = 'Survives a reload'
const SURVIVING_CONTENT = [{ type: 'paragraph', text: 'body text' }]

describe('coffre', () => {
  it('starts empty', async () => {
    const vault = await freshVault()

    expect(vault.index.docs).toEqual({})
    expect(vault.children(null)).toEqual([])
  })

  it('creates a document and reads it back', async () => {
    const vault = await freshVault()

    const created = await vault.createDoc({ title: 'Product meeting' })
    const doc = await vault.readDoc(created.id)

    expect(doc.title).toBe('Product meeting')
    expect(doc.parentId).toBeNull()
    expect(vault.children(null).map((d) => d.id)).toEqual([created.id])
  })

  it('stores the content and returns it unchanged', async () => {
    const vault = await freshVault()
    const created = await vault.createDoc()
    const content = [
      { type: 'heading', content: [{ text: 'Agenda' }] },
      { type: 'checkListItem', props: { checked: true }, content: [{ text: 'Review the quote' }] },
    ]

    await vault.saveDoc(created.id, { title: 'Jeudi', content })

    expect((await vault.readDoc(created.id)).content).toEqual(content)
  })

  it('surfaces the title in the index without decrypting any content', async () => {
    const vault = await freshVault()
    const created = await vault.createDoc()

    await vault.saveDoc(created.id, { title: 'Title visible in the sidebar' })

    expect(vault.index.docs[created.id]?.title).toBe('Title visible in the sidebar')
  })

  it('stamps the last modification time', async () => {
    const vault = await freshVault()
    const created = await vault.createDoc()

    const saved = await vault.saveDoc(created.id, { title: 'x' })

    expect(new Date(saved.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(created.createdAt).getTime(),
    )
  })

  it('recovers everything after closing and reopening', async () => {
    const name = `nook-vault-persistance-${++counter}`
    const first = await Vault.open(name)
    const created = await first.createDoc({ title: SURVIVING_TITLE })
    await first.saveDoc(created.id, { content: SURVIVING_CONTENT })
    first.close()

    const second = await Vault.open(name)

    expect(second.index.docs[created.id]?.title).toBe(SURVIVING_TITLE)
    expect((await second.readDoc(created.id)).content).toEqual(SURVIVING_CONTENT)
  })

  it('writes nothing but sealed envelopes to disk', async () => {
    const name = `nook-vault-chiffre-${++counter}`
    const vault = await Vault.open(name)
    const created = await vault.createDoc({ title: SECRET_TITLE })
    await vault.saveDoc(created.id, { content: [{ text: SECRET_BODY }] })
    vault.close()

    // We read the database back without going through the vault: this is what
    // someone inspecting IndexedDB or copying the browser profile.
    const raw = await openDatabase(name)
    const storedDoc = await read(raw, 'docs', created.id)
    const storedIndex = await read(raw, 'index', 'index')

    expect(isEnvelope(storedDoc)).toBe(true)
    expect(isEnvelope(storedIndex)).toBe(true)
    expect(JSON.stringify(storedDoc)).not.toContain(SECRET_BODY)
    expect(JSON.stringify(storedIndex)).not.toContain(SECRET_TITLE)
  })

  it('notifies its subscribers on every change', async () => {
    const vault = await freshVault()
    let notifications = 0
    const unsubscribe = vault.subscribe(() => notifications++)

    await vault.createDoc()
    expect(notifications).toBe(1)

    unsubscribe()
    await vault.createDoc()
    expect(notifications).toBe(1)
  })

  describe('suppression', () => {
    it('takes the whole subtree with it', async () => {
      const vault = await freshVault()
      const racine = await vault.createDoc({ title: 'Projet' })
      const enfant = await vault.createDoc({ parentId: racine.id })
      const petit = await vault.createDoc({ parentId: enfant.id })

      const removed = await vault.deleteDoc(racine.id)

      expect(removed.toSorted()).toEqual([racine.id, enfant.id, petit.id].toSorted())
      expect(vault.index.docs).toEqual({})
      await expect(vault.readDoc(petit.id)).rejects.toThrow(/not found/)
    })

    it('leaves the other branches untouched', async () => {
      const vault = await freshVault()
      const a = await vault.createDoc({ title: 'A' })
      const b = await vault.createDoc({ title: 'B' })

      await vault.deleteDoc(a.id)

      expect(Object.keys(vault.index.docs)).toEqual([b.id])
    })
  })

  it('moves a document and remembers it', async () => {
    const name = `nook-vault-deplacement-${++counter}`
    const vault = await Vault.open(name)
    const parent = await vault.createDoc({ title: 'Parent' })
    const enfant = await vault.createDoc({ title: 'Enfant' })

    await vault.moveDoc(enfant.id, parent.id)
    vault.close()

    const reopened = await Vault.open(name)
    expect(reopened.children(parent.id).map((d) => d.id)).toEqual([enfant.id])
  })

  describe('export et import', () => {
    it('restores identically after a wipe', async () => {
      const source = await freshVault()
      const parent = await source.createDoc({ title: 'Carnet' })
      const enfant = await source.createDoc({ parentId: parent.id, title: 'Page' })
      await source.saveDoc(enfant.id, { content: [{ text: 'do not lose this' }] })

      const exported = await source.exportAll()

      // The real scenario: you export, you erase, you re-import.
      const cible = await freshVault()
      await cible.importAll(exported, 'replace')

      expect(cible.index.docs[parent.id]?.title).toBe('Carnet')
      expect(cible.children(parent.id).map((d) => d.id)).toEqual([enfant.id])
      expect((await cible.readDoc(enfant.id)).content).toEqual([{ text: 'do not lose this' }])
    })

    it('replace erases what was there', async () => {
      const vault = await freshVault()
      const ancien = await vault.createDoc({ title: 'Ancien' })
      const exported = await vault.exportAll()
      await vault.deleteDoc(ancien.id)
      const autre = await vault.createDoc({ title: 'Autre' })

      await vault.importAll(exported, 'replace')

      expect(Object.keys(vault.index.docs)).toEqual([ancien.id])
      await expect(vault.readDoc(autre.id)).rejects.toThrow()
    })

    it('merges by reassigning colliding identifiers', async () => {
      const source = await freshVault()
      const parent = await source.createDoc({ title: IMPORTED_TITLE })
      await source.createDoc({ parentId: parent.id, title: 'Imported page' })
      const exported = await source.exportAll()

      // We re-import into the original vault: every identifier already exists.
      const count = await source.importAll(exported, 'merge')

      expect(count).toBe(2)
      expect(Object.keys(source.index.docs)).toHaveLength(4)

      // The point that matters: the copy of the parent really picked up the copy of
      // the child, and not the original child.
      const parents = Object.values(source.index.docs).filter((d) => d.title === IMPORTED_TITLE)
      expect(parents).toHaveLength(2)
      for (const p of parents) {
        expect(source.children(p.id)).toHaveLength(1)
      }
    })

    it('refuses a file that is not a Nook export', async () => {
      const vault = await freshVault()

      await expect(vault.importAll({ format: 'autre-chose' } as never, 'replace')).rejects.toThrow(
        /not a Nook export/,
      )
    })
  })
})

describe('history', () => {
  const FIRST = [{ type: 'paragraph', text: 'the first draft' }]
  const SECOND = [{ type: 'paragraph', text: 'the second draft' }]

  it('keeps what a restore replaces, however recently the last snapshot was taken', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: FIRST })
    await vault.saveDoc(doc.id, { content: SECOND })

    const [oldest] = await vault.history(doc.id)
    await vault.restore(doc.id, oldest?.at ?? '')

    // Restoring is an ordinary edit, so the state it replaced has to be
    // recoverable too: changing your mind about changing your mind must work.
    // Coalescing must not swallow this one, or a restore is a silent deletion
    // of whatever was on the page.
    const history = await vault.history(doc.id)
    const kept = history.some((snap) => JSON.stringify(snap.content) === JSON.stringify(SECOND))
    expect(kept).toBe(true)
  })

  it('still coalesces ordinary edits made moments apart', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: FIRST })
    await vault.saveDoc(doc.id, { content: SECOND })

    // Otherwise autosave would file a snapshot every few seconds and the
    // twenty slots would all hold the same afternoon.
    expect(await vault.history(doc.id)).toHaveLength(1)
  })
})

describe('keeping a version by hand', () => {
  it('keeps the page as it stands and marks who asked', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT })

    expect(await vault.snapshot(doc.id)).toBe(true)

    const [newest] = await vault.history(doc.id)
    expect(newest?.content).toEqual(SURVIVING_CONTENT)
    expect(newest?.by).toBe('hand')
  })

  it('works however recently the automatic rule last fired', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    // The automatic snapshot lands here, moments ago and well inside any
    // interval. Pressing the button must not be silently ignored because of it.
    await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT })

    expect(await vault.snapshot(doc.id)).toBe(true)
    expect(await vault.history(doc.id)).toHaveLength(2)
  })

  it('says so rather than filing a duplicate', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT })
    await vault.snapshot(doc.id)

    // The interface turns this into "Nothing new to keep" instead of
    // pretending it did something.
    expect(await vault.snapshot(doc.id)).toBe(false)
    expect(await vault.history(doc.id)).toHaveLength(2)
  })

  it('is kept even when automatic snapshots are switched off', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT }, { snapshot: 'never' })

    expect(await vault.history(doc.id)).toEqual([])
    expect(await vault.snapshot(doc.id)).toBe(true)
    expect(await vault.history(doc.id)).toHaveLength(1)
  })
})

const twoSnapshots = async () => {
  const vault = await freshVault()
  const doc = await vault.createDoc({ title: SURVIVING_TITLE })
  await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT })
  await vault.snapshot(doc.id)
  return { vault, doc }
}

describe('dropping a kept version', () => {
  it('removes the one asked for and leaves the rest', async () => {
    const { vault, doc } = await twoSnapshots()
    const [newest, oldest] = await vault.history(doc.id)

    expect(await vault.deleteSnapshot(doc.id, newest?.at ?? '')).toBe(true)

    const left = await vault.history(doc.id)
    expect(left).toHaveLength(1)
    expect(left[0]?.at).toBe(oldest?.at)
  })

  it('says so when there was nothing to remove', async () => {
    const { vault, doc } = await twoSnapshots()

    // A second click on a list the interface has not caught up with — not an
    // error worth putting on screen.
    expect(await vault.deleteSnapshot(doc.id, '2020-01-01T00:00:00.000Z')).toBe(false)
    expect(await vault.history(doc.id)).toHaveLength(2)
  })

  it('leaves the page itself untouched', async () => {
    const { vault, doc } = await twoSnapshots()
    const [newest] = await vault.history(doc.id)

    await vault.deleteSnapshot(doc.id, newest?.at ?? '')

    // Dropping a past version must not touch the present one.
    expect((await vault.readDoc(doc.id)).content).toEqual(SURVIVING_CONTENT)
  })

  it('rewrites the index summary, so the interface learns the list changed', async () => {
    const { vault, doc } = await twoSnapshots()
    const before = vault.index.docs[doc.id]
    const [newest] = await vault.history(doc.id)

    await vault.deleteSnapshot(doc.id, newest?.at ?? '')

    // The identity, not the timestamp: two writes in the same millisecond
    // carry the same `updatedAt`, and the panel watches this object. Without
    // the rewrite the snapshot would vanish from disk and stay on screen until
    // the next reload — the defect this panel has already had once.
    expect(vault.index.docs[doc.id]).not.toBe(before)
  })
})

describe('preparing a page to be shared', () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3])

  it('takes the title, the content and the files the page points at', async () => {
    const vault = await freshVault()
    const blobId = await vault.putBlob({ name: 'chart.png', type: 'image/png', bytes })
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: [{ type: 'image', props: { url: `nook:${blobId}` } }] })

    const share = await vault.buildShare(doc.id)

    expect(share.title).toBe(SURVIVING_TITLE)
    expect(share.files.map((file) => file.id)).toEqual([blobId])
    expect(share.files[0]?.name).toBe('chart.png')
  })

  it('leaves behind the files the page does not point at', async () => {
    const vault = await freshVault()
    await vault.putBlob({ name: 'other-page.png', type: 'image/png', bytes })
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: SURVIVING_CONTENT })

    // Sharing one page must not hand over the pictures from every other page.
    expect((await vault.buildShare(doc.id)).files).toEqual([])
  })

  it('never carries the page’s history', async () => {
    const vault = await freshVault()
    const doc = await vault.createDoc({ title: SURVIVING_TITLE })
    await vault.saveDoc(doc.id, { content: [{ type: 'paragraph', text: SECRET_BODY }] })
    await vault.saveDoc(doc.id, { content: [{ type: 'paragraph', text: 'the published version' }] })

    const share = await vault.buildShare(doc.id)

    // The document really does hold the earlier draft…
    expect((await vault.readDoc(doc.id)).history?.length).toBeGreaterThan(0)
    // …and sharing the page must not hand over every sentence ever deleted from it.
    expect(JSON.stringify(share)).not.toContain(SECRET_BODY)
    expect(JSON.stringify(share)).not.toContain('history')
  })
})

describe('adopting a page someone shared', () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3])

  it('lands as a new top-level page, readable and searchable', async () => {
    const source = await freshVault()
    const doc = await source.createDoc({ title: SURVIVING_TITLE })
    await source.saveDoc(doc.id, { content: SURVIVING_CONTENT })

    const target = await freshVault()
    const adopted = await target.adoptShare(await source.buildShare(doc.id))

    expect(adopted.parentId).toBeNull()
    expect(adopted.id).not.toBe(doc.id)
    expect((await target.readDoc(adopted.id)).content).toEqual(SURVIVING_CONTENT)
    expect(target.index.facets[adopted.id]?.terms.length).toBeGreaterThan(0)
  })

  it('brings the pictures with it', async () => {
    const source = await freshVault()
    const blobId = await source.putBlob({ name: 'chart.png', type: 'image/png', bytes })
    const doc = await source.createDoc({ title: SURVIVING_TITLE })
    await source.saveDoc(doc.id, { content: [{ type: 'image', props: { url: `nook:${blobId}` } }] })

    const target = await freshVault()
    await target.adoptShare(await source.buildShare(doc.id))

    // The content refers to the file by its identifier, so an adopted page
    // whose pictures were dropped would render as a page full of holes.
    expect([...((await target.readBlob(blobId))?.bytes ?? [])]).toEqual([...bytes])
  })

  it('starts its own history rather than inheriting one', async () => {
    const source = await freshVault()
    const doc = await source.createDoc({ title: SURVIVING_TITLE })
    await source.saveDoc(doc.id, { content: SURVIVING_CONTENT })

    const target = await freshVault()
    const adopted = await target.adoptShare(await source.buildShare(doc.id))

    expect((await target.readDoc(adopted.id)).history ?? []).toEqual([])
  })
})

const image = (id: string) => ({ type: 'image', props: { url: `nook:${id}` } })

describe('files', () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])

  it('stores a file and hands it back unchanged', async () => {
    const vault = await freshVault()

    const id = await vault.putBlob({ name: 'diagram.png', type: 'image/png', bytes })
    const stored = await vault.readBlob(id)

    expect(stored?.name).toBe('diagram.png')
    expect(stored?.type).toBe('image/png')
    expect([...(stored?.bytes ?? [])]).toEqual([...bytes])
  })

  it('returns nothing for a file that is not there', async () => {
    const vault = await freshVault()

    expect(await vault.readBlob('missing')).toBeUndefined()
  })

  it('writes files to disk encrypted, like everything else', async () => {
    const name = `nook-vault-files-${++counter}`
    const vault = await Vault.open(name)
    const id = await vault.putBlob({ name: 'secret-plan.png', type: 'image/png', bytes })
    vault.close()

    const raw = await openDatabase(name)
    const onDisk = await read(raw, 'blobs', id)

    expect(isEnvelope(onDisk)).toBe(true)
    expect(JSON.stringify(onDisk)).not.toContain('secret-plan')
  })

  it('carries files through an export and back', async () => {
    const source = await freshVault()
    const id = await source.putBlob({ name: 'photo.png', type: 'image/png', bytes })

    const exported = await source.exportAll()
    const target = await freshVault()
    await target.importAll(exported, 'replace')

    // An export that silently dropped the images would look complete and
    // restore a notebook full of holes.
    expect([...((await target.readBlob(id))?.bytes ?? [])]).toEqual([...bytes])
  })

  it('deletes the files of a deleted page, and none that something else still shows', async () => {
    const vault = await freshVault()
    const put = (name: string) => vault.putBlob({ name, type: 'image/png', bytes })
    const [own, below, past, shared, kept, spare] = [
      await put('own.png'),
      await put('below.png'),
      await put('past.png'),
      await put('shared.png'),
      await put('kept.png'),
      await put('spare.png'),
    ]
    const gone = await vault.createDoc({ title: 'Gone' })
    const child = await vault.createDoc({ title: 'Inside', parentId: gone.id })
    await vault.saveDoc(gone.id, { content: [image(past)] })
    await vault.saveDoc(
      gone.id,
      { content: [image(own), image(shared), image(kept)] },
      { snapshot: 'always' },
    )
    await vault.saveDoc(child.id, { content: [{ type: 'quote', children: [image(below)] }] })
    const other = await vault.createDoc({ title: 'Stays' })
    await vault.saveDoc(other.id, { content: [image(kept)] })
    await vault.saveDoc(other.id, { content: [image(shared)] }, { snapshot: 'always' })

    await vault.deleteDoc(gone.id)

    const left = (await vault.exportAll()).blobs?.map(({ id }) => id) ?? []
    expect(new Set(left)).toEqual(new Set([shared, kept, spare]))
  })

  it('names the files no page shows any more, and deletes them only when told to', async () => {
    const vault = await freshVault()
    const put = (name: string) => vault.putBlob({ name, type: 'image/png', bytes })
    const [now, past, left, claimed] = [
      await put('now.png'),
      await put('past.png'),
      await put('left.png'),
      await put('claimed.png'),
    ]
    const page = await vault.createDoc({ title: 'Page' })
    await vault.saveDoc(page.id, { content: [image(past)] })
    await vault.saveDoc(page.id, { content: [image(now)] }, { snapshot: 'always' })

    expect(new Set((await vault.unusedFiles()).map(({ name }) => name))).toEqual(
      new Set(['left.png', 'claimed.png']),
    )
    expect((await vault.exportAll()).blobs).toHaveLength(4)

    // A page shows one of them again before the answer comes.
    await vault.saveDoc(page.id, { content: [image(now), image(claimed)] })
    expect(await vault.deleteUnusedFiles([now, past, left, claimed])).toBe(1)
    const kept = (await vault.exportAll()).blobs?.map(({ id }) => id)
    expect(new Set(kept)).toEqual(new Set([now, past, claimed]))
  })

  it('re-encrypts files when the protection changes', async () => {
    const name = `nook-vault-files-rotate-${++counter}`
    const vault = await Vault.open(name)
    const id = await vault.putBlob({ name: 'photo.png', type: 'image/png', bytes })

    await vault.enablePassphrase('a sentence I will remember')
    vault.close()

    // Leaving files behind would produce a vault whose notes open and whose
    // pictures do not.
    const reopened = await Vault.unlock('a sentence I will remember', name)
    expect([...((await reopened.readBlob(id))?.bytes ?? [])]).toEqual([...bytes])
  }, 30_000)
})

/** Counts the read-write transactions opened while `run` executes. */
async function readWriteTransactions(run: () => Promise<void>): Promise<number> {
  const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction')
  await run()
  const count = transaction.mock.calls.filter(([, mode]) => mode === 'readwrite').length
  transaction.mockRestore()
  return count
}

/**
 * Makes writing the vault record throw, as a crash or a full disk would. It
 * is the last write of a rotation, so everything re-encrypted under the new
 * key has already been queued when it fails.
 */
function failWritingTheVaultRecord(): void {
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (this.name === 'meta' && key === 'vault') {
      throw new DOMException('Simulated failure.', 'QuotaExceededError')
    }
    return put.call(this, value, key)
  })
}

describe('changing the protection', () => {
  const PASSPHRASE = 'a sentence I will remember'
  const BODY = [{ type: 'paragraph', text: 'must survive a failed rotation' }]
  const bytes = new Uint8Array([7, 7, 7])

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** A vault holding one note and one file, under a name we can reopen. */
  async function populated(): Promise<{ name: string; vault: Vault; id: string; blobId: string }> {
    const name = `nook-vault-rotate-${++counter}`
    const vault = await Vault.open(name)
    const { id } = await vault.createDoc({ title: SECRET_TITLE })
    await vault.saveDoc(id, { content: BODY })
    const blobId = await vault.putBlob({ name: 'photo.png', type: 'image/png', bytes })
    return { name, vault, id, blobId }
  }

  it('writes the re-encrypted vault and its new protection in one transaction', async () => {
    const { vault } = await populated()

    expect(await readWriteTransactions(() => vault.enablePassphrase(PASSPHRASE))).toBe(1)
    expect(await readWriteTransactions(() => vault.disablePassphrase())).toBe(1)
  }, 30_000)

  it('leaves the vault exactly as it was when turning the passphrase on fails', async () => {
    const { name, vault, id, blobId } = await populated()

    failWritingTheVaultRecord()
    await expect(vault.enablePassphrase(PASSPHRASE)).rejects.toThrow()
    vi.restoreAllMocks()

    // Still usable as it stands, with the key it already had.
    expect(vault.protection.kind).toBe('device')
    expect((await vault.readDoc(id)).content).toEqual(BODY)
    vault.close()

    // And on disk: none of the records re-encrypted under the new key were
    // kept, so the old device key still opens every one of them.
    expect((await Vault.inspect(name))?.kind).toBe('device')
    const reopened = await Vault.open(name)
    expect((await reopened.readDoc(id)).content).toEqual(BODY)
    expect([...((await reopened.readBlob(blobId))?.bytes ?? [])]).toEqual([...bytes])
  }, 30_000)

  it('leaves the vault exactly as it was when turning the passphrase off fails', async () => {
    const { name, vault, id, blobId } = await populated()
    await vault.enablePassphrase(PASSPHRASE)

    failWritingTheVaultRecord()
    await expect(vault.disablePassphrase()).rejects.toThrow()
    vi.restoreAllMocks()

    expect(vault.protection.kind).toBe('passphrase')
    vault.close()

    expect((await Vault.inspect(name))?.kind).toBe('passphrase')
    const reopened = await Vault.unlock(PASSPHRASE, name)
    expect((await reopened.readDoc(id)).content).toEqual(BODY)
    expect([...((await reopened.readBlob(blobId))?.bytes ?? [])]).toEqual([...bytes])
  }, 30_000)
})

describe('writes during a change of protection', () => {
  const PASSPHRASE = 'a sentence I will remember'
  const BEFORE = [{ type: 'paragraph', text: 'written before the change' }]
  const EDITED = [{ type: 'paragraph', text: 'typed while the key was changing' }]

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function populated(): Promise<{ name: string; vault: Vault; id: string }> {
    const name = `nook-vault-concurrent-${++counter}`
    const vault = await Vault.open(name)
    const { id } = await vault.createDoc({ title: SECRET_TITLE })
    await vault.saveDoc(id, { content: BEFORE })
    return { name, vault, id }
  }

  /** Reopens from disk and returns what the note holds under the passphrase. */
  async function reopenedContent(name: string, id: string): Promise<unknown> {
    expect((await Vault.inspect(name))?.kind).toBe('passphrase')
    // The old device key must not open anything any more.
    await expect(Vault.open(name)).rejects.toThrow()
    const reopened = await Vault.unlock(PASSPHRASE, name)
    try {
      return (await reopened.readDoc(id)).content
    } finally {
      reopened.close()
    }
  }

  it('makes a save started mid-rotation wait, then seal with the new key', async () => {
    const { name, vault, id } = await populated()

    // The rotation lists the stored files once it has re-sealed every
    // document: that is the moment to fire a save, squarely inside it.
    let save: Promise<unknown> | undefined
    const getAllKeys = IDBObjectStore.prototype.getAllKeys
    vi.spyOn(IDBObjectStore.prototype, 'getAllKeys').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['getAllKeys']>
    ) {
      save ??= vault.saveDoc(id, { content: EDITED })
      return getAllKeys.apply(this, args)
    })

    await vault.enablePassphrase(PASSPHRASE)
    vi.restoreAllMocks()
    expect(save).toBeDefined()
    await save
    vault.close()

    // Sealed with the old key, or with its zeroed bytes, the note would not
    // open here; overwritten by the rotation, it would hold the old text.
    expect(await reopenedContent(name, id)).toEqual(EDITED)
  }, 30_000)

  it('makes a rotation wait for a save already in flight', async () => {
    const { name, vault, id } = await populated()

    const save = vault.saveDoc(id, { content: EDITED })
    const rotation = vault.enablePassphrase(PASSPHRASE)
    await Promise.all([save, rotation])
    vault.close()

    // Re-encrypted after the save landed, so the rotation carried the edit
    // across rather than writing back what it had read before it.
    expect(await reopenedContent(name, id)).toEqual(EDITED)
  }, 30_000)

  it('answers reads in the order they were asked, with the key in force', async () => {
    const { name, vault, id } = await populated()

    // Queued in this order: the save, then the read, then — once its key
    // derivation is done — the rotation. The read therefore sees the save.
    const [, , seen] = await Promise.all([
      vault.enablePassphrase(PASSPHRASE),
      vault.saveDoc(id, { content: EDITED }),
      vault.readDoc(id),
    ])
    expect(seen.content).toEqual(EDITED)
    // And after the rotation, the same vault reads with the new key.
    expect(vault.protection.kind).toBe('passphrase')
    expect((await vault.readDoc(id)).content).toEqual(EDITED)
    vault.close()

    expect(await reopenedContent(name, id)).toEqual(EDITED)
  }, 30_000)
})

describe('importing what may be damaged or already here', () => {
  const date = '2026-08-04T10:00:00.000Z'
  const page = (id: string, more: object = {}) => ({
    id,
    parentId: null,
    title: id,
    icon: null,
    createdAt: date,
    updatedAt: date,
    order: 0,
    content: [],
    ...more,
  })
  const file = (docs: unknown[], blobs: unknown[] = []) =>
    ({ format: 'nook-export', version: 1, exportedAt: date, docs, blobs }) as never

  it('shows two pages that are each inside the other', async () => {
    const vault = await freshVault()
    await vault.importAll(
      file([page('a', { parentId: 'b' }), page('b', { parentId: 'a' })]),
      'merge',
    )

    const shown = vault.children(null).flatMap((top) => [top, ...vault.children(top.id)])
    expect(shown.map((doc) => doc.id).toSorted()).toEqual(['a', 'b'])
  })

  it('keeps a page whose details are missing, and still opens the notebook', async () => {
    const vault = await freshVault()
    await vault.importAll(file([{ id: 'bare' }]), 'merge')

    // The list sorts by order and date, and shows the title.
    expect(vault.children(null)[0]).toMatchObject({ title: '', order: 0, icon: null })
    expect(Number.isNaN(Date.parse(vault.index.docs['bare']?.updatedAt ?? ''))).toBe(false)
    expect((await vault.readDoc('bare')).content).toEqual([])
  })

  it('writes nothing at all when a page cannot be read', async () => {
    const vault = await freshVault()
    const mine = await vault.createDoc({ title: 'Mine' })

    await expect(vault.importAll(file([page('a'), null]), 'replace')).rejects.toThrow(/damaged/)
    await expect(vault.importAll(file(null as never), 'replace')).rejects.toThrow(/damaged/)
    expect(Object.keys(vault.index.docs)).toEqual([mine.id])
  })

  it('keeps past versions out of the index', async () => {
    const vault = await freshVault()
    const history = [{ at: date, content: [{ text: 'before' }] }]
    await vault.importAll(file([page('a', { history })]), 'merge')

    expect(vault.index.docs['a']).not.toHaveProperty('history')
    expect(await vault.history('a')).toEqual(history)
  })

  it('never replaces a picture that is already here', async () => {
    const vault = await freshVault()
    const mine = await vault.putBlob({
      name: 'mine.png',
      type: 'image/png',
      bytes: new Uint8Array([1, 2, 3]),
    })
    const theirs = { id: mine, name: 'theirs.png', type: 'image/png', bytes: [9, 9] }
    const content = [{ type: 'image', props: { url: `nook:${mine}` } }]

    await vault.importAll(file([page('a', { content })], [theirs]), 'merge')
    await vault.adoptShare({
      title: 'Shared',
      content,
      files: [{ id: mine, name: 'theirs.png', type: 'image/png', base64: 'CQk=' }],
    })

    expect((await vault.readBlob(mine))?.bytes).toEqual([1, 2, 3])
    for (const { id } of vault.children(null)) {
      const [block] = (await vault.readDoc(id)).content as { props: { url: string } }[]
      const shown = await vault.readBlob(block?.props.url.slice('nook:'.length) ?? '')
      expect(shown?.bytes).toEqual([9, 9])
    }
  })

  it('embeds the imported copy of a page, not its namesake', async () => {
    const vault = await freshVault()
    const inner = await vault.createDoc({ title: 'Inner' })
    const outer = await vault.createDoc({ title: 'Outer' })
    await vault.saveDoc(outer.id, { content: [{ type: 'pageEmbed', props: { docId: inner.id } }] })

    await vault.importAll(await vault.exportAll(), 'merge')

    const copies = Object.values(vault.index.docs).filter(
      (doc) => doc.id !== inner.id && doc.id !== outer.id,
    )
    const copy = (title: string) => copies.find((doc) => doc.title === title)?.id ?? ''
    expect((await vault.readDoc(copy('Outer'))).content).toEqual([
      { type: 'pageEmbed', props: { docId: copy('Inner') } },
    ])
  })
})

describe('importing text that reads like a reference', () => {
  it('leaves what someone wrote as it was', async () => {
    const vault = await freshVault()
    const inner = await vault.createDoc({ title: 'Inner' })
    const outer = await vault.createDoc({ title: 'Outer' })
    const written = [
      { type: 'paragraph', content: [{ type: 'text', text: inner.id }] },
      { type: 'image', props: { url: 'https://example.com/a.png', caption: `nook:${inner.id}` } },
      { type: 'table', cells: [inner.id] },
    ]
    await vault.saveDoc(outer.id, { content: written })

    await vault.importAll(await vault.exportAll(), 'merge')

    const copy = Object.values(vault.index.docs).find(
      (doc) => doc.title === 'Outer' && doc.id !== outer.id,
    )
    expect((await vault.readDoc(copy?.id ?? '')).content).toEqual(written)
  })
})

/** The same notebook, opened twice, and its name to open it again. */
async function twoWindows(): Promise<{ name: string; one: Vault; two: Vault }> {
  const name = `nook-vault-windows-${++counter}`
  return { name, one: await Vault.open(name), two: await Vault.open(name) }
}

describe('two windows on one notebook', () => {
  const PASSPHRASE = 'a sentence I will remember'
  const FIRST = [{ type: 'paragraph', text: 'written in the first window' }]
  const SECOND = [{ type: 'paragraph', text: 'written in the second window' }]

  it('keeps the pages created in both', async () => {
    const { name, one, two } = await twoWindows()

    const a = await one.createDoc({ title: 'From the first' })
    const b = await two.createDoc({ title: 'From the second' })
    one.close()
    two.close()

    const reopened = await Vault.open(name)
    expect(Object.keys(reopened.index.docs).toSorted()).toEqual([a.id, b.id].toSorted())
  })

  it('does not bring back a page deleted in the other one', async () => {
    const { name, one, two } = await twoWindows()
    const kept = await one.createDoc({ title: 'Kept' })
    const gone = await one.createDoc({ title: 'Deleted elsewhere' })

    await two.deleteDoc(gone.id)
    await one.saveDoc(kept.id, { title: 'Renamed' })

    const reopened = await Vault.open(name)
    expect(Object.values(reopened.index.docs).map((doc) => doc.title)).toEqual(['Renamed'])
  })

  it('shows in one what was written in the other, without being asked', async () => {
    const { one, two } = await twoWindows()

    const seen = new Promise<void>((resolve) => {
      const stop = two.subscribe(() => {
        stop()
        resolve()
      })
    })
    const { id } = await one.createDoc({ title: 'Appears next door' })
    await seen

    expect(two.index.docs[id]?.title).toBe('Appears next door')
  })

  it('keeps the text a save replaces when that text came from the other one', async () => {
    const { one, two } = await twoWindows()
    const { id } = await one.createDoc()
    // The first edit of a page always files a snapshot; from here on, the
    // hour-long interval would swallow anything that is not forced.
    await one.saveDoc(id, { content: [{ type: 'paragraph', text: 'start' }] })
    const base = (await two.readDoc(id)).content

    await one.saveDoc(id, { content: FIRST }, { base })
    await two.saveDoc(id, { content: SECOND }, { base })

    expect((await one.readDoc(id)).content).toEqual(SECOND)
    expect((await one.history(id)).map((snapshot) => snapshot.content)).toContainEqual(FIRST)
  })

  it('never writes with a key the other one has replaced', async () => {
    const { name, one, two } = await twoWindows()
    const { id } = await one.createDoc()
    await one.saveDoc(id, { content: FIRST })

    await one.enablePassphrase(PASSPHRASE)
    await expect(two.saveDoc(id, { content: SECOND })).rejects.toThrow(/passphrase/)
    expect(two.superseded).toBe(true)

    const reopened = await Vault.unlock(PASSPHRASE, name)
    expect((await reopened.readDoc(id)).content).toEqual(FIRST)
  }, 30_000)

  it('follows the other one back to a vault without a passphrase', async () => {
    const { name, one } = await twoWindows()
    const { id } = await one.createDoc()
    await one.enablePassphrase(PASSPHRASE)
    const two = await Vault.unlock(PASSPHRASE, name)

    await one.disablePassphrase()
    await two.saveDoc(id, { content: SECOND })

    const reopened = await Vault.open(name)
    expect((await reopened.readDoc(id)).content).toEqual(SECOND)
  }, 30_000)

  it('creates one vault when both start on an empty device', async () => {
    const name = `nook-vault-first-${++counter}`
    const [one, two] = await Promise.all([Vault.open(name), Vault.open(name)])

    const a = await one.createDoc()
    const b = await two.createDoc()

    expect((await one.readDoc(b.id)).id).toBe(b.id)
    expect((await two.readDoc(a.id)).id).toBe(a.id)
  })
})

/** Copies a notebook into a database as 0.3.8 leaves it, and stays connected. */
async function openedByTheOldRelease(name: string, source: string): Promise<IDBDatabase> {
  const old = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.addEventListener('upgradeneeded', () => {
      for (const store of STORES) request.result.createObjectStore(store)
    })
    request.addEventListener('error', () => reject(request.error ?? new Error('Not opened.')))
    request.addEventListener('success', () => resolve(request.result))
  })
  old.addEventListener('versionchange', () => old.close())
  const from = await openDatabase(source)
  for (const store of STORES) {
    for (const { key, value } of await readAll(from, store)) await write(old, store, key, value)
  }
  from.close()
  return old
}

describe('a window left open on version 0.3.8', () => {
  const PASSPHRASE = 'a sentence I will remember'

  it('cannot put back an index sealed with a retired key', async () => {
    const source = `nook-vault-038-source-${++counter}`
    const before = await Vault.open(source)
    const { id } = await before.createDoc({ title: SURVIVING_TITLE })
    await before.saveDoc(id, { content: SURVIVING_CONTENT })
    const name = `nook-vault-038-${counter}`
    const old = await openedByTheOldRelease(name, source)
    const sealed = await read(old, 'index', 'index')

    // The updated window reads what the old release stored, and protects it.
    const updated = await Vault.open(name)
    expect((await updated.readDoc(id)).content).toEqual(SURVIVING_CONTENT)
    await updated.enablePassphrase(PASSPHRASE)

    // What 0.3.8 does when a page is created in the window left open.
    await write(old, 'index', 'index', sealed).catch(() => undefined)

    const reopened = await Vault.unlock(PASSPHRASE, name)
    expect((await reopened.readDoc(id)).title).toBe(SURVIVING_TITLE)
  }, 30_000)
})

describe('closing a vault', () => {
  it('lets a save asked for in the same breath reach the disk', async () => {
    const name = `nook-vault-closing-${++counter}`
    const vault = await Vault.open(name)
    const { id } = await vault.createDoc()

    // What locking does: the vault is closed, and the editor that disappears
    // with it hands over its last sentence.
    vault.close()
    await vault.saveDoc(id, { content: SURVIVING_CONTENT })

    const reopened = await Vault.open(name)
    expect((await reopened.readDoc(id)).content).toEqual(SURVIVING_CONTENT)
  })
})
