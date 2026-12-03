/**
 * Sealed envelope — Nook's unit of storage.
 *
 * Everything written to disk goes through here, and here goes through
 * [pqbox](https://github.com/maxgfr/pqbox): XChaCha20-Poly1305 with a fresh
 * random 192-bit nonce on every write. Nook implements no cryptography of its
 * own, and nothing else in the project encrypts user data.
 *
 * The choice worth explaining is `context`. On top of the content, the AEAD
 * authenticates an associated datum that is not encrypted. We put the format
 * version and the record's location in it. The consequence: an attacker with
 * disk access cannot *relocate* an envelope — copying the contents of `docs/A`
 * into `docs/B` produces an authentication failure instead of a silent
 * substitution. Without it, encryption would protect confidentiality but not
 * the integrity of the structure.
 */

import { decrypt, encrypt, generateKey, PqboxError } from 'pqbox'

/**
 * Version of the envelope format. Version 1 was WebCrypto AES-GCM and is no
 * longer read: any version but this one is refused rather than guessed at.
 */
export const ENVELOPE_VERSION = 2

export type Bytes = Uint8Array

export type Envelope = {
  readonly v: number
  /** pqbox ciphertext: its own `PQB` header, the nonce, the ciphertext and the tag. */
  readonly ct: Bytes
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class DecryptionError extends Error {
  override readonly name = 'DecryptionError'
}

export function isEnvelope(value: unknown): value is Envelope {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Envelope>
  return typeof candidate.v === 'number' && candidate.ct instanceof Uint8Array
}

/**
 * Secret random bytes, from pqbox's generator (the operating system's, through
 * the browser). Used where a secret is not a key, such as a suggested
 * passphrase.
 */
export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length)
  for (let at = 0; at < length; at += 32) {
    const chunk = generateKey()
    out.set(chunk.subarray(0, Math.min(32, length - at)), at)
    chunk.fill(0)
  }
  return out
}

/**
 * Binds the envelope to its location. The version is part of the
 * authenticated data: a future format change cannot be passed off as a
 * record of the old one.
 */
function associatedData(context: string): Bytes {
  return encoder.encode(`nook/v${ENVELOPE_VERSION}/${context}`)
}

/**
 * @param key A 32-byte pqbox key.
 * @param context Location of the record, for example `docs/<id>`.
 *   The same value will have to be supplied when decrypting.
 */
export async function seal(key: Bytes, plaintext: Bytes, context: string): Promise<Envelope> {
  return { v: ENVELOPE_VERSION, ct: encrypt(key, plaintext, { aad: associatedData(context) }) }
}

export async function open(key: Bytes, envelope: Envelope, context: string): Promise<Bytes> {
  if (!isEnvelope(envelope)) {
    throw new DecryptionError('Unreadable record: this is not a Nook envelope.')
  }
  if (envelope.v !== ENVELOPE_VERSION) {
    throw new DecryptionError(
      `Envelope in version ${envelope.v}, incompatible with this version of Nook (${ENVELOPE_VERSION}).`,
    )
  }
  try {
    return decrypt(key, envelope.ct, { aad: associatedData(context) })
  } catch (cause) {
    if (!(cause instanceof PqboxError)) throw cause
    // The AEAD does not distinguish "wrong key" from "altered data" from
    // "relocated envelope": in all three cases, verifying the tag fails. The
    // message therefore stays deliberately broad.
    throw new DecryptionError('Cannot decrypt: wrong key, altered data, or a relocated record.', {
      cause,
    })
  }
}

export async function sealJson(key: Bytes, value: unknown, context: string): Promise<Envelope> {
  return seal(key, encoder.encode(JSON.stringify(value)), context)
}

export async function openJson<T>(key: Bytes, envelope: Envelope, context: string): Promise<T> {
  const bytes = await open(key, envelope, context)
  try {
    return JSON.parse(decoder.decode(bytes)) as T
  } catch (cause) {
    // The tag was verified: the content really is ours. Invalid JSON here
    // signals a serialisation bug, not an attack.
    throw new DecryptionError('Decrypted, but unreadable: invalid JSON.', { cause })
  }
}
