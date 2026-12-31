import { z } from 'zod'
import { memoryCommitBusinessSchema } from '../../ai-employees/canonical/tools/schemas'
import type { MemoryCommitEntryResult } from '../atomic-units/MemoryCommitService'
import type { ChatSenderClass } from './ChatMessageSender'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatMemoryPassAuthority } from './memory-pass/ChatMemoryPassAuthority'

/** Names reserved for the subsequent memory implementation steps. */
export const agreement = 'agreement' as const
export const agent_statement = 'agent_statement' as const
export const user_attributed = 'user_attributed' as const
export const external = 'external' as const

export { agreementQualifierSchema } from '../atomic-units/AtomicUnitTypes'

export { agreementEntrySchema } from '../../ai-employees/canonical/tools/schemas'

export interface CommitAgreementInput {
  tenantId: string
  threadId: string
  confirmingMessageId: string
  sourceMessageId: string
  excerpt?: string
  confirmation: 'full' | 'partial' | 'none'
  confirmerClass: ChatSenderClass
  relation?: 'new' | 'updates'
  targetUnitId?: string
  confirmationQuote?: string
}

/** Server-prepared proof for the current AU7 correction, never part of memory_commit arguments. */
export interface MemoryDecisionCorrection {
  requestId: string
  expectedHeadVersions: Readonly<Record<string, number>>
  expectedPolicyRevision: string
  reasonQuote: string
  reasonMessageHash: string
  previousQuotes: readonly string[]
  retained: readonly string[]
}

export type AgreementCommitResult = MemoryCommitEntryResult & {
  status: 'stored' | 'note' | 'skipped'
  unitId: string | null
  sessionNoteId: string | null
}

/** Server-owned lease and transaction are never supplied in model arguments. */
export interface CommitAgreementContext {
  authority: ChatMemoryPassAuthority
  trx: Kysely<Database>
}

export type CommitAgreement = (input: CommitAgreementInput, ctx: CommitAgreementContext) => Promise<AgreementCommitResult>

const sessionKeySchema = z.string()
const externalMessageFields = { idempotency_key: z.string(), text: z.string(), created_at: z.string() }
const externalInputSchema = z.discriminatedUnion('class', [
  z.object({ ...externalMessageFields, class: z.literal('owner_attributed') }).strict(),
  z.object({ ...externalMessageFields, class: z.literal('machine') }).strict(),
  z.object({ ...externalMessageFields, class: z.literal('agent'), role: z.string() }).strict(),
])

export const externalTurnRequestSchema = z.object({
  session_key: sessionKeySchema,
  client: z.enum(['claude', 'codex', 'qwen']),
  context: z.object({ type: z.enum(['task', 'initiative']), id: z.string() }).strict().optional(),
  inputs: z.array(externalInputSchema),
  reply: z.object(externalMessageFields).strict(),
}).strict()

export const externalTurnResponseSchema = z.object({
  thread_id: z.string(), turn_id: z.string(), message_ids: z.array(z.string()),
  run_id: z.string(), unregistered_input: z.number(),
}).strict()

export const externalPassPendingRequestSchema = z.object({ session_key: sessionKeySchema }).strict()
export const externalPassPendingResponseSchema = z.object({
  items: z.array(z.object({ turn_id: z.string(), checkpoint_id: z.string(), created_at: z.string() }).strict()),
}).strict()
export const externalPassRequestRequestSchema = z.object({ checkpoint_id: z.string() }).strict()
export const externalPassRequestResponseSchema = z.object({
  checkpoint_id: z.string(),
  request: z.object({ instruction: z.string(), source_index: z.string(), known_memory: z.string(), decided_by_owner: z.string() }).strict(),
  schema: z.record(z.string(), z.unknown()),
}).strict()
export const externalPassCommitRequestSchema = z.object({
  checkpoint_id: z.string(), model: z.string(), judged_at: z.string(),
  arguments: memoryCommitBusinessSchema.optional(),
  pages: z.array(memoryCommitBusinessSchema).min(1).max(4).optional(),
}).strict().superRefine(({ arguments: args, pages }, ctx) => {
  if ((args === undefined) === (pages === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['pages'], message: 'Provide exactly one of arguments or pages.' })
    return
  }
  if (!pages) return
  const refs = new Set<string>()
  pages.forEach(({ entries }, page) => entries.forEach(({ ref }, entry) => {
    if (refs.has(ref)) ctx.addIssue({ code: 'custom', path: ['pages', page, 'entries', entry, 'ref'], message: 'Duplicate proposal ref.' })
    refs.add(ref)
  }))
})
const externalPassCommitEntries = {
  stored: z.array(z.object({ kind: z.string(), unit_id: z.string() }).strict()),
  rejected: z.array(z.object({ ref: z.string(), kind: z.string(), error_code: z.string() }).strict()),
}
export const externalPassCommitResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('committed'), ...externalPassCommitEntries }).strict(),
  z.object({ status: z.literal('rejected'), errors: z.array(z.unknown()), ...externalPassCommitEntries }).strict(),
])
export const externalBlockRequestSchema = z.object({
  session_key: sessionKeySchema,
  budget_tokens: z.number().optional(),
  continuation_token: z.string().optional(),
  message: z.string().optional(),
}).strict()
export const externalBlockResponseSchema = z.object({
  thread_id: z.string(), mode: z.literal('snapshot'), text: z.string(), checksum: z.string(),
  parts: z.array(z.object({ name: z.string(), shown: z.number(), remaining: z.number() }).strict()),
  coverage: z.record(z.string(), z.unknown()), remaining: z.array(z.string()),
}).strict()
