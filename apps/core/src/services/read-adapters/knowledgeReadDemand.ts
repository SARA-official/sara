// A turn-local continuation retains computed work, not permission to start new requests.
// source-bound readers still use readAdapterDeadline and their own signed checkpoints.
const windows = new WeakMap<AbortSignal, KnowledgeReadDemand>()

export function knowledgeReadDemand(signal?: AbortSignal) {
  return signal && windows.get(signal)
}

export class KnowledgeReadDemand {
  private deadline = 0
  private generation = -1
  private paused?: { ready: Promise<void>; wake: () => void }
  private readonly queued = new Set<AbortController>()
  private readonly changed = new Set<() => void>()

  // Only selection is shared. Each reader owns its deadline, cancellation, signed
  // position and disclosure check. Sending is allowed while any reader is active.
  static share<T>(select: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    const producer = new KnowledgeReadDemand(controller)
    const readers = new Map<() => void, KnowledgeReadDemand | undefined>()
    function refresh() {
      if (!readers.size) return controller.abort()
      let until = 0
      for (const reader of readers.values()) {
        if (!reader) until = Infinity
        else if (!reader.expired) until = Math.max(until, reader.deadline)
      }
      if (!until) producer.pause()
      else if (producer.expired) producer.open(until)
      else producer.deadline = until
    }
    const work = Promise.resolve().then(() => select(controller.signal))
    function join(signal?: AbortSignal) {
      signal?.throwIfAborted()
      const reader = knowledgeReadDemand(signal)
      return new Promise<T>((resolve, reject) => {
        const update = () => refresh()
        function detach() {
          reader?.changed.delete(update)
          signal?.removeEventListener('abort', cancel)
          readers.delete(update)
        }
        function cancel() {
          detach()
          refresh()
          reject(signal?.reason)
        }
        readers.set(update, reader)
        reader?.changed.add(update)
        signal?.addEventListener('abort', cancel, { once: true })
        refresh()
        work.then(value => { detach(); resolve(value) }, error => { detach(); reject(error) })
      })
    }
    return { work, join, signal: controller.signal }
  }

  constructor(readonly controller: AbortController) {
    windows.set(controller.signal, this)
    controller.signal.addEventListener('abort', () => this.paused?.wake(), { once: true })
  }

  get currentGeneration() { return this.generation }

  get expired() {
    return !!this.paused || performance.now() >= this.deadline
  }

  open(deadline: number) {
    this.deadline = deadline
    this.generation++
    this.paused?.wake()
    this.paused = undefined
    for (const notify of this.changed) notify()
  }

  pause() {
    if (this.paused) return
    let wake!: () => void
    const ready = new Promise<void>(resolve => { wake = resolve })
    this.paused = { ready, wake }
    // A request already on the wire can finish and retain its result.
    for (const queued of this.queued) queued.abort()
    this.queued.clear()
    for (const notify of this.changed) notify()
  }

  async requested() {
    for (;;) {
      this.controller.signal.throwIfAborted()
      if (performance.now() >= this.deadline) this.pause()
      if (!this.paused) return this.generation
      await this.paused.ready
    }
  }

  /** `current` is the caller's own last check, for example the age of its rights. A refused request was not
   * sent; `send` runs again and prepares it from the state that is current then. */
  async dispatch<T>(recheck: (generation: number) => Promise<void>,
    send: (signal: AbortSignal, started: () => void, beforeTransport: () => void) => Promise<T>,
    current: () => boolean = () => true): Promise<T> {
    for (;;) {
      const generation = await this.requested()
      if (generation) {
        try { await recheck(generation) }
        catch (error) {
          if (generation !== this.generation) continue
          throw error
        }
      }
      this.controller.signal.throwIfAborted()
      if (this.paused || generation !== this.generation || performance.now() >= this.deadline) continue
      const queued = new AbortController()
      this.queued.add(queued)
      const started = () => { this.queued.delete(queued) }
      // A retry is a new physical request. A prior attempt's authorization
      // expires with its window even if the gateway is still handling the response.
      const signal = AbortSignal.any([this.controller.signal, queued.signal])
      const beforeTransport = () => {
        signal.throwIfAborted()
        const open = generation === this.generation && !this.expired
        if (open && current()) return
        if (!open && generation === this.generation) this.pause()
        // A previous attempt may already have left the queue. Cancel this
        // unsent retry explicitly so the gateway cannot discard its batch.
        queued.abort()
        signal.throwIfAborted()
      }
      try {
        return await send(signal, started, beforeTransport)
      } catch (error) {
        // Only a cancelled admission can be retried. Keep completed batches.
        if (!queued.signal.aborted) throw error
      } finally {
        started()
      }
    }
  }
}
