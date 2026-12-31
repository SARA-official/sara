import { readForegroundContactDecision, agentSessionScope } from '../../../db/repositories/agentSession'
import { externalContactSourceVisibilityPredicate } from '../../retrieval/ContactReadGatewayService'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { chatReadBundleIntentSchema, chatReadBundleTargetsGrounded, type ChatReadBundleIntent } from '../../../toolbroker/ChatReadBundle'
import type { AutoContactInput } from './AutoContactCreator'

/** Server-only proof from the exact claimed turn's durable Jev decision. Never a tool argument. */
export interface ForegroundContactRequestProof {
  sessionId: string
  sourceMessageId: string
  leaseOwner: string
  leaseGeneration: number
  intent: ChatReadBundleIntent
  externalSource?: { id: string; version: string; email: string }
}

/** Preserve source punctuation in separately typed title fields; never infer a title vocabulary. */
export function foregroundContactTitles(target: ChatReadBundleIntent['targets'][number]) {
  const display = target.display_name ?? target.name
  const at = display.indexOf(target.name)
  return {
    titleBefore: target.honorific_prefix?.length && at > 0 ? display.slice(0, at).trim().replace(/[,;]+$/u, '').trim()
      : target.honorific_prefix?.join(' ') || null,
    titleAfter: target.post_nominals?.length && at >= 0 ? display.slice(at + target.name.length).trim().replace(/^[,;]+/u, '').trim()
      : target.post_nominals?.join(' ') || null,
  }
}

export async function foregroundContactSourceAllowed(db: Kysely<Database>, input: AutoContactInput): Promise<boolean> {
  const proof = input.foregroundRequest
  const source = input.source
  if (!proof || !input.agentId || source.kind !== 'chat_contact_request' || !source.turnId || !source.threadId || !source.runId ||
      !source.question || !proof.leaseOwner || !Number.isSafeInteger(proof.leaseGeneration)) return false
  const parsed = chatReadBundleIntentSchema.safeParse(proof.intent)
  if (!parsed.success || !parsed.data.explicit_contact_create) return false
  const target = parsed.data.contact_create_targets?.find(target => target.name === `${input.firstName} ${input.lastName}` &&
    foregroundContactTitles(target).titleBefore === (input.titleBefore || null) &&
    foregroundContactTitles(target).titleAfter === (input.titleAfter || null))
  if (!target || !chatReadBundleTargetsGrounded({ purpose: 'person', targets: [target] }, source.question)) return false
  const row = (await readForegroundContactDecision(agentSessionScope(input.tenantId, db), { userId: input.userId, agentId: input.agentId, turnId: source.turnId, threadId: source.threadId, runId: source.runId, question: source.question, ...proof })).rows[0]
  const decision = row?.decision as { schema?: string; source_hash?: string; scope?: Record<string, unknown>; feedback?: { kind?: string; read_bundle?: unknown } } | undefined
  if (!decision || decision.schema !== 'sara.chat-feedback-decision.v1' || decision.feedback?.kind !== 'full' ||
      decision.source_hash !== createHash('sha256').update(source.question).digest('hex')) return false
  const scope = decision.scope
  if (!scope || scope.tenant_id !== input.tenantId || scope.thread_id !== source.threadId ||
      scope.turn_id !== source.turnId || scope.actor_id !== input.userId || scope.session_id !== proof.sessionId ||
      scope.message_id !== proof.sourceMessageId || scope.agent_id !== input.agentId) return false
  const recorded = chatReadBundleIntentSchema.safeParse(decision.feedback.read_bundle)
  if (!recorded.success || JSON.stringify(recorded.data) !== JSON.stringify(parsed.data)) return false
  if (proof.externalSource) {
    if (!input.email || proof.externalSource.email !== input.email) return false
    const external = (await sql<{ id: string }>`SELECT e.id FROM public.external_contact e
      JOIN public.integration_account account ON account.tenant_id=e.tenant_id AND account.id=e.source_account_id
        AND account.user_id=e.user_id AND account.provider=e.source_provider::text
      WHERE e.tenant_id=${input.tenantId}::uuid AND e.user_id=${input.userId}::uuid
        AND e.id=${proof.externalSource.id}::uuid AND e.deleted_at IS NULL
        AND ${externalContactSourceVisibilityPredicate(input.userId, 'processing')}
        AND coalesce(e.source_etag,e.ingested_at::text)=${proof.externalSource.version}
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e.emails,'[]'::jsonb)) email
          WHERE lower(trim(coalesce(email->>'value',email->>'address',email #>> '{}')))=${input.email.trim().toLowerCase()})
        AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=e.tenant_id
          AND blocked.object_type='external_contact' AND blocked.object_id=e.id
          AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN ('restricted','audit_only')))
      FOR SHARE OF e,account`.execute(db)).rows[0]
    if (!external) return false
  }
  return true
}
