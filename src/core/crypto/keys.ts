/**
 * Lifecycle of the master key.
 *
 * All user data is encrypted with a single 256-bit master key, a random pqbox
 * key (`generateKey`) used with XChaCha20-Poly1305. This module decides how
 * that key is kept at rest, and nothing else.
 *
 * Two modes, and the difference between them is the whole security story:
 *
 * - **device** — the key is stored in this browser's IndexedDB, next to the
 *   notes it encrypts. Whoever can read this browser's storage — a copy of the
 *   profile or the disk, another program running as you, or someone using
 *   *your* browser session — can read the key too. The notes are ciphertext on
 *   disk, but in this mode that is not what protects them.
 *
 * - **passphrase** — the key exists on disk only encrypted under a key derived
 *   from a secret nobody but you has (Argon2id). Nothing is readable without
 *   it, including by you if you forget it. There is no recovery, because there
 *   is no server to recover from.
 *
 * Switching between modes **rotates the key and re-encrypts everything**.
 * Changing how a vault is protected should retire the old key, so a copy taken
 * before the change cannot be opened with what you know after it.
 */

import { generateKey } from 'pqbox'
import { open, seal, type Bytes, type Envelope } from './envelope'
import { checkPassphrase, deriveWrappingKey, PassphraseError, type KdfParams } from './kdf'
import { read, write, writeBatch, type StoreName } from '../storage/idb'

const META_STORE: StoreName = 'meta'

/** Record describing the vault's protection. Readable without the secret. */
const META_KEY = 'vault'

/** The raw master key itself, in "device" mode. */
const DEVICE_KEY = 'deviceKey'

/** Where the wrapped master key is bound, in "passphrase" mode. */
const MASTER_CONTEXT = 'meta/masterKey'

export type Protection =
  | { readonly kind: 'device' }
  | { readonly kind: 'passphrase'; readonly kdf: KdfParams; readonly wrapped: Envelope }

/** A 32-byte pqbox key. */
export type MasterKey = Bytes

/**
 * Version of the vault record. Schema 1 kept a WebCrypto key and is no longer
 * read: any other schema is refused rather than guessed at.
 */
export const VAULT_SCHEMA = 2

export type VaultMeta = {
  readonly schema: typeof VAULT_SCHEMA
  readonly protection: Protection
  readonly createdAt: string
}

export class VaultError extends Error {
  override readonly name = 'VaultError'
}

export function generateMasterKey(): MasterKey {
  return generateKey()
}

function isMasterKey(value: unknown): value is MasterKey {
  return value instanceof Uint8Array && value.length === 32
}

export function readVaultMeta(db: IDBDatabase): Promise<VaultMeta | undefined> {
  return read<VaultMeta>(db, META_STORE, META_KEY)
}

function checkSchema(meta: VaultMeta): void {
  if (meta.schema !== VAULT_SCHEMA) {
    throw new VaultError(
      `This vault was written by a different version of Nook (schema ${String(meta.schema)}), and this one cannot read it.`,
    )
  }
}

/**
 * Creates the vault on the very first launch, in device mode.
 *
 * Fails if a vault already exists: overwriting the master key would make every
 * existing note permanently unreadable, and that is precisely the kind of
 * accident an unintended call could cause.
 */
export async function createVault(db: IDBDatabase, now: Date = new Date()): Promise<MasterKey> {
  if (await readVaultMeta(db)) {
    throw new VaultError('A vault already exists on this device.')
  }

  const key = generateMasterKey()
  const meta: VaultMeta = {
    schema: VAULT_SCHEMA,
    protection: { kind: 'device' },
    createdAt: now.toISOString(),
  }

  // The key first: if writing `meta` fails, we end up with an orphan key and no
  // vault — a detectable, repairable state. The reverse order would produce a
  // vault that is declared but has no key, so future data that cannot be
  // decrypted.
  await write(db, META_STORE, DEVICE_KEY, key)
  await write(db, META_STORE, META_KEY, meta)
  return key
}

/**
 * Opens a device-mode vault. Returns `undefined` when no vault exists yet.
 *
 * Refuses a passphrase-protected vault rather than pretending: the caller must
 * ask for the secret and go through `unlockVault`.
 */
export async function openVault(db: IDBDatabase): Promise<MasterKey | undefined> {
  const meta = await readVaultMeta(db)
  if (!meta) return undefined
  checkSchema(meta)

  if (meta.protection.kind === 'passphrase') {
    throw new VaultError('This vault is protected by a passphrase.')
  }

  const key = await read<unknown>(db, META_STORE, DEVICE_KEY)
  if (!isMasterKey(key)) {
    throw new VaultError(
      'The vault is declared but its key is missing. The notes on this device are unrecoverable; restore an export.',
    )
  }
  return key
}

/** Opens a passphrase-protected vault. */
export async function unlockVault(db: IDBDatabase, passphrase: string): Promise<MasterKey> {
  const meta = await readVaultMeta(db)
  if (!meta) throw new VaultError('There is no vault on this device.')
  checkSchema(meta)
  if (meta.protection.kind !== 'passphrase') {
    throw new VaultError('This vault is not protected by a passphrase.')
  }

  const wrappingKey = await deriveWrappingKey(passphrase, meta.protection.kdf)
  let key: Bytes
  try {
    key = await open(wrappingKey, meta.protection.wrapped, MASTER_CONTEXT)
  } catch {
    // A wrong passphrase and a corrupted record are indistinguishable to the
    // AEAD. Since the overwhelmingly likely cause is a typo, the message says
    // the useful thing rather than the exhaustive one.
    throw new PassphraseError('Wrong passphrase.')
  } finally {
    wrappingKey.fill(0)
  }

  if (!isMasterKey(key)) throw new VaultError('The vault record is damaged.')
  return key
}

/**
 * Replaces the vault's protection, atomically.
 *
 * The caller has already re-encrypted the data with the new key; this writes
 * the new protection record and removes whatever the old mode left behind.
 * Doing both in one transaction is what stops a vault from ending up declaring
 * a passphrase while still holding — and trusting — the old device key.
 */
export async function replaceProtection(
  db: IDBDatabase,
  meta: VaultMeta,
  options: { readonly deviceKey?: MasterKey } = {},
): Promise<void> {
  await writeBatch(db, [
    options.deviceKey
      ? { op: 'put', store: META_STORE, key: DEVICE_KEY, value: options.deviceKey }
      : { op: 'delete', store: META_STORE, key: DEVICE_KEY },
    { op: 'put', store: META_STORE, key: META_KEY, value: meta },
  ])
}

/** Builds the protection record for a passphrase, wrapping the given key. */
export async function passphraseProtection(
  passphrase: string,
  masterKey: MasterKey,
  kdf: KdfParams,
): Promise<Protection> {
  checkPassphrase(passphrase)
  const wrappingKey = await deriveWrappingKey(passphrase, kdf)
  try {
    return {
      kind: 'passphrase',
      kdf,
      wrapped: await seal(wrappingKey, masterKey, MASTER_CONTEXT),
    }
  } finally {
    wrappingKey.fill(0)
  }
}
