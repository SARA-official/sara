import type { CompanyProfileChange } from '../../records/company/fields'
import { companyService, type CompanyStructuredFields } from '../../services/CompanyService'
import type { RequestActorContext } from '../../services/logging/types'
import type { CoreAction } from '../planner/actionSchemas'

export type CompanyWriteAction = Extract<
  CoreAction,
  { type: 'company.create' | 'company.update' | 'company.restore' }
>

function normalizeWebsite(
  website: string | null | undefined,
  domain?: string | null
): string | null {
  const value = website?.trim() || domain?.trim() || null
  if (!value) return null
  return /^https?:\/\//i.test(value) ? value : `https://${value}`
}

/** Adapts a planned CoreEngine company write to the existing audited CompanyService path. */
export async function executeCompanyWriteAction(
  action: CompanyWriteAction,
  tenantId: string,
  actorContext: RequestActorContext,
  authenticatedPrincipalUserId?: string
): Promise<any> {
  const companyActorContext = authenticatedPrincipalUserId
    ? { ...actorContext, principalUserId: authenticatedPrincipalUserId }
    : actorContext

  if (action.type === 'company.create') {
    return companyService.create(
      {
        tenant_id: tenantId,
        name: action.payload.name,
        website: normalizeWebsite(action.payload.website, action.payload.domain),
        industry: action.payload.industry ?? null,
        size: action.payload.size ?? null,
        ...(action.payload.vat_id !== undefined ? { vat_id: action.payload.vat_id } : {}),
        ...(action.payload.services !== undefined ? { services: action.payload.services } : {}),
        ...(action.payload.source_refs !== undefined ? { source_refs: action.payload.source_refs } : {}),
        ...(action.payload.profile ? { profile: action.payload.profile } : {}),
      },
      companyActorContext
    )
  }

  if (action.type === 'company.restore') {
    return companyService.restore(action.payload.company_id, tenantId, actorContext)
  }

  const changes: CompanyStructuredFields & {
    name?: string
    website?: string | null
    industry?: string | null
    size?: string | null
    profile?: CompanyProfileChange
  } = {}
  if (action.payload.name !== undefined) changes.name = action.payload.name
  if ('website' in action.payload || 'domain' in action.payload) {
    changes.website = normalizeWebsite(action.payload.website, action.payload.domain)
  }
  if (action.payload.industry !== undefined) changes.industry = action.payload.industry
  if (action.payload.size !== undefined) changes.size = action.payload.size
  if (action.payload.vat_id !== undefined) changes.vat_id = action.payload.vat_id
  if (action.payload.services !== undefined) changes.services = action.payload.services
  if (action.payload.source_refs !== undefined) changes.source_refs = action.payload.source_refs
  if (action.payload.profile) changes.profile = action.payload.profile

  return companyService.update(action.payload.company_id, tenantId, changes, companyActorContext)
}
