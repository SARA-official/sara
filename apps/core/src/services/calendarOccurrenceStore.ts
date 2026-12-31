import { existsSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { CalDavError, type OccurrenceStore } from './calendarRecurrence'

// Transfer pages only on demand. Every scan follows the last returned key until exhausted.
export const PAGE_SIZE = 128

export type CalendarProjection = ReturnType<typeof connect>

export async function withOccurrences<T>(use: (store: CalendarProjection) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const source = path.join(__dirname, 'calendarRecurrence.ts')
  const dist = path.basename(__dirname) === 'workers' ? path.dirname(__dirname) : __dirname
  const worker = new Worker(existsSync(source) ? source : path.join(dist, 'calendar-recurrence.js'), {
    workerData: 'calendar-recurrence', env: {}, execArgv: [],
  })
  try { return await use(connect(worker, signal)) }
  finally { await worker.terminate() }
}

function connect(worker: Worker, signal?: AbortSignal) {
  let failed = false
  let pending: { resolve(value: any): void; reject(error: Error): void } | undefined
  const fail = () => {
    failed = true
    pending?.reject(new CalDavError('CALDAV_PROJECTION_FAILED'))
    pending = undefined
  }
  worker.once('error', fail)
  worker.once('exit', fail)
  worker.on('message', ({ value, code }) => {
    const reply = pending
    pending = undefined
    if (code) reply?.reject(new CalDavError(code))
    else reply?.resolve(value)
  })
  type Commands = OccurrenceStore & { reset(): void }
  const stop = () => { void worker.terminate() }
  async function call<K extends keyof Commands>(method: K, ...args: Parameters<Commands[K]>) {
    // Interrupt CPU work immediately. During publication the caller checks cancellation
    // inside its transaction, and committed registrations must finish even after disconnect.
    if (method === 'project') {
      signal?.throwIfAborted()
      signal?.addEventListener('abort', stop, { once: true })
    }
    try {
      return await new Promise<ReturnType<Commands[K]>>((resolve, reject) => {
        if (failed || pending) throw new CalDavError('CALDAV_PROJECTION_FAILED')
        pending = { resolve, reject }
        worker.postMessage({ method, args })
      })
    } finally {
      if (method === 'project') signal?.removeEventListener('abort', stop)
    }
  }
  return {
    call,
    signal,
    async *pages() {
      let after = 0
      for (;;) {
        const page = await call('page', after, PAGE_SIZE)
        if (!page.length) return
        after = page[page.length - 1]!.cursor
        yield page.map(row => row.event)
      }
    },
    async *records<T>(kind: string): AsyncGenerator<T> {
      let after = 0
      for (;;) {
        const page = await call('read', kind, after, PAGE_SIZE)
        if (!page.length) return
        after = page[page.length - 1]!.cursor
        for (const row of page) yield row.value
      }
    },
  }
}
