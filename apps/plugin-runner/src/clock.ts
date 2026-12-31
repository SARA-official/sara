import type { ClockPort } from './ports'

export class SystemClock implements ClockPort {
  now(): Date {
    return new Date()
  }

  async sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (milliseconds <= 0) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, milliseconds)
      const abort = (): void => {
        clearTimeout(timer)
        reject(signal?.reason ?? new Error('Sleep aborted'))
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
    })
  }
}
