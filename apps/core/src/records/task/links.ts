// A contact or company may be linked to a task only if this workspace can read it and it is open to AI.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'

/** The reason the link is refused, or nothing. */
export async function refusedTaskLink(db: Kysely<Database>, tenantId: string, links: { contact_id?: string | null; company_id?: string | null }): Promise<string | undefined> {
  // Exact selectors carry no authority: the tenant-scoped readers and AI admission decide.
  for (const [objectType, objectId] of [['contact', links.contact_id], ['company', links.company_id]] as const) {
    if (!objectId) continue
    const result = objectType === 'contact'
      ? await new (await import('../../services/retrieval/ContactReadGatewayService')).ContactReadGatewayService(db)
          .detail({ tenantId, contactId: objectId })
      : await new (await import('../../services/retrieval/CompanyReadGatewayService')).CompanyReadGatewayService(db)
          .detail({ tenantId, companyId: objectId })
    if (result.status !== 'success') return `The selected ${objectType} is not readable in this workspace.`
    const ref = await db.selectFrom('object_ref').select('id')
      .where('tenant_id', '=', tenantId).where('object_type', '=', objectType)
      .where('object_id', '=', objectId).executeTakeFirst()
    if (ref) {
      const { createSemanticSourceAdmissionService } = await import('../../services/semantic-memory/admission/SemanticSourceAdmissionService')
      const admission = await createSemanticSourceAdmissionService(db).read({ tenantId, objectRefId: ref.id })
      if (!admission?.admitted) return `The selected ${objectType} is not available to this workspace AI context.`
    }
  }
}
