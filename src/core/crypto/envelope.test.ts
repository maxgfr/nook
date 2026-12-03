import { generateKey } from 'pqbox'
import { describe, expect, it } from 'vitest'
import {
  DecryptionError,
  ENVELOPE_VERSION,
  isEnvelope,
  open,
  openJson,
  randomBytes,
  seal,
  sealJson,
} from './envelope'

// Async like the WebCrypto keys these tests were written for: `await` on a
// plain value is harmless, and the tests read the same either way.
async function key() {
  return generateKey()
}

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)

describe('sealed envelope', () => {
  it('returns exactly what it was given', async () => {
    const k = await key()
    const secret = bytes('Thursday, without fail.')

    const sealed = await seal(k, secret, 'docs/abc')

    expect(text(await open(k, sealed, 'docs/abc'))).toBe('Thursday, without fail.')
  })

  it('does not let the plain text show through the envelope', async () => {
    const k = await key()

    const sealed = await seal(k, bytes('door code: 4271'), 'docs/abc')

    expect(text(sealed.ct)).not.toContain('4271')
    expect(sealed.v).toBe(ENVELOPE_VERSION)
    // A pqbox AEAD object: "PQB", its format version, the AEAD type, then
    // XChaCha20-Poly1305 as the cipher.
    expect([...sealed.ct.subarray(0, 6)]).toEqual([0x50, 0x51, 0x42, 0x02, 0x31, 0x01])
  })

  it('draws a fresh nonce on every write', async () => {
    const k = await key()
    const same = bytes('contenu identique')

    const first = await seal(k, same, 'docs/abc')
    const second = await seal(k, same, 'docs/abc')

    // Two encryptions of the same text must be indistinguishable from one
    // another to whoever reads the disk: without a fresh nonce they would be identical
    // and would reveal that no change had taken place.
    expect(first.ct).not.toEqual(second.ct)
  })

  it('refuses a different key', async () => {
    const sealed = await seal(await key(), bytes('secret'), 'docs/abc')

    await expect(open(await key(), sealed, 'docs/abc')).rejects.toThrow(DecryptionError)
  })

  it('refuses an envelope moved elsewhere', async () => {
    const k = await key()
    const sealed = await seal(k, bytes("A's notes"), 'docs/A')

    // Copying A's content into B's location must fail: that is
    // the entire point of binding the envelope to its position.
    await expect(open(k, sealed, 'docs/B')).rejects.toThrow(DecryptionError)
  })

  it('refuses a tampered envelope', async () => {
    const k = await key()
    const sealed = await seal(k, bytes('solde : 1000'), 'docs/abc')

    // The last byte: inside the authentication tag, past every header field.
    const corrupted = new Uint8Array(sealed.ct)
    const last = corrupted.length - 1
    corrupted.set([(corrupted[last] ?? 0) ^ 0x01], last)

    await expect(open(k, { ...sealed, ct: corrupted }, 'docs/abc')).rejects.toThrow(DecryptionError)
  })

  it('refuses an envelope from another version of the format', async () => {
    const k = await key()
    const sealed = await seal(k, bytes('secret'), 'docs/abc')

    await expect(open(k, { ...sealed, v: 99 }, 'docs/abc')).rejects.toThrow(/version 99/)
    // Version 1 was WebCrypto AES-GCM: refused, not guessed at.
    await expect(open(k, { ...sealed, v: 1 }, 'docs/abc')).rejects.toThrow(/version 1\b/)
  })

  it('refuses a key that is not a 32-byte key', async () => {
    const sealed = await seal(await key(), bytes('secret'), 'docs/abc')

    await expect(open(new Uint8Array(16), sealed, 'docs/abc')).rejects.toThrow(DecryptionError)
  })

  it('refuses a record that is not an envelope', async () => {
    const k = await key()

    await expect(
      open(k, { nope: true } as unknown as Parameters<typeof open>[1], 'docs/abc'),
    ).rejects.toThrow(/not a Nook envelope/)
  })

  it('recognises the shape of an envelope', async () => {
    const sealed = await seal(await key(), bytes('x'), 'docs/abc')

    expect(isEnvelope(sealed)).toBe(true)
    expect(isEnvelope({ v: 2, ct: [4] })).toBe(false)
    expect(isEnvelope(null)).toBe(false)
    expect(isEnvelope('enveloppe')).toBe(false)
  })

  it('round-trips JSON', async () => {
    const k = await key()
    const doc = { title: 'Meeting', tags: ['project', 'urgent'], done: false, notes: null }

    const sealed = await sealJson(k, doc, 'docs/abc')

    expect(await openJson(k, sealed, 'docs/abc')).toEqual(doc)
  })

  it('reports content that decrypted but is unreadable', async () => {
    const k = await key()
    // The tag will be valid: the content really is ours, but it is not
    // JSON. That is a serialisation bug, and the message should say so.
    const sealed = await seal(k, bytes('{ this is not JSON'), 'docs/abc')

    await expect(openJson(k, sealed, 'docs/abc')).rejects.toThrow(/invalid JSON/)
  })
})

describe('randomBytes', () => {
  it('returns the requested length, and never the same thing twice', () => {
    expect(randomBytes(12)).toHaveLength(12)
    expect(randomBytes(32)).not.toEqual(randomBytes(32))
  })
})
