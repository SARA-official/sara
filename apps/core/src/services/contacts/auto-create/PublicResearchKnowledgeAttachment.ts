import { readResearchUnitLinksPage } from '../../../db/repositories/atomicUnitResearchLinks'
import { lockResearchUnitSubject } from '../../../db/repositories/atomicUnitResearchLinks'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { AtomicUnitObjectLinkStore } from '../../atomic-units/AtomicUnitObjectLinkStore'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'

import { TenantAccessService } from '../../TenantAccessService'
import { canWriteContacts } from '../identity/access'

export interface PublicResearchKnowledgeAttachmentReceipt {
  unitId: string
  status: 'attached' | 'existing' | 'skipped' | 'error'
  objectRefId?: string
  reason?: string
}

/** Add an assignment to an authorized persisted assertion; never copy or rewrite the assertion. */
export async function attachPublicResearchKnowledge(input: {
  tenantId: string
  userId: string
  unitId: string
  kind: 'contact' | 'company'
  objectId: string
  db?: Kysely<Database>
}): Promise<PublicResearchKnowledgeAttachmentReceipt> {
  const base = { unitId: input.unitId }
  const skipped = (reason: string): PublicResearchKnowledgeAttachmentReceipt => ({
    ...base,
    status: 'skipped',
    reason,
  })
  try {
    const db = input.db ?? getDatabase()
    const memberships = await new TenantAccessService({ db }).listMemberships(input.userId)
    const membership = memberships.find((item) => item.tenant_id === input.tenantId)
    if (
      !membership ||
      !canWriteContacts({ tenantRole: membership.role } as Parameters<typeof canWriteContacts>[0])
    )
      return skipped('writer_forbidden')
    // AU4 owns user/source/NoAI authorization and assertion hydration. SQL below reads metadata only.
    const assertion = await new KnowledgeRetractionService(db).readReceiptUnit({
      tenantId: input.tenantId,
      userId: input.userId,
      unitId: input.unitId,
    })
    if (!assertion) return skipped('canonical_unit_unavailable')
    if (input.kind === 'contact') {
      const { ContactReadGatewayService } =
        await import('../../retrieval/ContactReadGatewayService')
      const target = await new ContactReadGatewayService(db).detail({
        tenantId: input.tenantId,
        contactId: input.objectId,
      })
      if (
        !target.contacts.some(
          (contact) =>
            contact.ref === `person:${input.objectId}` ||
            contact.ref === `contact:${input.objectId}`
        )
      )
        return skipped('target_unavailable')
    } else {
      const { CompanyReadGatewayService } =
        await import('../../retrieval/CompanyReadGatewayService')
      const target = await new CompanyReadGatewayService(db).detail({
        tenantId: input.tenantId,
        companyId: input.objectId,
      })
      if (!target.companies.some((company) => company.ref === `company:${input.objectId}`))
        return skipped('target_unavailable')
    }
    return await db.transaction().execute(async (trx) => {
      // Canonical V1 membership is authoritative. Hold the row through the assignment so a
      // concurrent role revocation cannot slip between the initial read and the link write.
      const currentMembership = (
        await sql<{ role: string }>`
        SELECT role FROM public.user_roles
        WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
        FOR SHARE
      `.execute(trx)
      ).rows[0]
      if (!currentMembership || !['admin', 'user'].includes(currentMembership.role))
        return skipped('writer_forbidden')
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`research-unit-link:${input.tenantId}:${input.unitId}`}, 0))`.execute(
        trx
      )
      const unit = (
        await lockResearchUnitSubject(trx, input)
      ).rows[0]
      if (!unit) return skipped('canonical_unit_unavailable')
      const conflicts = (type: string | null, id: string | null) =>
        type !== null &&
        ['contact', 'company'].includes(type) &&
        (type !== input.kind || id !== input.objectId)
      if (
        conflicts(unit.subject_type, unit.subject_id) ||
        conflicts(unit.resolved_type, unit.resolved_id)
      )
        return skipped('resolved_subject_conflict')
      const target = (
        await sql<{ id: string }>`
        SELECT ref.id FROM public.object_ref ref
        JOIN ${sql.table(`public.${input.kind}`)} target ON target.tenant_id = ref.tenant_id AND target.id = ref.object_id
        WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type = ${input.kind}
          AND ref.object_id = ${input.objectId}::uuid AND ref.deleted_at IS NULL AND ref.no_ai_usage = false
          AND ref.visibility_scope NOT IN ('restricted','audit_only') AND target.deleted_at IS NULL
          ${input.kind === 'contact' ? sql`AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'target.tenant_id', contactIdColumn: 'target.id' })}` : sql``}
        FOR SHARE OF ref
      `.execute(trx)
      ).rows[0]
      if (!target) return skipped('target_unavailable')
      const existing = (
        await collectRepositoryPages(after => readResearchUnitLinksPage(trx, input, unit.workspace_key, after))
      ).rows
      if (existing.some((link) => conflicts(link.object_type, link.object_id)))
        return skipped('resolved_subject_conflict')
      const linked = await new AtomicUnitObjectLinkStore(trx).link(
        [
          {
            tenantId: input.tenantId,
            workspaceKey: unit.workspace_key,
            unitId: input.unitId,
            objectRefId: target.id,
            role: 'about',
          },
        ],
        { origin: 'chat' }
      )
      return {
        ...base,
        objectRefId: target.id,
        status: linked.inserted ? ('attached' as const) : ('existing' as const),
      }
    })
  } catch {
    return { ...base, status: 'error', reason: 'knowledge_attachment_failed' }
  }
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
