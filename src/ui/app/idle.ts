/**
 * Calls `lock` after a spell of inactivity. Returns what to call to stop.
 *
 * The timer restarts on real input, not on any event — a page scrolling under a
 * cat is not someone still working.
 *
 * The clock on the wall decides, and the timer only wakes us up to look at it:
 * timers stand still while a computer sleeps or a phone puts the page aside. On
 * its own, one left at five minutes in the evening would show the notes for ten
 * more in the morning, to whoever opened the lid.
 */
export function lockWhenIdle(delay: number, lock: () => void): () => void {
  let used = Date.now()
  let timer = setTimeout(lock, delay)

  /** Locks if the time is up; otherwise waits for what is left of it. */
  const look = (): boolean => {
    clearTimeout(timer)
    const left = used + delay - Date.now()
    if (left <= 0) {
      lock()
      return false
    }
    timer = setTimeout(lock, Math.min(left, delay))
    return true
  }
  const onInput = () => {
    if (!look()) return
    used = Date.now()
    clearTimeout(timer)
    timer = setTimeout(lock, delay)
  }
  const onReturn = () => void look()

  const inputs = ['keydown', 'pointerdown'] as const
  const returns = ['focus', 'pageshow'] as const
  for (const event of inputs) globalThis.addEventListener(event, onInput)
  for (const event of returns) globalThis.addEventListener(event, onReturn)
  document.addEventListener('visibilitychange', onReturn)

  return () => {
    clearTimeout(timer)
    for (const event of inputs) globalThis.removeEventListener(event, onInput)
    for (const event of returns) globalThis.removeEventListener(event, onReturn)
    document.removeEventListener('visibilitychange', onReturn)
  }
}
