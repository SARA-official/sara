import { externalContactSourceVisibilityPredicate } from '../../retrieval/ContactReadGatewayService'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { chatReadBundleTargetsGrounded, type ChatReadBundleIntent } from '../../../toolbroker/ChatReadBundle'
import { autoContactCreator } from './AutoContactCreator'
import { foregroundContactTitles, type ForegroundContactRequestProof } from './ForegroundContactSource'

export interface ForegroundContactReceipt {
  source: 'foreground_contact_request'
  name: string
  status: 'created' | 'matched' | 'disabled' | 'suppressed' | 'invalid' | 'error'
  contact_ref: string | null
  first_name?: string
  last_name?: string
  title_before?: string | null
  title_after?: string | null
  is_active?: boolean
  reason?: string
}
export interface ForegroundContactRuntime {
  input: { tenantId: string; userId?: string | null; agentId?: string | null; turnId?: string | null;
    threadId?: string | null; sessionId?: string; userMessageId?: string }
  runId: string
  leaseOwner?: string | null
  leaseGeneration?: number
  onContactReceipt?: (receipt: ForegroundContactReceipt) => void
}

/** Execute the user's separate, explicitly classified contact action before MAIN can hand off research. */
export async function createForegroundContacts(intent: ChatReadBundleIntent, question: string,
  runtime: ForegroundContactRuntime, db: Kysely<Database> = getDatabase()): Promise<ForegroundContactReceipt[]> {
  const receipts: ForegroundContactReceipt[] = []
  if (!intent.explicit_contact_create) return receipts
  const { input } = runtime
  for (const target of intent.contact_create_targets ?? []) {
    const base = { source: 'foreground_contact_request' as const, name: target.name, contact_ref: null }
    const retain = (receipt: ForegroundContactReceipt) => { receipts.push(receipt); runtime.onContactReceipt?.(receipt) }
    if (!input.userId || !input.agentId || !input.turnId || !input.threadId || !input.sessionId || !input.userMessageId ||
        !runtime.leaseOwner || !Number.isSafeInteger(runtime.leaseGeneration) ||
        !chatReadBundleTargetsGrounded({ purpose: 'person', targets: [target] }, question)) {
      retain({ ...base, status: 'suppressed', reason: 'foreground_source_unavailable' }); continue
    }
    const parts = target.name.trim().split(/\s+/u)
    if (parts.length < 2 || /[@<>\r\n]/u.test(target.name)) {
      retain({ ...base, status: 'invalid', reason: 'literal_person_name_required' }); continue
    }
    try {
      const external = (await sql<{ id: string; version: string; emails: unknown }>`
        SELECT e.id, coalesce(e.source_etag,e.ingested_at::text) AS version, e.emails
        FROM public.external_contact e
        JOIN public.integration_account account ON account.tenant_id=e.tenant_id AND account.id=e.source_account_id
          AND account.user_id=e.user_id AND account.provider=e.source_provider::text
        WHERE e.tenant_id=${input.tenantId}::uuid AND e.user_id=${input.userId}::uuid
          AND lower(trim(concat_ws(' ',e.given_name,e.family_name)))=${target.name.toLowerCase()}
          AND e.deleted_at IS NULL AND ${externalContactSourceVisibilityPredicate(input.userId, 'processing')}
          AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=e.tenant_id
            AND blocked.object_type='external_contact' AND blocked.object_id=e.id
            AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN ('restricted','audit_only')))
        ORDER BY e.id`.execute(db)).rows
      const emails = external.flatMap(row => Array.isArray(row.emails) ? row.emails.flatMap(item => {
        const value = typeof item === 'string' ? item : item && typeof item === 'object'
          ? (item as Record<string, unknown>).value ?? (item as Record<string, unknown>).address : null
        return typeof value === 'string' && value.trim() ? [{ row, email: value.trim().toLowerCase() }] : []
      }) : [])
      const uniqueEmails = [...new Set(emails.map(item => item.email))]
      if (uniqueEmails.length > 1) { retain({ ...base, status: 'suppressed', reason: 'external_identity_ambiguous' }); continue }
      const identity = uniqueEmails.length === 1 ? emails[0] : undefined
      const proof: ForegroundContactRequestProof = { intent, sessionId: input.sessionId,
        sourceMessageId: input.userMessageId, leaseOwner: runtime.leaseOwner,
        leaseGeneration: runtime.leaseGeneration!, ...(identity ? { externalSource: {
          id: identity.row.id, version: identity.row.version, email: identity.email } } : {}) }
      const result = await autoContactCreator.create({ tenantId: input.tenantId, userId: input.userId,
        agentId: input.agentId ?? null, source: { kind: 'chat_contact_request', id: input.turnId,
          turnId: input.turnId, threadId: input.threadId, runId: runtime.runId, question },
        foregroundRequest: proof, firstName: parts[0]!, lastName: parts.slice(1).join(' '),
        ...foregroundContactTitles(target),
        email: identity?.email, active: true })
      if (!result.contactId) { retain({ ...base, status: result.status,
        ...('reason' in result ? { reason: result.reason } : {}) }); continue }
      retain({ ...base, status: result.status, contact_ref: `person:${result.contactId}`,
        is_active: result.isActive, ...result.committedTitles })
    } catch (error) {
      retain({ ...base, status: 'error', reason: error instanceof Error ? error.name : 'UnknownError' })
    }
  }
  return receipts
}
