import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockWhenIdle } from './idle'

const MINUTE = 60_000

/** The lid is closed: the clock on the wall moves on, and no timer does. */
const sleep = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE)

describe('locking a notebook nobody is using', () => {
  let visibility: string
  let window: EventTarget
  let document: EventTarget
  const lock = vi.fn<() => void>()

  beforeEach(() => {
    vi.useFakeTimers()
    lock.mockClear()
    visibility = 'visible'
    window = new EventTarget()
    document = new EventTarget()
    Object.defineProperty(document, 'visibilityState', { get: () => visibility })
    vi.stubGlobal('document', document)
    vi.stubGlobal('addEventListener', window.addEventListener.bind(window))
    vi.stubGlobal('removeEventListener', window.removeEventListener.bind(window))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('locks after the delay, counted from the last key or press', () => {
    const stop = lockWhenIdle(15 * MINUTE, lock)
    vi.advanceTimersByTime(14 * MINUTE)
    window.dispatchEvent(new Event('keydown'))
    vi.advanceTimersByTime(14 * MINUTE)
    expect(lock).not.toHaveBeenCalled()

    vi.advanceTimersByTime(MINUTE)
    expect(lock).toHaveBeenCalledTimes(1)
    stop()
  })

  it('locks as soon as the computer wakes up, not some minutes later', () => {
    const stop = lockWhenIdle(15 * MINUTE, lock)
    vi.advanceTimersByTime(5 * MINUTE)
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    sleep(8 * 60)
    expect(lock).not.toHaveBeenCalled()

    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(lock).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not take the first key after a night for someone still working', () => {
    const stop = lockWhenIdle(15 * MINUTE, lock)
    sleep(8 * 60)
    window.dispatchEvent(new Event('pointerdown'))
    expect(lock).toHaveBeenCalledTimes(1)
    stop()
  })

  it('leaves alone someone who only looked elsewhere, and stops when told to', () => {
    const stop = lockWhenIdle(15 * MINUTE, lock)
    sleep(10)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(lock).not.toHaveBeenCalled()

    stop()
    sleep(60)
    window.dispatchEvent(new Event('keydown'))
    vi.advanceTimersByTime(60 * MINUTE)
    expect(lock).not.toHaveBeenCalled()
  })
})
