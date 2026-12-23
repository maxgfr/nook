import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SaveQueue, type SaveState } from './saveQueue'

type Patch = { title: string; content: string }

/** A disk whose writes are answered by hand, in whatever order a test needs. */
function disk() {
  const calls: { patch: Partial<Patch>; ok: () => void; fail: (cause?: unknown) => void }[] = []
  const save = (patch: Patch) =>
    new Promise<void>((resolve, reject) => {
      calls.push({
        patch,
        ok: resolve,
        fail: (cause = new Error('No room left.')) => reject(cause as Error),
      })
    })
  return { calls, save }
}

describe('what is waiting to be saved', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('writes once, after a pause, with everything changed since', async () => {
    const { calls, save } = disk()
    const queue = new SaveQueue<Patch>(save)

    queue.schedule({ title: 'A' })
    queue.schedule({ content: 'text' })
    queue.schedule({ title: 'AB' })
    await vi.advanceTimersByTimeAsync(600)

    expect(calls.map((call) => call.patch)).toEqual([{ title: 'AB', content: 'text' }])
  })

  it('never lets an older text that failed replace a newer one that worked', async () => {
    const { calls, save } = disk()
    const queue = new SaveQueue<Patch>(save)

    queue.schedule({ title: 'T', content: 'old' })
    void queue.flush()
    queue.schedule({ content: 'new' })
    void queue.flush()
    calls[1]?.ok()
    calls[0]?.fail()
    await vi.advanceTimersByTimeAsync(5000)

    // The title nothing replaced is tried again; the old text is not.
    expect(calls[2]?.patch).toEqual({ title: 'T' })
  })

  it('tries again on its own after a failure', async () => {
    const { calls, save } = disk()
    const states: SaveState[] = []
    const queue = new SaveQueue<Patch>(save, { onState: (state) => states.push(state) })

    queue.schedule({ content: 'text' })
    await vi.advanceTimersByTimeAsync(600)
    calls[0]?.fail()
    await vi.advanceTimersByTimeAsync(5000)
    calls[1]?.ok()
    await vi.advanceTimersByTimeAsync(0)

    expect(calls.map((call) => call.patch)).toEqual([{ content: 'text' }, { content: 'text' }])
    expect(states).toEqual(['pending', 'saving', 'error', 'saving', 'saved'])
  })

  it('says so for as long as something would be lost', async () => {
    const { calls, save } = disk()
    const queue = new SaveQueue<Patch>(save)
    expect(queue.unsaved).toBe(false)

    queue.schedule({ content: 'text' })
    expect(queue.unsaved).toBe(true)
    const flushed = queue.flush()
    expect(queue.unsaved).toBe(true)
    calls[0]?.ok()

    expect(await flushed).toBe(true)
    expect(queue.unsaved).toBe(false)
  })

  it('answers a flush that failed with a no, so nobody builds on it', async () => {
    const { calls, save } = disk()
    const queue = new SaveQueue<Patch>(save)

    queue.schedule({ content: 'text' })
    const flushed = queue.flush()
    calls[0]?.fail()

    expect(await flushed).toBe(false)
  })

  it('hands over the last words when the page closes behind a write', async () => {
    const { calls, save } = disk()
    const queue = new SaveQueue<Patch>(save)

    queue.schedule({ content: 'first' })
    void queue.flush()
    queue.schedule({ content: 'last' })
    queue.release()

    // Without waiting for the first answer: the vault closes right after.
    expect(calls.map((call) => call.patch.content)).toEqual(['first', 'last'])
  })
})
