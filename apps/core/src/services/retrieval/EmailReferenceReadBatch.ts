import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseConnectionScope } from '../../config/database-connection-scope'
import { concurrentReadFact } from '../read-adapters/directReadWave'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'

type ReferenceKind = 'detail' | 'thread'
type Batch = { kind: ReferenceKind; refs: readonly string[]; open: boolean;
  loads: WeakMap<object, Map<string, Promise<Map<string, unknown>>>>;
  mailboxFacts: WeakMap<object, Map<string, Promise<unknown>>> }
const batches = new AsyncLocalStorage<Batch>()

/** A finite source-result table for one existing reference-list read, never execution authority. */
export async function withEmailReferenceReadBatch<T>(kind: ReferenceKind, refs: readonly string[], read: () => Promise<T>): Promise<T> {
  // An enclosing mailbox-facts scope (one tool step) keeps serving the same facts inside the batch.
  const batch: Batch = { kind, refs: [...new Set(refs)], open: true, loads: new WeakMap(), mailboxFacts: batches.getStore()?.mailboxFacts ?? new WeakMap() }
  // Do not join the Composer's write transaction. This existing one-client scope queues the
  // batch's physical DB work; provider waits and unrelated requests retain their own scopes.
  const scope = new DatabaseConnectionScope()
  try { return await scope.run(() => batches.run(batch, read)) }
  finally { batch.open = false; await scope.close() }
}

/**
 * One mail tool step reads each distinct mailbox scope once: only the existing `mailboxFacts`
 * table is opened, with no connection scope and no reference list. Row-level mailbox, tenant and
 * NoAI predicates in every statement are untouched. Inside an open scope or batch the existing
 * one is kept.
 */
export async function withEmailMailboxFactsScope<T>(read: () => Promise<T>): Promise<T> {
  if (batches.getStore()) return read()
  const batch: Batch = { kind: 'detail', refs: [], open: true, loads: new WeakMap(), mailboxFacts: new WeakMap() }
  try { return await batches.run(batch, read) }
  finally { batch.open = false }
}

/** Singular and grouped readers use the same loader; only its selected-reference set differs.
 * The owner is the canonical DB, because the adapter registry creates a gateway per leaf.
 */
export async function readEmailReferenceSources<T>(owner: object, kind: ReferenceKind | null,
  scope: string, ref: string, load: (refs: readonly string[]) => Promise<Map<string, T>>): Promise<T> {
  const batch = batches.getStore()
  if (!kind || !batch || batch.kind !== kind || !batch.refs.includes(ref)) {
    const result = await load([ref])
    return result.get(ref)!
  }
  if (!batch.open) throw new Error('The canonical email reference read has ended.')
  let sources = batch.loads.get(owner)
  if (!sources) { sources = new Map(); batch.loads.set(owner, sources) }
  const key = JSON.stringify([kind, scope, databaseActor()])
  let loaded = sources.get(key)
  if (!loaded) {
    loaded = load(batch.refs) as Promise<Map<string, unknown>>
    sources.set(key, loaded)
  }
  return (await loaded).get(ref) as T
}

/** Scope inputs never substitute for the fresh per-row mailbox/tenant/AI SQL predicates. */
export async function readEmailReferenceMailboxFacts<T>(owner: object, scope: string, read: () => Promise<T>): Promise<T> {
  const batch = batches.getStore()
  if (!batch) return read()
  if (!batch.open) throw new Error('The canonical email reference read has ended.')
  let facts = batch.mailboxFacts.get(owner)
  if (!facts) { facts = new Map(); batch.mailboxFacts.set(owner, facts) }
  const key = JSON.stringify([scope, databaseActor()])
  let loaded = facts.get(key)
  if (!loaded) {
    loaded = concurrentReadFact(owner, ['mailboxes', key], read)
    facts.set(key, loaded)
  }
  return loaded as Promise<T>
}

/** A nested actor change must not consume another actor's already selected source/facts. */
function databaseActor() {
  const actor = getDatabaseTenantContext()
  return [actor?.tenantId ?? null, actor?.userId ?? null, actor?.tenantRole ?? null, Boolean(actor?.isPlatformAdmin)]
}
