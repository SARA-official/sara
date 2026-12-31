import { AsyncLocalStorage } from 'node:async_hooks'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'

// The broker opens a new wave for each group of parallel reads, including
// after a possible write. Only calls waiting for the very same query join it.
export const directReadWave = new AsyncLocalStorage<WeakMap<object, Map<string, Promise<unknown>>>>()

export function concurrentReadFact<T>(db: object, key: readonly unknown[], read: () => Promise<T>): Promise<T> {
  const wave = directReadWave.getStore()
  if (!wave) return read()
  let pending = wave.get(db)
  if (!pending) { pending = new Map(); wave.set(db, pending) }
  const actor = getDatabaseTenantContext()
  const scope = JSON.stringify([key, actor?.tenantId, actor?.userId, actor?.tenantRole,
    actor?.isPlatformAdmin, actor?.login, actor?.aiReader, actor?.canonicalAgentOperation])
  const running = pending.get(scope)
  if (running) return running as Promise<T>
  const work = read().finally(() => pending.delete(scope))
  pending.set(scope, work)
  return work
}
