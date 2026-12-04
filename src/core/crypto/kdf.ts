/**
 * Turning a passphrase into a key.
 *
 * A passphrase is short and guessable; a key must not be. Argon2id is what
 * stands between the two: it makes each guess cost measurable time *and*
 * memory, which is what defeats the GPU farms that make plain hashing useless
 * here. It comes from pqbox (`passwordDeriveKey`), like the rest of Nook's
 * cryptography.
 *
 * The costs are not stored with the data: they are constants of the format
 * version (vault schema 2, share version 2). Reading them from the record
 * would let whoever wrote it choose them — a crafted share could make the
 * reader's tab allocate gigabytes, or a tampered vault weaken its own
 * derivation. Raising them means a new format version.
 *
 * The WebAssembly implementation is bundled, never fetched. A key-derivation
 * routine downloaded at unlock time would be the single most attractive thing
 * on the page to tamper with, and the product forbids network access anyway.
 */

import { passwordDeriveKey, passwordGenerateSalt, PqboxError } from 'pqbox'
import type { Bytes } from './envelope'

export type KdfParams = {
  readonly algorithm: 'argon2id'
  /** Unique per vault and per share, so two identical passphrases derive different keys. */
  readonly salt: Bytes
}

/**
 * Argon2id costs of format version 2: pqbox's defaults, which follow RFC
 * 9106's recommendation when 2 GiB is too much — 64 MiB of memory, three
 * passes, one lane. A few tenths of a second on a laptop: slow enough to
 * matter at scale, fast enough that unlocking does not feel broken.
 */
export const ARGON2ID_COSTS = Object.freeze({ mCost: 65_536, tCost: 3, pCost: 1 })

/** Fresh parameters: a new random salt. */
export function defaultKdfParams(): KdfParams {
  return { algorithm: 'argon2id', salt: passwordGenerateSalt() }
}

export class PassphraseError extends Error {
  override readonly name = 'PassphraseError'
}

/**
 * Derives the 32-byte key that encrypts the master key, or a share.
 *
 * The passphrase is normalised (NFC) first, so the same words typed on two
 * keyboards that compose accents differently give the same key.
 */
export async function deriveWrappingKey(passphrase: string, params: KdfParams): Promise<Bytes> {
  if (params.algorithm !== 'argon2id') {
    throw new PassphraseError(
      `This vault uses an unknown key-derivation algorithm (${String(params.algorithm)}).`,
    )
  }

  // Argon2id runs synchronously and holds the main thread for a moment. One
  // turn of the event loop first lets the interface paint "Unlocking…".
  await new Promise((resolve) => setTimeout(resolve, 0))

  try {
    return passwordDeriveKey(passphrase.normalize('NFC'), params.salt, ARGON2ID_COSTS)
  } catch (cause) {
    if (!(cause instanceof PqboxError)) throw cause
    // The costs are constants, so only a stored salt can be wrong here.
    throw new PassphraseError('The stored key-derivation salt is invalid.', { cause })
  }
}

/**
 * Rejects passphrases short enough to be brute-forced despite Argon2id.
 *
 * A deliberately blunt rule — length only. Composition rules ("one digit, one
 * symbol") push people towards `Password1!`, which is worse than a long
 * sentence they will actually remember.
 */
export const MIN_PASSPHRASE_LENGTH = 10

export function checkPassphrase(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new PassphraseError(
      `The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters. A sentence you will remember beats a short cryptic string.`,
    )
  }
}
