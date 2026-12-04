import { describe, expect, it, vi } from 'vitest'
import { openDatabase, read, remove, write } from '../storage/idb'
import { createVault, openVault, readVaultMeta, VAULT_SCHEMA, VaultError } from './keys'
import { open, seal } from './envelope'

let counter = 0
const freshDatabase = () => openDatabase(`nook-keys-${++counter}`)

/** Frozen timestamp: the creation date must be the one we supplied. */
const CREATED_AT = '2026-08-04T10:00:00.000Z'

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)

describe('coffre', () => {
  it('does not exist before it has been created', async () => {
    const db = await freshDatabase()

    expect(await openVault(db)).toBeUndefined()
    expect(await readVaultMeta(db)).toBeUndefined()
  })

  it('is created with a usable key and a readable description', async () => {
    const db = await freshDatabase()

    const key = await createVault(db, new Date(CREATED_AT))

    expect(await readVaultMeta(db)).toEqual({
      schema: VAULT_SCHEMA,
      protection: { kind: 'device' },
      createdAt: CREATED_AT,
    })
    expect(text(await open(key, await seal(key, bytes('test'), 'docs/a'), 'docs/a'))).toBe('test')
  })

  it('produces a random 256-bit key, a new one for every vault', async () => {
    const first = await createVault(await freshDatabase())
    const second = await createVault(await freshDatabase())

    expect(first).toHaveLength(32)
    expect(first).not.toEqual(second)
  })

  it('writes its key and its record together, or not at all', async () => {
    const db = await freshDatabase()
    const put = IDBObjectStore.prototype.put
    const failing = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (key === 'vault') throw new DOMException('Simulated failure.', 'QuotaExceededError')
      return put.call(this, value, key)
    })

    try {
      await expect(createVault(db)).rejects.toThrow()
    } finally {
      failing.mockRestore()
    }

    // No orphan key left behind: the next launch starts from a clean slate.
    expect(await read(db, 'meta', 'deviceKey')).toBeUndefined()
    expect(await readVaultMeta(db)).toBeUndefined()
  })

  it('refuses to overwrite an existing vault', async () => {
    const db = await freshDatabase()
    await createVault(db)

    // A second call would reset the key and make every note
    // permanently unreadable. It must fail loudly.
    await expect(createVault(db)).rejects.toThrow(VaultError)
  })

  it('reopens the vault with the same key', async () => {
    const db = await freshDatabase()
    const created = await createVault(db)
    const sealed = await seal(created, bytes("yesterday's note"), 'docs/a')

    const reopened = await openVault(db)

    expect(reopened).toBeDefined()
    expect(text(await open(reopened!, sealed, 'docs/a'))).toBe("yesterday's note")
  })

  it('says plainly what happens when the key has vanished', async () => {
    const db = await freshDatabase()
    await createVault(db)

    await remove(db, 'meta', 'deviceKey')

    // Unrecoverable case: the message must point towards an export rather than
    // suggest a passing incident.
    await expect(openVault(db)).rejects.toThrow(/unrecoverable|export/)
  })

  it('says so when the stored key is damaged', async () => {
    const db = await freshDatabase()
    await createVault(db)

    await write(db, 'meta', 'deviceKey', new Uint8Array(16))

    await expect(openVault(db)).rejects.toThrow(/unrecoverable|export/)
  })

  it.each([1, 3])('refuses a vault record in schema %i', async (schema) => {
    const db = await freshDatabase()
    await createVault(db)

    const meta = await read<Record<string, unknown>>(db, 'meta', 'vault')
    await write(db, 'meta', 'vault', { ...meta, schema })

    // Schema 1 held a WebCrypto key; a later schema is one this build cannot
    // know. Neither is guessed at.
    await expect(openVault(db)).rejects.toThrow(new RegExp(`schema ${schema}`))
  })

  it("keeps two devices' vaults apart", async () => {
    const appareilA = await freshDatabase()
    const appareilB = await freshDatabase()
    const keyA = await createVault(appareilA)
    const keyB = await createVault(appareilB)

    const sealedByA = await seal(keyA, bytes('journal intime'), 'docs/a')

    await expect(open(keyB, sealedByA, 'docs/a')).rejects.toThrow()
  })
})
