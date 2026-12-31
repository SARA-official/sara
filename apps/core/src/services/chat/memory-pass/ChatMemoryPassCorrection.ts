// A rejected entry does not fail its pass. The other entries count, the rejected ones go back to the model once with
// the exact reason, and what still fails stays in the receipt as not saved.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { redactSensitiveForPersistence } from '../../logging/SensitiveLogRedaction'
import type { MemoryCommitEntryResult, MemoryCommitProposal } from '../../atomic-units/MemoryCommitService'
import { invalidEntryCode } from './ChatMemoryPassProposalJournal'
import type { ChatMemoryPassModelResult } from './ChatMemoryPassModel'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** The owner or a setting decided these. Asking for another wording would work against that decision. */
const DECIDED = ['OWNER_DECISION_KEPT', 'MEMORY_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED', 'MEMORY_WITHDRAWAL_CHAT_OWNED']
/** The writer refused before any write. An unknown write outcome is not among them. */
const UNSTORED = ['MEMORY_SUBJECT_UNVERIFIED', 'SOURCE_NOT_A_STATEMENT']

export function isRefusedEntry(entry: MemoryCommitEntryResult): boolean {
  return entry.action === 'rejected' || entry.action === 'unconfirmed' && !entry.unit_id &&
    Boolean(entry.limitations?.some(code => UNSTORED.includes(code)))
}

export interface RejectedProposal {
  /** Position in the journal: the valid proposals first, then the ones the schema refused. */
  ordinal: number
  entry: unknown
  reason: string
}

export function rejectedProposals(model: Pick<ChatMemoryPassModelResult, 'proposals' | 'invalidEntries'>,
  entries: readonly MemoryCommitEntryResult[]): RejectedProposal[] {
  const proposals = Array.isArray(model.proposals.entries) ? model.proposals.entries : []
  const refused = entries.flatMap(result => {
    const ordinal = result.proposal_ordinal
    if (ordinal === undefined || !isRefusedEntry(result) || result.ref !== object(proposals[ordinal]).ref) return []
    const code = result.error_code ?? result.limitations![0]!
    if (DECIDED.includes(code)) return []
    const hint = code === 'MEMORY_SUBJECT_UNVERIFIED' ? 'the quote has to hold exactly one complete statement about the chosen subject; quote that one sentence, or choose the subject it is about' : undefined
    return [{ ordinal, entry: proposals[ordinal], reason: [...new Set([code, result.message, result.corrective_action, hint])].filter(Boolean).join(' | ') }]
  })
  const invalid = (model.invalidEntries ?? []).flatMap((item, index) => typeof object(item.proposal).ref !== 'string' ? []
    : [{ ordinal: proposals.length + index, entry: item.proposal, reason: invalidEntryCode(item) + ' | ' + item.fields.join(', ') }])
  return [...refused, ...invalid]
}

/**
 * A new lease can take over an interrupted request, never a saved response (including a genuine empty one).
 * A late answer from the previous lease cannot overwrite the successor's work.
 */
export async function askCorrectionOnce(db: Kysely<Database>, source: ChatMemoryPassSource, runId: string,
  ask: () => Promise<readonly unknown[]>, leaseGeneration: number): Promise<MemoryCommitProposal[]> {
  const id = runtimeEventDedupId('chat-memory-pass-correction', source.tenantId, runId)
  const metadata = { schema: 'sara.chat-memory-pass-correction.v1', run_id: runId, source, state: 'asking', lease_generation: leaseGeneration }
  const first = await db.insertInto('agent_session_context_block').values({ id, tenant_id: source.tenantId,
    session_id: source.sessionId, block_type: 'chat_memory_pass_correction', generation: 0, content: '[]',
    metadata, created_at: new Date() }).onConflict(oc => oc.column('id').doUpdateSet({ metadata })
      .where('agent_session_context_block.tenant_id', '=', source.tenantId)
      .where('agent_session_context_block.session_id', '=', source.sessionId)
      .where(sql<boolean>`agent_session_context_block.metadata->>'state' = 'asking'
        AND (agent_session_context_block.metadata->>'lease_generation')::bigint < ${leaseGeneration}`))
    .returning('id').executeTakeFirst()
  if (!first) {
    const saved = await db.selectFrom('agent_session_context_block').select('content')
      .where('tenant_id', '=', source.tenantId).where('session_id', '=', source.sessionId).where('id', '=', id).executeTakeFirstOrThrow()
    return JSON.parse(saved.content) as MemoryCommitProposal[]
  }
  const entries = redactSensitiveForPersistence(await ask()) as MemoryCommitProposal[]
  await db.updateTable('agent_session_context_block').set({ content: JSON.stringify(entries),
    metadata: sql`metadata || '{"state":"ready"}'::jsonb` })
    .where('tenant_id', '=', source.tenantId).where('session_id', '=', source.sessionId).where('id', '=', id)
    .where(sql<boolean>`(metadata->>'lease_generation')::bigint = ${leaseGeneration}`)
    .returning('id').executeTakeFirstOrThrow()
  return entries
}

/** A result of the corrected call speaks for the proposal it corrects. Refs are kept by the model. */
export function correctionTargets(rejected: readonly RejectedProposal[], corrected: readonly MemoryCommitProposal[]) {
  const byRef = new Map(rejected.map(item => [String(object(item.entry).ref), item.ordinal]))
  const offered = corrected.filter(entry => byRef.has(entry.ref))
  return { entries: offered.filter((entry, index) => offered.findIndex(other => other.ref === entry.ref) === index), byRef }
}
