import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** A browser with a service worker, whose host answers or does not. */
async function installed() {
  const registration = {
    waiting: null as object | null,
    addEventListener: () => undefined,
    update: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }
  vi.stubEnv('PROD', true)
  vi.stubGlobal('navigator', {
    serviceWorker: { controller: {}, register: () => Promise.resolve(registration) },
  })
  vi.stubGlobal('document', { addEventListener: () => undefined })

  const updates = await import('./updates')
  updates.watchForUpdates()
  await vi.advanceTimersByTimeAsync(0)
  return { registration, ...updates }
}

const offline = () => Promise.reject(new TypeError('Failed to update a ServiceWorker.'))

describe('asking for a newer version', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('claims to be up to date only once the host has said so', async () => {
    const { registration, checkForUpdate, updateState } = await installed()
    expect(updateState()).toBe('idle')

    registration.update.mockImplementation(offline)
    await checkForUpdate()
    expect(updateState()).toBe('unreachable')

    registration.update.mockImplementation(() => Promise.resolve())
    await checkForUpdate()
    expect(updateState()).toBe('idle')
  })

  it('still offers a version that is already here when the host is away', async () => {
    const { registration, checkForUpdate, updateState } = await installed()
    registration.update.mockImplementation(offline)
    registration.waiting = {}

    await checkForUpdate()

    expect(updateState()).toBe('ready')
  })
  it('still offers the version another window has moved to, when asked', async () => {
    const { registration, checkForUpdate, updateState } = await installed()
    registration.waiting = {}
    await checkForUpdate()

    // The other window reloaded onto it: nothing waits any more, and this one
    // still runs the old files.
    registration.waiting = null
    await checkForUpdate()

    expect(updateState()).toBe('ready')
  })
})
