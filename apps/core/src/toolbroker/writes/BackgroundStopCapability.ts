import { z } from 'zod'
import { compileProviderSafeJsonSchema } from '../../ai-employees/canonical/tools/schemas'
import type { CanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readProactiveOperationBindings } from '../../services/ProactivePolicy'
import { extractProactiveObjectRefs } from '../../services/ProactiveFreshness'
import { resolveDocumentReadReference } from '../../ai-employees/canonical/tools/executor/references'
import { readBackgroundSourceObject } from '../../services/read-adapters/BackgroundWorkReadAdapter'

export const BACKGROUND_STOP_CAPABILITY_ID = 'my_background_work_stop' as const
const sourcePattern = /^(?:(?:email_message|email_thread|task|calendar_event|person|contact|company|asset):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|datei_[1-9]\d*)$/i
export const backgroundStopSchema = z.object({
  action: z.enum(['stop', 'resume']),
  description: z.string().trim().min(1).max(200),
  source_refs: z.array(z.string().regex(sourcePattern)).min(1),
}).strict()
export function backgroundStopCapabilityEntry(): CanonicalAgentToolRegistryEntry {
  const description = 'Stop or resume my background work on a topic the user names. Use it whenever the user says to stop or to resume caring about something. Copy source_refs from the existing readers; this changes only my topic stops, never the referenced objects.'
  const metadata = {action_class: 'H6' as const,version: '1.0.0', cardinality: 'one' as const, idempotent: true, side_effects: true,
    effect: 'write_internal', registry_only: true, error_codes: ['AMBIGUOUS_MATCH', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'CIRCUIT_OPEN', 'CONFIRMATION_REQUIRED', 'CONFLICT', 'EXECUTION_ERROR', 'FORBIDDEN', 'IDEMPOTENCY_CONFLICT', 'MAIL_AUDIT_PRINCIPAL_MISMATCH', 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED', 'NOT_FOUND', 'OCC_ERROR', 'OWNER_CONTEXT_REQUIRED', 'PERMISSION_DENIED', 'POLICY_DENIED', 'POLICY_VIOLATION', 'RATE_LIMITED', 'REFERENCE_NOT_ACCESSIBLE', 'REPEATED_UNSUCCESSFUL_SEARCH', 'SCHEMA_VALIDATION_FAILED', 'SEARCH_PROVIDER_UNAVAILABLE', 'STALE_SOURCE', 'TOOL_RESULT_OVERSIZE', 'UNKNOWN_OPERATION', 'UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'VALIDATION_ERROR', 'VERSION_CONFLICT', 'WRITE_OUTCOME_UNCERTAIN', 'not_offered'],
    timeout_ms: 10_000, concurrency_class: 'mutation' as const, max_result_bytes: 32_768}
  const inputSchema = compileProviderSafeJsonSchema(backgroundStopSchema)
  return {name: BACKGROUND_STOP_CAPABILITY_ID, description, schema: backgroundStopSchema, inputSchema, metadata,
    definition: {name: BACKGROUND_STOP_CAPABILITY_ID,description,inputSchema,metadata}, scopes: ['chat'], handlerKind: 'broker_internal_write',aliases: []}
}
const rejected = (error_code: string, message: string) => JSON.stringify({status: 'rejected',outcome: 'rejected',error_code,message,executed: false})

/** Keep exact source identities; document handles resolve to assets, mailbox membership expands mail only. */
async function topicReferences(db: Kysely<Database>, input: CanonicalAgentExecutorInput) {
  const refs = extractProactiveObjectRefs(input.payload,input.referenceStore,input.toolName)
  const all = new Set(refs.map(ref => ref.source_ref))
  const add = (value: unknown) => {
    const resolved = resolveDocumentReadReference(input, value)
    const ref = resolved.kind === 'resolved' ? resolved.entry.assetRef : value
    if (typeof ref === 'string' && sourcePattern.test(ref) && /^asset:/i.test(ref)) all.add(ref.toLowerCase())
  }
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (['record_ref', 'source_ref', 'ref'].includes(key)) add(item)
      else if (['source_refs', 'record_refs', 'evidence_refs'].includes(key) && Array.isArray(item)) item.forEach(add)
      else if (key === 'asset_id' && typeof item === 'string') add(`asset:${item}`)
      else if (item && typeof item === 'object') visit(item)
    }
  }
  visit(input.payload)
  for (const ref of refs.filter(ref => ref.kind === 'email_message')) {
    const message = await db.selectFrom('email_message').select('thread_id').where('tenant_id','=',input.tenantId)
      .where('user_id','=',input.userId!).where('id','=',ref.id).where('deleted_at','is',null).executeTakeFirst()
    if (message?.thread_id) all.add(`email_thread:${message.thread_id}`)
  }
  return [...all]
}

export async function executeBackgroundStopCapability(ctx: CanonicalAgentExecutorContext): Promise<string|null> {
  if (ctx.input.toolName !== BACKGROUND_STOP_CAPABILITY_ID) return null
  const {tenantId,userId,runtime} = ctx.input
  const principal = getDatabaseTenantContext()?.canonicalAgentOperation
  if (!userId || !runtime || !principal || principal.tenantId !== tenantId || principal.userId !== userId ||
      principal.sessionId !== runtime.sessionId || principal.runId !== runtime.runId)
    return rejected('PERMISSION_DENIED','An authenticated conversation is required. No topic stop was changed.')
  if (!runtime.chatTurnId || !runtime.chatThreadId || !runtime.sourceMessageId)
    return rejected('PERMISSION_DENIED','A current user request is required. No topic stop was changed.')
  const request = await ctx.db.selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as message','message.id','turn.user_message_id').select('message.id')
    .where('turn.tenant_id','=',tenantId).where('turn.id','=',runtime.chatTurnId)
    .where('turn.thread_id','=',runtime.chatThreadId).where('turn.requested_by_user_id','=',userId)
    .where('turn.agent_session_id','=',runtime.sessionId).where('turn.active_run_id','=',runtime.runId)
    .where('turn.status','=','running').where('turn.cancel_requested_at','is',null)
    .where('message.id','=',runtime.sourceMessageId).where('message.role','=','user')
    .where('message.ai_context_enabled','=',true).where('message.deleted_at','is',null)
    .where('message.superseded_by_message_id','is',null).executeTakeFirst()
  if (!request) return rejected('PERMISSION_DENIED','Only a current user request can stop or resume a topic. No topic stop was changed.')
  const parsed = backgroundStopSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) return rejected('SCHEMA_VALIDATION_FAILED',parsed.error.message)
  const source_refs: string[] = []
  for (const ref of parsed.data.source_refs) {
    const resolved = resolveDocumentReadReference(ctx.input, ref)
    if (resolved.kind === 'unavailable' || (resolved.kind === 'raw' && /^datei_/i.test(ref)))
      return rejected('REFERENCE_NOT_ACCESSIBLE','The document reference is not available in this conversation run. No topic stop was changed.')
    source_refs.push(resolved.kind === 'resolved' ? resolved.entry.assetRef.toLowerCase() : /^asset:/i.test(ref) ? ref.toLowerCase() : ref)
  }
  const payload = {...parsed.data,source_refs}
  // Authorization belongs to each canonical source owner, never the supplied UUID or tenant.
  for (const ref of payload.action === 'stop' ? payload.source_refs : []) {
    if (!await readBackgroundSourceObject(ctx.db,{tenantId,userId},ref))
      return rejected('PERMISSION_DENIED','The topic source is not currently readable. No topic stop was changed.')
  }
  const refs = await topicReferences(ctx.db,{...ctx.input,payload})
  const {ProactiveService} = await import('../../services/ProactiveService')
  const result = await new ProactiveService(ctx.db).changeTopicStop(tenantId,userId,{...payload,source_refs: refs})
  return JSON.stringify({status: 'success',outcome: result.changed ? 'executed' : 'executed_no_effect',canonical_receipt: true,
    ...result,message: payload.action === 'stop' ? `I stopped working on ${payload.description}.` : `I resumed working on ${payload.description}.`})
}

/** Fresh settings at every B tool boundary, so a stop does not depend on compacted model context. */
export async function proactiveTopicStopRefusal(db: Kysely<Database>,input: CanonicalAgentExecutorInput,
  admitted?: ReturnType<typeof readProactiveOperationBindings>): Promise<string|null> {
  if (!input.runtime || input.toolName === BACKGROUND_STOP_CAPABILITY_ID) return null
  const bindings = await (admitted ?? readProactiveOperationBindings(db,input))
  for (const binding of bindings) {
    if (!binding.settings.topic_stops?.length) continue
    const refs = await topicReferences(db,{...input,userId: binding.userId})
    const stop = binding.settings.topic_stops.find(topic => topic.source_refs.some(ref => refs.includes(ref.replace(/^person:/,'contact:'))))
    if (stop) return JSON.stringify({status:'rejected',outcome:'rejected',error_code:'POLICY_DENIED',reason:'proactive_topic_stopped',
      message:`The user asked me to stop working on ${stop.description}. No operation was started.`,stop_id:stop.id})
  }
  return null
}
