import { listResearchContactFindingDetailsPage, agentSessionScope } from '../../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { autoContactCreator } from './AutoContactCreator'
import { readStoredResearchContactObservations, type StoredResearchContactObservation } from './ResearchContactObservation'
import { TenantAccessService } from '../../TenantAccessService'
import { ContactRelationWriteService } from '../relations/ContactRelationWriteService'
import { attachResearchContactKnowledge, type ResearchKnowledgeReceipt } from './ResearchContactKnowledge'
import type { AutoContactExternalSource } from './AutoContactSourcePolicy'

export interface ResearchAutoContactReceipt {
  kind: 'person' | 'company'
  objectId: string | null
  status: string
  sourceRef: string
  reason?: string
  knowledge?: ResearchKnowledgeReceipt
}

/** Runs after the existing research-finding transaction released its worker lease lock. */
export async function capturePersistedResearchContacts(db: Kysely<Database>, input: {
  tenantId: string; runId: string; findingKeys: string[]
}): Promise<ResearchAutoContactReceipt[]> {
  if (!input.findingKeys.length) return []
  const rows: { id: string; user_id: string | null; agent_id: string | null; metadata_json: Record<string, unknown> }[] = []
  let after: string | null = null
  do {
    const page = await listResearchContactFindingDetailsPage(agentSessionScope(input.tenantId, db), input.runId, input.findingKeys, { after })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  const receipts: ResearchAutoContactReceipt[] = []
  for (const row of rows) {
    if (!row.user_id) continue
    const observations = readStoredResearchContactObservations(row.metadata_json.crm_entities)
    const findingReceipts: ResearchAutoContactReceipt[] = []
    for (const observation of observations) {
      const source: AutoContactExternalSource = { kind: 'research', id: row.id,
        runId: input.runId, sourceRef: observation.source_ref, sourceUrl: observation.source_url, sourceVersion: observation.source_version }
      try {
        const captured = await captureResearchObservation(db, {
          tenantId: input.tenantId, userId: row.user_id, agentId: row.agent_id, source, observation,
        })
        for (const receipt of captured) {
          if (receipt.objectId && ['created', 'matched'].includes(receipt.status)) {
            try { receipt.knowledge = await attachResearchContactKnowledge(db, {
              tenantId: input.tenantId, userId: row.user_id, source, observation,
              objectType: receipt.kind === 'person' ? 'contact' : 'company', objectId: receipt.objectId,
            }) } catch (error) { receipt.knowledge = { status: 'error', unitId: null,
              reason: error instanceof Error ? error.name : 'UnknownError' } }
          }
        }
        findingReceipts.push(...captured)
      } catch (error) {
        findingReceipts.push({ kind: observation.kind, objectId: null, status: 'failed',
          sourceRef: observation.source_ref, reason: error instanceof Error ? error.name : 'UnknownError' })
      }
    }
    if (observations.length) await sql`
      UPDATE public.evidence_research_finding
      SET metadata_json=jsonb_set(metadata_json,'{crm_capture}',${JSON.stringify(findingReceipts)}::jsonb)
      WHERE tenant_id=${input.tenantId}::uuid AND run_id=${input.runId}::uuid AND id=${row.id}::uuid
        AND metadata_json->'crm_entities'=${JSON.stringify(row.metadata_json.crm_entities)}::jsonb
    `.execute(db)
    receipts.push(...findingReceipts)
  }
  return receipts
}

/** The semantic evaluator selected fields; this adapter only binds their verified source. */
export async function captureResearchObservation(db: Kysely<Database>, input: {
  tenantId: string; userId: string; agentId?: string | null; source: AutoContactExternalSource;
  observation: StoredResearchContactObservation
}): Promise<ResearchAutoContactReceipt[]> {
  const { observation: entity, source, tenantId, userId } = input
  let companyId: string | null = null
  const receipts: ResearchAutoContactReceipt[] = []
  if (entity.kind === 'company' || (entity.company_name && entity.company_website)) {
    const result = await autoContactCreator.createCompany({ tenantId, userId, agentId: input.agentId ?? null, source,
      name: entity.kind === 'company' ? entity.name : entity.company_name!,
      website: entity.kind === 'company' ? entity.website : entity.company_website!,
      industry: entity.industry, size: entity.size,
      contacts: { ...(entity.kind === 'company' && entity.email ? { email: entity.email } : {}),
        ...(entity.kind === 'company' && entity.phone ? { phone: entity.phone } : {}),
        ...(entity.kind === 'company' && entity.mobile ? { mobile: entity.mobile } : {}),
        ...(entity.kind === 'company' && entity.address ? { addresses: [entity.address] } : {}) },
      metadata: { research_source_url: source.sourceUrl },
    })
    companyId = result.companyId
    receipts.push({ kind: 'company', objectId: result.companyId, status: result.status,
      sourceRef: entity.source_ref, ...('reason' in result ? { reason: result.reason } : {}) })
  }
  if (entity.kind === 'person') {
    const result = await autoContactCreator.create({ tenantId, userId, agentId: input.agentId ?? null, source,
      firstName: entity.first_name, lastName: entity.last_name,
      titleBefore: entity.title_before, titleAfter: entity.title_after,
      email: entity.email, linkedinUrl: entity.linkedin_url, website: entity.website,
      phone: entity.phone, mobile: entity.mobile, address: entity.address, role: entity.role, companyName: entity.company_name,
    })
    receipts.push({ kind: 'person', objectId: result.contactId, status: result.status,
      sourceRef: entity.source_ref, ...('reason' in result ? { reason: result.reason } : {}) })
    if (result.contactId && companyId) {
      const membership = (await new TenantAccessService({ db }).listMemberships(userId))
        .find(item => item.tenant_id === tenantId)
      // Add only a secondary source-backed relationship; never replace an existing primary.
      try { await new ContactRelationWriteService(db).ensureCompanyForPrincipal({ tenantId,
        principalId: userId, tenantRole: membership?.role ?? null,
        actorContext: { actorType: 'system', actorId: userId, principalUserId: userId,
          traceId: source.runId ?? randomUUID(), source: 'contacts.auto-create:research', tenantId },
      }, result.contactId, { company_id: companyId, role: entity.role, is_primary: false })
      } catch (error) {
        receipts.push({ kind: 'person', objectId: result.contactId, status: 'relationship_not_added',
          sourceRef: entity.source_ref, reason: error instanceof Error ? error.name : 'UnknownError' })
      }
    }
  }
  return receipts
}
