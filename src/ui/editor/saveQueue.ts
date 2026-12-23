/**
 * What is waiting to be saved, and what became of it.
 *
 * There is no "Save" button in Nook, so this carries the promise of losing
 * nothing. It knows no React and no vault, which is what lets the awkward
 * cases — a write that fails while a newer one succeeds, a disk that is full
 * for a minute — be tested without either.
 *
 * Writes are handed over as soon as they are flushed rather than one after the
 * other: the vault already puts them in order, and waiting here would leave
 * the last one unsent when the page closes.
 */

export type SaveState = 'saved' | 'pending' | 'saving' | 'error'

export type SaveQueueOptions = {
  /** How long a pause in typing has to be. */
  readonly delay?: number
  /** How long to wait before trying a failed write again. */
  readonly retry?: number
  readonly onState?: (state: SaveState, cause?: unknown) => void
}

/** Attempts left to a failing write once the page it belongs to is closed. */
const ATTEMPTS_AFTER_RELEASE = 12

export class SaveQueue<Patch extends object> {
  #save: (patch: Patch) => Promise<unknown>
  readonly #delay: number
  readonly #retry: number
  readonly #onState: (state: SaveState, cause?: unknown) => void

  #queued: Partial<Patch> = {}
  /** For each field, the last flush that carried it. */
  readonly #sent = new Map<PropertyKey, number>()
  #flushes = 0
  #inFlight = 0
  #settled: Promise<unknown> = Promise.resolve()
  #timer: ReturnType<typeof setTimeout> | null = null
  #attemptsLeft = Number.POSITIVE_INFINITY

  constructor(save: (patch: Patch) => Promise<unknown>, options: SaveQueueOptions = {}) {
    this.#save = save
    this.#delay = options.delay ?? 600
    this.#retry = options.retry ?? 5000
    this.#onState = options.onState ?? (() => undefined)
  }

  /** Changes where the next writes go. */
  writeWith(save: (patch: Patch) => Promise<unknown>): void {
    this.#save = save
  }

  /** True while closing the page would lose something. */
  get unsaved(): boolean {
    return this.#inFlight > 0 || this.#hasQueued()
  }

  schedule(patch: Partial<Patch>): void {
    this.#queued = { ...this.#queued, ...patch }
    this.#onState('pending')
    this.#in(this.#delay)
  }

  /**
   * Sends what is waiting, now. Resolves once every write has an answer, and
   * says whether everything reached the disk.
   */
  async flush(): Promise<boolean> {
    this.#clearTimer()
    if (this.#hasQueued()) {
      const attempt = this.#send(this.#queued)
      this.#settled = Promise.all([this.#settled, attempt])
    }
    await this.#settled
    return !this.unsaved
  }

  /** The page is going away: send what is left, and do not insist forever. */
  release(): void {
    this.#attemptsLeft = ATTEMPTS_AFTER_RELEASE
    void this.flush()
  }

  async #send(patch: Partial<Patch>): Promise<void> {
    this.#queued = {}
    const turn = ++this.#flushes
    for (const field of Object.keys(patch)) this.#sent.set(field, turn)

    this.#inFlight++
    this.#onState('saving')
    let failure: { cause: unknown } | null = null
    try {
      await this.#save(patch as Patch)
    } catch (cause) {
      failure = { cause }
      // Only what nothing newer has replaced goes back: an older text that
      // failed must not come after, and overwrite, a newer one that worked.
      const stillWanted = Object.entries(patch).filter(([field]) => this.#sent.get(field) === turn)
      this.#queued = { ...(Object.fromEntries(stillWanted) as Partial<Patch>), ...this.#queued }
    }
    this.#inFlight--

    if (failure && this.#hasQueued()) {
      this.#onState('error', failure.cause)
      if (this.#timer === null && this.#attemptsLeft-- > 0) this.#in(this.#retry)
    } else if (this.#inFlight > 0) {
      this.#onState('saving')
    } else {
      this.#onState(this.#hasQueued() ? 'pending' : 'saved')
    }
  }

  #hasQueued(): boolean {
    return Object.keys(this.#queued).length > 0
  }

  #in(milliseconds: number): void {
    this.#clearTimer()
    this.#timer = setTimeout(() => {
      this.#timer = null
      void this.flush()
    }, milliseconds)
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
  }
}
