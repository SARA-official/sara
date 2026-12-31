import { AsyncLocalStorage } from 'node:async_hooks'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { recordStepTenantReadDecision } from '../ai-employees/canonical/runtime/stepTimings'

interface TurnDecisions {
  active: boolean
  byDatabase: WeakMap<object, Map<string, Promise<unknown>>>
}

const turnDecisions = new AsyncLocalStorage<TurnDecisions>()

/** One human turn, not the HTTP request, a process cache, or a background continuation. */
export async function withTurnTenantReadDecisions<T>(work: () => Promise<T>): Promise<T> {
  const scope: TurnDecisions = { active: true, byDatabase: new WeakMap() }
  try { return await turnDecisions.run(scope, work) }
  finally {
    scope.active = false
    scope.byDatabase = new WeakMap()
  }
}

/** A background/research strategy cannot inherit the human caller's read decision. */
export function withoutTurnTenantReadDecisions<T>(work: () => T): T {
  return turnDecisions.exit(work)
}

/** Read-only membership decision. Writes must call resolveTenantContextFresh instead. */
export function memoizeTurnTenantReadDecision<T>(
  database: object, tenantId: string | null | undefined, userId: string,
  load: () => Promise<T>
): Promise<T> {
  const scope = turnDecisions.getStore()
  const actor = getDatabaseTenantContext()
  const tenant = tenantId?.trim()
  // A caller cannot borrow another actor's or another database's decision.
  if (!scope?.active || !tenant || actor?.tenantId !== tenant || actor?.userId !== userId) return load()
  let decisions = scope.byDatabase.get(database)
  if (!decisions) { decisions = new Map(); scope.byDatabase.set(database, decisions) }
  const key = JSON.stringify([tenant, userId])
  const existing = decisions.get(key)
  if (existing) {
    recordStepTenantReadDecision('hits')
    return existing as Promise<T>
  }
  recordStepTenantReadDecision('misses')
  const pending = Promise.resolve().then(load)
  decisions.set(key, pending)
  // Errors remain cached and are rethrown to every reader for the rest of this turn.
  void pending.catch(() => undefined)
  return pending
}
