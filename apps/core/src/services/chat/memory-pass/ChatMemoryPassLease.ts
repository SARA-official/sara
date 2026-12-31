import { sql, type Selectable, type IsolationLevel, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'

export const CHAT_MEMORY_PASS_LEASE_SECONDS = 30

export interface ChatMemoryPassLeaseIdentity {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}

// Keyed by the transaction handle that holds the job row lock.
const admittedLeases = new WeakMap<Kysely<Database>, Map<string, ChatMemoryPassLeaseIdentity>>()

/** Only the ledger may call this, after it locked the row and saw an unexpired lease. */
export function noteAdmittedChatMemoryPassLease(trx: Kysely<Database>, lease: ChatMemoryPassLeaseIdentity): void {
  const leases = admittedLeases.get(trx) ?? new Map<string, ChatMemoryPassLeaseIdentity>()
  leases.set(JSON.stringify([lease.tenantId, lease.preparedJobId, lease.workerId, lease.leaseGeneration]), {
    tenantId: lease.tenantId, preparedJobId: lease.preparedJobId,
    workerId: lease.workerId, leaseGeneration: lease.leaseGeneration,
  })
  admittedLeases.set(trx, leases)
}

/**
 * A writer's row lock blocks the keeper (it skips locked rows), so a long write would commit an
 * already expired lease. While this transaction still holds the lock no recovery or claim can
 * have taken the job over, so the admitted owner and generation get one ordinary lease period.
 * A rollback also rolls this back.
 */
export async function renewAdmittedChatMemoryPassLeases(trx: Kysely<Database>): Promise<void> {
  const leases = admittedLeases.get(trx)
  if (!leases) return
  admittedLeases.delete(trx)
  for (const lease of leases.values()) {
    await trx.updateTable('prepared_job')
      .set({ lease_until: sql<Date>`clock_timestamp() + ${CHAT_MEMORY_PASS_LEASE_SECONDS} * interval '1 second'` })
      .where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId)
      .where('job_version', '=', 'chat_memory_pass').where('status', '=', 'running')
      .where('lease_owner', '=', lease.workerId).where('lease_generation', '=', String(lease.leaseGeneration))
      .execute()
  }
}

type ThreadScope = Pick<Selectable<Database['chat_threads']>,
  'tenant_id' | 'id' | 'owner_user_id' | 'visibility' | 'is_archived' | 'context_type' | 'context_id'>

// Only a pass transaction with the final check below may defer its thread lock.
// Message, membership, reference and lease locks keep their original lifetimes.
const passThreads = new WeakMap<Kysely<Database>, Map<string, ThreadScope>>()

function checkScope(scope: ThreadScope, current: Omit<ThreadScope, 'tenant_id' | 'id'> | undefined) {
  if (!current || current.owner_user_id !== scope.owner_user_id || current.visibility !== scope.visibility ||
      current.is_archived !== scope.is_archived || current.context_type !== scope.context_type ||
      current.context_id !== scope.context_id) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
}

export function memoryPassThreadCheck(db: Kysely<Database>) {
  const scopes = passThreads.get(db)
  if (scopes) return (thread: ThreadScope) => {
    const previous = scopes.get(thread.id)
    if (previous) checkScope(previous, thread)
    else scopes.set(thread.id, thread)
  }
}

/** A transaction that may lock a pass job; admitted claims are renewed just before commit. */
export function chatMemoryPassTransaction<T>(db: Kysely<Database>,
  work: (trx: Transaction<Database>) => Promise<T>, isolation?: IsolationLevel): Promise<T> {
  const transaction = db.transaction()
  return (isolation ? transaction.setIsolationLevel(isolation) : transaction).execute(async trx => {
    const threads = new Map<string, ThreadScope>()
    passThreads.set(trx, threads)
    try {
      const result = await work(trx)
      await renewAdmittedChatMemoryPassLeases(trx)
      // A new message advances the transcript revision, not the authority of the
      // previous message. Lock only for commit and roll back any changed scope.
      for (const scope of threads.values()) {
        const current = await trx.selectFrom('chat_threads')
          .select(['owner_user_id', 'visibility', 'is_archived', 'context_type', 'context_id'])
          .where('tenant_id', '=', scope.tenant_id).where('id', '=', scope.id)
          .forShare().executeTakeFirst()
        checkScope(scope, current)
      }
      return result
    } finally {
      passThreads.delete(trx)
    }
  })
}
