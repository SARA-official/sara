import { AsyncLocalStorage } from 'node:async_hooks'
import type { readSearchOriginals } from '../../../db/operations/knowledgeOriginals'

type Originals = NonNullable<Awaited<ReturnType<typeof readSearchOriginals>>>
type Grant = { at: number; rows: Originals }
type Participant = {
  ids?: readonly string[]
  run: ReturnType<typeof AsyncLocalStorage.snapshot>
  resolve: (grant: Grant) => void
  reject: (error: unknown) => void
}

// One instance per wave, bound actor, run and knowledge area. There is no
// permission cache. Only overlapping ranks join, never an unfinished embedding,
// a paused demand, the vector hydration or a judgment.
export class SearchRound {
  private ranking = new Set<Participant>()
  private ready = new Set<Participant>()
  private running = false
  private cohort?: Set<Participant>

  constructor(private readonly check: (ids: string[]) => Promise<Originals | null>) {}

  async rank<T extends { ids: readonly string[] }>(start: () => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted()
    let participant!: Participant
    const grant = new Promise<Grant>((resolve, reject) => { participant = { run: AsyncLocalStorage.snapshot(), resolve, reject } })
    const remove = () => {
      this.ranking.delete(participant)
      this.cohort?.delete(participant)
      if (this.ready.delete(participant)) participant.reject(signal?.reason)
      this.flush()
    }
    this.ranking.add(participant)
    signal?.addEventListener('abort', remove, { once: true })
    try {
      const result = await start()
      signal?.throwIfAborted()
      this.ranking.delete(participant)
      this.cohort?.delete(participant)
      if (!result.ids.length) return { result, rows: new Map() as Originals, at: performance.now() }
      participant.ids = result.ids
      this.ready.add(participant)
      // Close the group on the first completed rank. Later arrivals cannot
      // prolong it. Transactions have been released before anyone waits.
      if (!this.running && !this.cohort) this.cohort = new Set(this.ranking)
      this.flush()
      const issued = await grant
      signal?.throwIfAborted()
      return { result, ...issued }
    } finally {
      signal?.removeEventListener('abort', remove)
      remove()
    }
  }

  private flush() {
    if (this.running || this.cohort?.size) return
    this.cohort = undefined
    if (!this.ready.size) return
    const group = [...this.ready]
    this.ready.clear()
    this.running = true
    const ids = [...new Set(group.flatMap(item => item.ids!))]
    const at = performance.now()
    void group[0]!.run(() => this.check(ids)).then(all => {
      if (!all) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
      for (const item of group) {
        const rows: Originals = new Map()
        for (const id of item.ids!) {
          const row = all.get(id)
          if (row) rows.set(id, row)
        }
        item.resolve({ rows, at })
      }
    }).catch(error => {
      for (const item of group) item.reject(error)
    }).finally(() => {
      this.running = false
      this.flush()
    })
  }
}
