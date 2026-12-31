// Supabase auth-js 2.93.2's processLock leaves its acquisition timer running after
// acquisition. Keep the existing in-tab serialization, but cancel that timer as
// soon as the predecessor settles. A real timeout must still leave the holder
// locked and must never run the timed-out caller's auth operation afterwards.
const pending = new Map<string, Promise<unknown>>()

export async function authLock<R>(
  name: string,
  acquireTimeout: number,
  fn: () => Promise<R>
): Promise<R> {
  const previous = pending.get(name) ?? Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const acquired = previous.catch(() => undefined).finally(() => clearTimeout(timer))
  const timeout = acquireTimeout >= 0
    ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Acquiring auth lock "${name}" timed out`)
          Object.assign(error, { isAcquireTimeout: true })
          reject(error)
        }, acquireTimeout)
      })
    : null
  const operation = (timeout ? Promise.race([acquired, timeout]) : acquired).then(fn)
  // Wait for both even if acquisition times out: timing out a waiter cannot
  // release the still-running predecessor to the next caller.
  const tail = Promise.allSettled([previous, operation])
  pending.set(name, tail)
  void tail.then(() => {
    if (pending.get(name) === tail) pending.delete(name)
  })
  return operation
}
