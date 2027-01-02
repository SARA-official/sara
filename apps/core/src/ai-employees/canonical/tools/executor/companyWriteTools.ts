import { createHash, randomUUID } from 'node:crypto'

import { coreEngine } from '../../../../coreengine'
import { findObjectRefId } from '../../../../db/repositories/objectRef'
import { normalizeChannel } from '../../../../services/contacts/channels/normalize'
import { createSemanticSourceAdmissionService } from '../../../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { companyProfileOf, type CompanyProfileChange } from '../../../../records/company/fields'
import { createdCompany, notStored, storedCompany } from '../../../../records/company/receipt'
import { TenantAccessError, tenantAccessService } from '../../../../services/TenantAccessService'
import {
  getContactRelationWriteService,
  type ContactRelationPrincipalContext,
} from '../../../../services/contacts/relations/ContactRelationWriteService'
import type { RequestActorContext } from '../../../../services/logging/types'
import { executionError, notFoundError, policyDeniedError, validationError } from './errors'
import { isRead } from './recordChangeReferences'
import { carryingSeen } from './writeVersions'
import type { CanonicalAgentExecutorContext } from './shared'

const COMPANY_CREATE_TOOL = 'company_create'
const COMPANY_UPDATE_TOOL = 'company_update'
const COMPANY_RESTORE_TOOL = 'company_restore'
const COMPANY_RESTORE_UNCONFIRMED_MESSAGE =
  'The Company restore result could not be confirmed. Refresh the workspace record before retrying.'

interface CompanyCreatePayload extends CompanyProfileChange {
  name: string
  website?: string | null
  domain?: string | null
  industry?: string | null
  size?: string | null
  vat_id?: string | null
  services?: string[]
  source_refs?: { ref: string; run_id: string; step_id: string }[]
  contact_id?: string
}

interface CompanyUpdatePayload extends CompanyProfileChange {
  company_id: string
  name?: string
  website?: string | null
  domain?: string | null
  industry?: string | null
  size?: string | null
  vat_id?: string | null
  services?: string[]
  source_refs?: { ref: string; run_id: string; step_id: string }[]
  contact_id?: string
}

interface CompanyRestorePayload {
  company_id: string
  contact_id?: never
}

type CompanyWritePayload = CompanyCreatePayload | CompanyUpdatePayload | CompanyRestorePayload

function normalizeWebsite(
  website: string | null | undefined,
  domain?: string | null
): string | null {
  const value = website?.trim() || domain?.trim() || null
  if (!value) return null
  return /^https?:\/\//i.test(value) ? value : `https://${value}`
}

function normalizePayload(toolName: string, payload: CompanyWritePayload): Record<string, unknown> {
  if (toolName === COMPANY_CREATE_TOOL) {
    const create = payload as CompanyCreatePayload
    return {
      name: create.name,
      website: normalizeWebsite(create.website, create.domain),
      industry: create.industry ?? null,
      size: create.size ?? null,
      ...(create.vat_id !== undefined ? { vat_id: create.vat_id } : {}),
      ...(create.services !== undefined ? { services: create.services } : {}),
      ...(create.source_refs !== undefined ? { source_refs: create.source_refs } : {}),
      ...(companyProfileOf(create) ? { profile: companyProfileOf(create) } : {}),
    }
  }

  if (toolName === COMPANY_RESTORE_TOOL) {
    return { company_id: (payload as CompanyRestorePayload).company_id }
  }

  const update = payload as CompanyUpdatePayload
  const normalized: Record<string, unknown> = { company_id: update.company_id }
  if ('name' in update) normalized.name = update.name
  if ('website' in update || 'domain' in update) {
    normalized.website = normalizeWebsite(update.website, update.domain)
  }
  if ('industry' in update) normalized.industry = update.industry
  if ('size' in update) normalized.size = update.size
  if ('vat_id' in update) normalized.vat_id = update.vat_id
  if ('services' in update) normalized.services = update.services
  if ('source_refs' in update) normalized.source_refs = update.source_refs
  if (companyProfileOf(update)) normalized.profile = companyProfileOf(update)
  return normalized
}

/** Exact identity comparison only: URL canonicalization and the existing company route host. */
function companyIdentityMatches(company: { name?: unknown; website?: unknown }, payload: CompanyWritePayload): boolean {
  const name = (value: unknown) => typeof value === 'string'
    ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ') : null
  const website = (value: unknown) => typeof value === 'string'
    ? normalizeChannel('url', normalizeWebsite(value) ?? '') : null
  const domain = (value: string | null) => {
    if (!value) return null
    try { return new URL(value).hostname.toLowerCase().replace(/^www\./u, '') } catch { return null }
  }
  const requested = payload as CompanyCreatePayload | CompanyUpdatePayload
  const requestedName = name(requested.name)
  const requestedWebsite = website(normalizeWebsite(requested.website, requested.domain))
  const actualWebsite = website(company.website)
  return Boolean((requestedName && name(company.name) === requestedName) ||
    (requestedWebsite && actualWebsite && (requestedWebsite === actualWebsite ||
      domain(requestedWebsite) === domain(actualWebsite))))
}

async function companyAvailableToAi(ctx: CanonicalAgentExecutorContext, companyId: string): Promise<boolean> {
  const ref = await findObjectRefId(ctx.db, ctx.input.tenantId, 'company', companyId)
  if (!ref) return true // Existing unregistered CRM records retain their canonical policy default.
  return Boolean((await createSemanticSourceAdmissionService(ctx.db).read({
    tenantId: ctx.input.tenantId, objectRefId: ref.id,
  }))?.admitted)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function safeCompanyRestoreFailure(result: {
  errors?: readonly { code?: unknown; details?: unknown }[]
}): string {
  const wrappedError = result.errors?.find((error) => error.code === 'EXECUTION_ERROR')
  const details = asRecord(wrappedError?.details)
  const causeName = typeof details?.name === 'string' ? details.name : null
  const causeCode = typeof details?.code === 'string' ? details.code : null

  if (causeName !== 'OperationError' && causeName !== 'NotFoundError') {
    return executionError(COMPANY_RESTORE_UNCONFIRMED_MESSAGE)
  }

  if (causeCode === 'NOT_FOUND') {
    return notFoundError('Company not found in this workspace Trash.')
  }

  if (causeCode === 'COMPANY_RESTORE_EXPIRED') {
    return executionError(
      'The Company restore period has expired. This record cannot be restored.',
      { company_restore_error_code: 'COMPANY_RESTORE_EXPIRED' }
    )
  }

  if (causeCode === 'COMPANY_NAME_EXISTS') {
    const params = asRecord(details?.params)
    const existingCompanyId = params?.existing_company_id
    const hasSafeExistingCompanyId =
      typeof existingCompanyId === 'string' &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(existingCompanyId)

    return executionError('A Company with this name is already active in the workspace.', {
      company_restore_error_code: 'COMPANY_NAME_EXISTS',
      ...(hasSafeExistingCompanyId ? { existing_company_ref: `company:${existingCompanyId}` } : {}),
    })
  }

  // CoreEngine details may contain raw database/provider errors. Never relay them to the model.
  return executionError(COMPANY_RESTORE_UNCONFIRMED_MESSAGE)
}

/** Retries of one durable chat step reuse the same CoreEngine operation identity. */
export function canonicalCompanyWriteIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  toolName: string,
  payload: CompanyWritePayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId?.trim() || runtime?.toolCallId?.trim() || null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity) return null

  return createHash('sha256')
    .update(
      JSON.stringify({
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        tenant_id: input.tenantId,
        requesting_user_id: input.userId ?? null,
        hat_id: runtime.activeHatId ?? null,
        tool_name: toolName,
        payload: normalizePayload(toolName, payload),
        contact_id: payload.contact_id ?? null,
      })
    )
    .digest('hex')
}

async function hasActiveTenantMembership(
  input: CanonicalAgentExecutorContext['input']
): Promise<{ tenantRole: string } | null> {
  if (!input.userId) return null

  let access: Awaited<ReturnType<typeof tenantAccessService.resolveTenantContext>>
  try {
    access = await tenantAccessService.resolveTenantContext({
      userId: input.userId,
      requestedTenantId: input.tenantId,
    })
  } catch (error) {
    if (error instanceof TenantAccessError) return null
    throw error
  }

  return access.tenantId === input.tenantId && typeof access.tenantRole === 'string'
    ? { tenantRole: access.tenantRole }
    : null
}

function contactRelationPrincipal(
  input: CanonicalAgentExecutorContext['input'],
  tenantRole: string
): ContactRelationPrincipalContext {
  const principalId = input.userId
  if (!principalId) throw new Error('Authenticated workspace user is required for contact linking.')

  const traceId = randomUUID()
  const actorContext: RequestActorContext = {
    traceId,
    source: 'canonical-agent',
    actorType: 'user',
    actorId: principalId,
    tenantId: input.tenantId,
  }
  return { tenantId: input.tenantId, principalId, tenantRole, actorContext }
}

export async function executeCanonicalAgentCompanyWriteTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  const toolName = String(input.toolName)
  if (
    toolName !== COMPANY_CREATE_TOOL &&
    toolName !== COMPANY_UPDATE_TOOL &&
    toolName !== COMPANY_RESTORE_TOOL
  ) {
    return null
  }

  if (!input.userId) {
    return policyDeniedError('Company writes require the authenticated workspace user.')
  }

  const payload = parsed.data as CompanyWritePayload
  const idempotencyKey = canonicalCompanyWriteIdempotencyKey(input, toolName, payload)
  if (!idempotencyKey) {
    return validationError(
      'Company writes require durable session, run, and step identity for idempotency.'
    )
  }

  let membership: { tenantRole: string } | null
  try {
    membership = await hasActiveTenantMembership(input)
  } catch {
    return executionError(
      'Could not verify active workspace membership; no Company change was attempted.',
      { authority_check: 'tenant_membership_unavailable' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }
  if (!membership) {
    return policyDeniedError('Company writes require authenticated access to the active tenant.')
  }

  const operation =
    toolName === COMPANY_CREATE_TOOL
      ? 'create'
      : toolName === COMPANY_RESTORE_TOOL
        ? 'restore'
        : 'update'
  const hasCompanyChanges =
    operation !== 'update' ||
    ['name', 'website', 'domain', 'industry', 'size', 'vat_id', 'services', 'source_refs'].some((field) => Object.hasOwn(payload, field)) ||
    companyProfileOf(payload) !== undefined
  if (operation === 'update' && !hasCompanyChanges && !payload.contact_id) {
    return validationError('Provide at least one Company field to update or a contact_id to link.')
  }
  if (payload.contact_id && membership.tenantRole !== 'admin' && membership.tenantRole !== 'user') {
    return policyDeniedError(
      'Linking a CRM contact requires a user or admin role in this workspace.'
    )
  }

  // The generic record contract reuses existing CRM identity before requesting a write.
  // Native internal callers retain their previous CoreEngine behavior.
  if (input.runtime?.dataChangeContract && operation !== 'restore') {
    if (membership.tenantRole !== 'admin' && membership.tenantRole !== 'user')
      return policyDeniedError('Company changes require a user or admin role in this workspace.')
    try {
      const { companyService } = await import('../../../../services/CompanyService')
      const companies = await companyService.list(input.tenantId, 'all')
      const targetId = operation === 'update' ? (payload as CompanyUpdatePayload).company_id : null
      if (targetId && (!companies.some(company => company.id === targetId) || !await companyAvailableToAi(ctx, targetId)))
        return policyDeniedError('The selected Company is unavailable in this workspace AI context; no change was attempted.')
      const matches = companies.filter(company => company.id !== targetId && companyIdentityMatches(company, payload))
      if (operation === 'create' && matches.length === 1) {
        const existing = matches[0]!
        if (!await companyAvailableToAi(ctx, existing.id))
          return policyDeniedError('The matching Company is unavailable in this workspace AI context; no change was attempted.')
        const missing = notStored(payload)
        return JSON.stringify({ status: 'existing_company', outcome: 'executed_no_effect',
          company_id: existing.id, record_ref: `company:${existing.id}`,
          ...(missing.length ? { not_stored: missing,
            how_to_store_them: 'Change this company with data.change and these fields.' } : {}),
          ...(payload.contact_id ? { link_not_applied: true,
            reason: 'Company reused without changes. Use the existing data.change contact_company operation to add the requested contact link.' } : {}) })
      }
      if (matches.length) return validationError(operation === 'create'
        ? 'Company identity matches multiple existing records. Read and select the exact existing Company; no Company was created.'
        : 'Another Company already has this exact name, domain or website. Read the existing records before changing identity; no Company was changed.')
    } catch {
      return executionError('Could not verify Company identity and source policy; no Company change was attempted.',
        { authority_check: 'company_identity_unavailable' }, undefined,
        { runtimeRetryable: true, plannerRetryable: false })
    }
  }

  let stored: Record<string, unknown> | undefined
  let companyId =
    operation === 'create'
      ? null
      : (payload as CompanyUpdatePayload | CompanyRestorePayload).company_id
  if (hasCompanyChanges) {
    const traceId = randomUUID()
    let result: Awaited<ReturnType<typeof coreEngine.execute>>
    try {
      result = await coreEngine.execute(
        {
          source: 'chat',
          lane: 'execution',
          tenant_id: input.tenantId,
          actor: { type: 'agent', id: input.agentId },
          principal_type: 'agent',
          principal_id: input.agentId,
          active_hat_id: input.runtime?.activeHatId ?? null,
          idempotency_key: idempotencyKey,
          raw_intent: {
            intent: `company.${operation}`,
            payload: normalizePayload(toolName, payload),
          },
        },
        {
          traceId,
          authenticatedTenantId: input.tenantId,
          authenticatedUserId: input.userId,
          actorContext: {
            traceId,
            source: 'canonical-agent',
            requestId: null,
            actorType: 'ai_employee',
            actorId: input.agentId,
            principalUserId: input.userId,
            tenantId: input.tenantId,
          } as any,
        }
      )
    } catch (error) {
      if (operation === 'restore') {
        return executionError(COMPANY_RESTORE_UNCONFIRMED_MESSAGE)
      }
      throw error
    }

    const companyResult = (Array.isArray(result.data) ? result.data : []).find(
      (item: any) => item && typeof item === 'object' && item.type === `company.${operation}.result`
    ) as { company?: { id?: unknown } } | undefined
    const resultCompanyId = companyResult?.company?.id
    if (result.status !== 'success' || result.execution?.status === 'error') {
      if (operation === 'restore') return safeCompanyRestoreFailure(result)
      return executionError(
        result.errors?.[0]?.message ||
          (result.status === 'success'
            ? `Company ${operation} completed without returning the company ID.`
            : `Company ${operation} failed.`)
      )
    }

    if (typeof resultCompanyId !== 'string' || resultCompanyId.length === 0) {
      return executionError(
        operation === 'restore'
          ? COMPANY_RESTORE_UNCONFIRMED_MESSAGE
          : `Company ${operation} completed without returning the company ID.`
      )
    }

    companyId = resultCompanyId
    const row = companyResult!.company as Record<string, unknown>
    if (operation === 'create') stored = await createdCompany(ctx.db, input.tenantId, row, payload)
    // Addresses and the like are no columns that the old and new values of a change could name.
    else if (operation === 'update' && input.runtime?.dataChangeContract) stored = await storedCompany(ctx.db, input.tenantId, row).catch(() => undefined)
  }

  if (!companyId) return executionError('Company write has no company ID for the contact link.')

  let contactLink: { id: string; company_id: string } | null = null
  if (payload.contact_id) {
    try {
      const link = await carryingSeen(input, ctx.db, 'contact', payload.contact_id, isRead,
        () => getContactRelationWriteService().ensureCompanyForPrincipal(
          contactRelationPrincipal(input, membership.tenantRole),
          payload.contact_id!,
          { company_id: companyId! }
        ))
      contactLink = { id: link.id, company_id: link.company_id }
    } catch (error) {
      const linkOnly = !hasCompanyChanges
      return executionError(
        linkOnly
          ? `Could not link contact ${payload.contact_id} to company ${companyId}. Verify both records in this workspace and retry the link; no Company fields were changed.`
          : `Company ${companyId} was ${operation === 'create' ? 'created' : 'updated'}, but linking contact ${payload.contact_id} failed. Retry this same tool step; do not create another Company.`,
        {
          outcome: linkOnly ? 'company_contact_link_failed' : 'company_saved_contact_link_failed',
          company_ref: `company:${companyId}`,
          ...(hasCompanyChanges ? {committed_fields:Object.fromEntries(Object.entries(payload).filter(([key,value])=>key!=='company_id'&&key!=='contact_id'&&value!==undefined))} : {}),
          contact_ref: `contact:${payload.contact_id}`,
          failure_code:
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'COMPANY_CONTACT_LINK_FAILED',
        },
        undefined,
        { runtimeRetryable: true, plannerRetryable: true }
      )
    }
  }

  return JSON.stringify(
    {
      status:
        operation === 'create'
          ? 'created'
          : operation === 'restore'
            ? 'restored'
            : hasCompanyChanges
              ? 'updated'
              : 'linked',
      company_id: companyId,
      record_ref: `company:${companyId}`,
      ...stored,
      ...(contactLink
        ? {
            contact_link: {
              id: contactLink.id,
              company_id: contactLink.company_id,
              contact_id: payload.contact_id,
            },
          }
        : {}),
    },
    null,
    2
  )
}
