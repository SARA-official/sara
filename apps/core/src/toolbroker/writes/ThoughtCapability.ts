import { z } from 'zod'
import type { CanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import { compileProviderSafeJsonSchema, toolStatusFields } from '../../ai-employees/canonical/tools/schemas'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { ProactiveThoughtService } from '../../services/ProactiveThoughtService'

export const THOUGHT_CAPABILITY_ID = 'my_topics' as const
const maxToolResultBytes = 262_144

const argumentsSchema = z.object({
  topic: z.string().trim().min(1).optional().describe('Use an exact number such as T1, or supply a title to find or take along the thought by title.'),
  title: z.string().trim().min(1).optional().describe('The thought title. Supply it to create a thought or to correct the subject of an existing one.'),
  why: z.string().optional().describe('Why the thought matters. Keep the original reason recognizable.'),
  importance: z.enum(['low', 'normal', 'high']).optional().describe('How important the thought is: low, normal or high.'),
  importance_reason: z.string().optional().describe('Why that importance holds.'),
  state: z.enum(['open', 'resting', 'done']).optional().describe('open keeps the thought active, resting pauses it, done closes it.'),
  progress: z.string().optional().describe('Replaces the previously saved progress. The receipt returns the stored value.'),
  goal: z.string().optional().describe('What you want to understand or achieve with this thought.'),
  done_when: z.string().optional().describe('What would tell you this thought is done.'),
  next_step: z.string().optional().describe('What you will do next. Keep it current as the thought develops.'),
  due: z.string().optional().describe('The relevant date or time, when there is one.'),
  reply_to_origin: z.string().optional().describe('Write an assistant message with this update or result in the chat where the thought began. Use the user’s language. The server finds the originating chat.'),
  sources: z.array(z.string().trim().min(1)).optional().describe('Exact references returned by readers, including record handles and Atomic Units. The receipt lists any unavailable references. The server attaches the source of this run.'),
  findings: z.array(z.object({
    statement: z.string().describe('One conclusion in your own words.'),
    source_quote: z.string().optional().describe('An exact passage from a read in this run, the wake message that started this run, a user message in this thread, or an earlier tool result in this thread.'),
  }).strict()).optional().describe('Save supported conclusions as SARA knowledge. A finding without verified evidence stays with the thought as an unverified finding.'),
  ...toolStatusFields,
}).strict().refine(value => value.topic !== undefined || value.title !== undefined, {
  message: 'Supply topic (a thought number such as T1) or title.',
  path: ['topic'],
})

// Keep the alternate spelling out of the public catalogue. Only the writer, under
// the thought lock, can tell whether it is safe to fill the stored field.
const executionSchema = argumentsSchema.safeExtend({ progress_note: z.string().min(1).optional() })
  .refine(value => !value.progress_note || !value.progress, {
    path: ['progress_note'], message: 'Send the intended update in progress only, because progress_note cannot replace existing progress.',
  })

export function thoughtCapabilityEntry(): CanonicalAgentToolRegistryEntry {
  const description = 'Save a thought to revisit later, or update one: what it is about, why it matters, how important and why. Use it on your own initiative whenever something deserves deeper thought outside this turn. Update an existing thought instead of adding it twice.'
  const inputSchema = compileProviderSafeJsonSchema(argumentsSchema)
  const metadata = {
    action_class: 'H6' as const,
    version: '1.0.0',
    cardinality: 'one' as const,
    idempotent: true,
    side_effects: true,
    effect: 'write_internal',
    reversible: true,
    registry_only: true,
    error_codes: ['AMBIGUOUS_MATCH', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'CIRCUIT_OPEN', 'CONFIRMATION_REQUIRED', 'CONFLICT', 'EXECUTION_ERROR', 'FORBIDDEN', 'IDEMPOTENCY_CONFLICT', 'MAIL_AUDIT_PRINCIPAL_MISMATCH', 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED', 'NOT_FOUND', 'OCC_ERROR', 'OWNER_CONTEXT_REQUIRED', 'PERMISSION_DENIED', 'POLICY_DENIED', 'POLICY_VIOLATION', 'RATE_LIMITED', 'REFERENCE_NOT_ACCESSIBLE', 'REPEATED_UNSUCCESSFUL_SEARCH', 'SCHEMA_VALIDATION_FAILED', 'SEARCH_PROVIDER_UNAVAILABLE', 'STALE_SOURCE', 'TOOL_RESULT_OVERSIZE', 'UNKNOWN_OPERATION', 'UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'VALIDATION_ERROR', 'VERSION_CONFLICT', 'WRITE_OUTCOME_UNCERTAIN', 'not_offered'],
    timeout_ms: 180_000,
    concurrency_class: 'mutation' as const,
    max_result_bytes: maxToolResultBytes,
  }
  return {
    name: THOUGHT_CAPABILITY_ID, description, schema: executionSchema, inputSchema, metadata,
    definition: { name: THOUGHT_CAPABILITY_ID, description, inputSchema, metadata },
    scopes: ['chat', 'task', 'routine'], handlerKind: 'broker_internal_write', aliases: [],
  }
}

const reject = (error_code: string, message: string, detected?: { argument_refusal: true }) =>
  JSON.stringify({ status: 'rejected', outcome: 'rejected', executed: false, error_code, message, ...(detected ? { detected } : {}) })

async function thoughtToolResult(
  result: NonNullable<Awaited<ReturnType<ProactiveThoughtService['save']>>>,
  repairs: CanonicalAgentExecutorContext['argumentRepairs'],
): Promise<string> {
  const receipt = { status: 'success', canonical_receipt: true, ...result }
  const thoughts = result.open_topics
  if (!thoughts) return JSON.stringify({
    ...receipt,
    ...(receipt.reply_to_origin?.status === 'delivered' && { reply_to_origin: { status: 'delivered' } }),
    open_topics_status: 'withheld_in_shared_conversation',
    open_topics_note: 'The thoughts list is private.',
  })

  const { CANONICAL_AGENT_STEP_RESULT_MAX_BYTES } = await import('../../ai-employees/canonical/runtime/toolResultBudget')
  const fits = (value: Record<string, unknown>) => {
    const toolResult = repairs?.length
      ? JSON.stringify({ ...value, argument_repairs: repairs }, null, 2)
      : JSON.stringify(value)
    return Buffer.byteLength(toolResult) <= maxToolResultBytes &&
      Buffer.byteLength(JSON.stringify({ tool_result: toolResult })) <= CANONICAL_AGENT_STEP_RESULT_MAX_BYTES
  }
  if (fits(receipt)) return JSON.stringify(receipt)

  // Keep the largest number of whole entries the existing response envelope can carry.
  // Preserve the usual thought-number order in the result and count everything omitted.
  const bySize = thoughts.map((thought, index) => ({
    thought, index, bytes: Buffer.byteLength(JSON.stringify(JSON.stringify(thought))),
  })).sort((a, b) => a.bytes - b.bytes || a.index - b.index)
  const partial = (count: number) => ({
    ...receipt,
    open_topics: bySize.slice(0, count).sort((a, b) => a.index - b.index).map(entry => entry.thought),
    open_topics_status: 'partial',
    open_topics_omitted: thoughts.length - count,
    open_topics_note: `${thoughts.length - count} more open thoughts. The complete list is available through workspace_read with domain=my_background_work and read_mode=topics. Follow page next.`,
  })
  let low = 0
  let high = thoughts.length - 1
  while (low < high) {
    const count = Math.ceil((low + high) / 2)
    if (fits(partial(count))) low = count
    else high = count - 1
  }
  return JSON.stringify(partial(low))
}

export async function executeThoughtCapability(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  const { db, input } = ctx
  if (input.toolName !== THOUGHT_CAPABILITY_ID) return null
  const { tenantId, userId, runtime } = input
  const actor = getDatabaseTenantContext()?.canonicalAgentOperation
  if (!runtime || !userId || !actor || actor.tenantId !== tenantId || actor.userId !== userId ||
      actor.agentId !== input.agentId || actor.sessionId !== runtime.sessionId || actor.runId !== runtime.runId)
    return reject('PERMISSION_DENIED', 'Saving a thought requires the current authenticated run and its user.')

  const parsed = executionSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) return reject('SCHEMA_VALIDATION_FAILED', parsed.error.message)
  const { sources = [], status_message: _statusMessage, ...changes } = parsed.data
  const scope = { tenantId, userId }
  const { ProactiveThoughtService, StoredProgressConflict, readObservedThoughtSource, readThoughtProvenance, readThoughtSource } = await import('../../services/ProactiveThoughtService')
  const run = { ...input, userId, runtime }
  const provenance = await readThoughtProvenance(db, run)
  if (!provenance) return reject('REFERENCE_NOT_ACCESSIBLE', 'The current run source is unavailable.')

  const knownSources = new Set(provenance.sources.map(source => source.ref))
  const unknownSources: string[] = []
  for (const supplied of new Set(sources)) {
    const { resolveDocumentReadReference } = await import('../../ai-employees/canonical/tools/executor/references')
    const document = resolveDocumentReadReference(input, supplied)
    const recordHandle = /^record_[a-z_]+_[1-9]\d*$/u.test(supplied)
    const record = recordHandle
      ? (await import('../../ai-employees/canonical/tools/executor/recordChangeReferences')).resolveRecordChangeReference(input, supplied)
      : undefined
    const ref = document.kind === 'resolved' ? document.entry.assetRef
      : document.kind === 'unavailable' || record === null ? null : record?.canonical_ref ?? supplied
    if (!ref) {
      unknownSources.push(supplied)
      continue
    }
    if (knownSources.has(ref)) continue
    // Reuse the current mailbox gate, including for document and result sources carrying mail.
    let mailAccessUnavailable = false
    if (/^(?:email_message|email_thread|outbound_draft|b_result|notification|sara\.info|asset):/u.test(ref)) {
      const { isChatThreadTenantVisible } = await import('../../ai-employees/canonical/tools/executor/shared')
      const { principalMailRefusal } = await import('../../ai-employees/canonical/tools/executor/principalMailExposure')
      mailAccessUnavailable = await isChatThreadTenantVisible(ctx) ||
        Boolean(await principalMailRefusal({ ...input, toolName: 'workspace_read', payload: { domain: 'email' } }, db))
    }
    const source = await readThoughtSource(db, scope, ref, mailAccessUnavailable) ??
      await readObservedThoughtSource(db, run, ref, record?.read)
    if (!source) {
      unknownSources.push(supplied)
      continue
    }
    if (knownSources.has(source.ref)) continue
    knownSources.add(source.ref)
    provenance.sources.push(source)
  }

  try {
    const result = await new ProactiveThoughtService(db).save(scope, changes, provenance, runtime, unknownSources)
    if (!result) return reject('NOT_FOUND', 'There is no thought with that number in the current user’s thoughts. To create one, send title without topic, the number is given by the server. To update one, take its number from the list of thoughts.',
      { argument_refusal: true })
    return thoughtToolResult(result, ctx.argumentRepairs)
  } catch (error) {
    if (error instanceof StoredProgressConflict) return reject('SCHEMA_VALIDATION_FAILED', error.message, { argument_refusal: true })
    throw error
  }
}
