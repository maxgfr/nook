/**
 * One writer at a time, across every window of this browser.
 *
 * A vault keeps its index in memory and writes it whole. Two windows open on
 * the same notebook therefore used to erase each other's pages: the second one
 * wrote back an index that had never heard of what the first had just added.
 * Holding this lock around "read what is on disk, change it, write it" is what
 * makes those two notebooks one.
 *
 * Web Locks are released by the browser when a window closes or crashes, so
 * nothing here can leave a notebook locked for good.
 */

/** How long to wait for another window before saying so instead of hanging. */
const LOCK_WAIT_MS = 30_000

export class BusyVaultError extends Error {
  override readonly name = 'BusyVaultError'
}

export async function withVaultLock<T>(databaseName: string, run: () => Promise<T>): Promise<T> {
  // Absent from a few embedded browsers. Refusing to work there would cost more
  // than the protection is worth: such a window behaves as it always did.
  const locks = (globalThis.navigator as Navigator | undefined)?.locks as LockManager | undefined
  if (!locks) return run()

  const waiting = new AbortController()
  const timer = setTimeout(() => waiting.abort(), LOCK_WAIT_MS)
  const outcome: { value?: T; ran: boolean } = { ran: false }

  try {
    await locks.request(`nook.vault.${databaseName}`, { signal: waiting.signal }, async () => {
      clearTimeout(timer)
      outcome.ran = true
      outcome.value = await run()
    })
  } catch (cause) {
    if (outcome.ran || !waiting.signal.aborted) throw cause
    throw new BusyVaultError(
      'Another Nook window has been busy with this notebook for too long. Close it, then try again.',
      { cause },
    )
  } finally {
    clearTimeout(timer)
  }
  return outcome.value as T
}
