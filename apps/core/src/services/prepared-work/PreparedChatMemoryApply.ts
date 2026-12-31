import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'

export const CHAT_MEMORY_APPLY_VERSION = 'chat_memory_apply.v1' as const

export interface ChatMemoryApplyLease {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}

/** Lock order: admission (if claiming), tenant gate, prepared row. Never hold over provider I/O. */
export async function lockChatMemoryApplyTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  if (!db.isTransaction) throw new Error('MEMORY_APPLY_TRANSACTION_REQUIRED')
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`chat_memory_apply.v1:${tenantId}`}, 0))`.execute(db)
}

export async function chatMemoryApplyTenantBusy(
  db: Kysely<Database>, tenantId: string, preparedJobId: string
): Promise<boolean> {
  const peer = await db.selectFrom('prepared_job').select('id')
    .where('tenant_id', '=', tenantId).where('id', '!=', preparedJobId)
    .where('lane', '=', 'prepared.atomic_unit').where('job_version', '=', CHAT_MEMORY_APPLY_VERSION)
    .where('status', '=', 'running').where('lease_until', '>', sql<Date>`clock_timestamp()`)
    .executeTakeFirst()
  return Boolean(peer)
}

/** Retains original turn arrival; an applier/retry's creation time grants no source authority. */
export function chatMemoryApplySourceAfterCutoff(cutoff: Date, alias = 'prepared_job') {
  const job = (column: string) => sql.ref(`${alias}.${column}`)
  return sql<boolean>`(${job('lane')} = 'prepared.atomic_unit'
    AND ${job('job_version')} = ${CHAT_MEMORY_APPLY_VERSION}
    AND ${job('source_job_table')} = 'chat_turn'
    AND EXISTS (SELECT 1 FROM public.chat_turn AS apply_turn
      WHERE apply_turn.tenant_id = ${job('tenant_id')}
        AND apply_turn.id::text = ${job('source_job_id')}
        AND apply_turn.status = 'completed'
        AND apply_turn.terminal_reason = 'assistant_reply_persisted'
        AND apply_turn.final_message_id IS NOT NULL
        AND apply_turn.created_at > ${cutoff}))`
}

/**
 * Called inside each canonical apply/receipt/settlement transaction, before any row locks.
 * This proves only the live lease. Wissen must also prove its own run, journal and fresh source authority.
 */
export async function lockChatMemoryApplyLease(db: Kysely<Database>, input: ChatMemoryApplyLease): Promise<boolean> {
  await lockChatMemoryApplyTenant(db, input.tenantId)
  const row = await db.selectFrom('prepared_job').select('id')
    .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId)
    .where('lane', '=', 'prepared.atomic_unit').where('job_version', '=', CHAT_MEMORY_APPLY_VERSION)
    .forUpdate().executeTakeFirst()
  if (!row) return false
  // Separate statement: sample the clock after the row lock, including any lock wait.
  const live = await db.selectFrom('prepared_job').select('id')
    .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId)
    .where('status', '=', 'running').where('lease_owner', '=', input.workerId)
    .where('lease_generation', '=', String(input.leaseGeneration))
    .where('lease_until', '>', sql<Date>`clock_timestamp()`).executeTakeFirst()
  return Boolean(live) && !(await chatMemoryApplyTenantBusy(db, input.tenantId, input.preparedJobId))
}

export interface ChatMemoryApplyBinding {
  schema_version: typeof CHAT_MEMORY_APPLY_VERSION
  generation_prepared_job_id: string
  generation_run_id: string
  first_answer_checkpoint_id: string
  journal_digest: string
  proposal_count: number
  /** Original server-loaded ChatMemoryPassSource, not a new chat identity. */
  source: {
    tenantId: string; turnId: string; sessionId: string; sourceRunId: string
    threadId: string; requestedByUserId: string; userMessageId: string; replyMessageId: string
  }
}

/** Metadata only; raw journal/ref bindings stay in the private immutable checkpoint. */
export function requireChatMemoryApplyBinding(value: unknown): ChatMemoryApplyBinding {
  const binding = value as ChatMemoryApplyBinding | null
  const ids = [binding?.generation_prepared_job_id, binding?.generation_run_id, binding?.first_answer_checkpoint_id,
    binding?.source?.tenantId, binding?.source?.turnId, binding?.source?.sessionId, binding?.source?.sourceRunId,
    binding?.source?.threadId, binding?.source?.requestedByUserId, binding?.source?.userMessageId, binding?.source?.replyMessageId]
  if (!binding || binding.schema_version !== CHAT_MEMORY_APPLY_VERSION ||
    ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) ||
    typeof binding.journal_digest !== 'string' || !/^[a-f0-9]{64}$/.test(binding.journal_digest) ||
    !Number.isSafeInteger(binding.proposal_count) || binding.proposal_count < 0) {
    throw new Error('MEMORY_APPLY_BINDING_INVALID')
  }
  return binding
}

export function chatMemoryApplyIdempotencyKey(tenantId: string, binding: ChatMemoryApplyBinding): string {
  return `${CHAT_MEMORY_APPLY_VERSION}:${tenantId}:${binding.generation_prepared_job_id}:${binding.first_answer_checkpoint_id}`
}
