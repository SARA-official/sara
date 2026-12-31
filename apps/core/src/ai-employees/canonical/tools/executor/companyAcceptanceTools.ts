import { randomUUID } from 'node:crypto'

import type { RequestActorContext } from '../../../../services/logging/types'
import { OperationError } from '../../../../utils/errors'
import {
  executionError,
  notFoundError,
  occError,
  policyDeniedError,
  validationError,
} from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

const COMPANY_ACCEPTANCE_LIST_TOOL = 'company_acceptance_list'
const COMPANY_ACCEPTANCE_DECIDE_TOOL = 'company_acceptance_decide'
const COMPANY_ACCEPTANCE_REVOKE_DECISION_TOOL = 'company_acceptance_revoke_decision'
const COMPANY_ACCEPTANCE_ADD_EVIDENCE_TOOL = 'company_acceptance_add_evidence'
const COMPANY_ACCEPTANCE_REVOKE_EVIDENCE_TOOL = 'company_acceptance_revoke_evidence'

interface CompanyAcceptanceListPayload {
  company_id: string
  page: number
  page_size: number
}

interface CompanyAcceptanceDecisionPayload {
  company_id: string
  subject_type: 'task' | 'deliverable'
  subject_id: string
  decision: 'accepted' | 'rejected'
  reason?: string | null
  accepted_contact_id?: string | null
}

interface CompanyAcceptanceRevokeDecisionPayload {
  company_id: string
  decision_id: string
  reason?: string | null
}

interface CompanyAcceptanceAddEvidencePayload {
  company_id: string
  decision_id: string
  evidence_type: 'text' | 'email' | 'asset' | 'note'
  text_value?: string | null
  source_id?: string | null
}

interface CompanyAcceptanceRevokeEvidencePayload {
  company_id: string
  evidence_id: string
  reason?: string | null
}

function canonicalAcceptanceActor(ctx: CanonicalAgentExecutorContext): RequestActorContext {
  const { input } = ctx
  return {
    traceId: randomUUID(),
    source: 'canonical-agent',
    actorType: 'ai_employee',
    actorId: input.agentId,
    tenantId: input.tenantId,
    principalUserId: input.userId ?? null,
  }
}

function safeAcceptanceFailure(error: unknown): string {
  if (error instanceof OperationError) {
    switch (error.code) {
      case 'NOT_FOUND':
        return notFoundError('Company acceptance subject or record was not found.')
      case 'FORBIDDEN':
        return policyDeniedError('This Company acceptance action is not authorized.')
      case 'ACCEPTANCE_PRODUCER_UNKNOWN':
        return executionError(
          'Acceptance is unavailable because delivery producer provenance could not be verified.',
          { acceptance_error_code: 'ACCEPTANCE_PRODUCER_UNKNOWN' },
          undefined,
          { runtimeRetryable: false, plannerRetryable: false }
        )
      case 'ACCEPTANCE_DECISION_STALE':
        return occError(
          'This acceptance decision is no longer current. Refresh the Company acceptance list before retrying.'
        )
      case 'ACCEPTANCE_REVOKED':
        return occError(
          'Evidence cannot be added to a revoked acceptance decision. Refresh the Company acceptance list.'
        )
      case 'EVIDENCE_REVOKED':
        return occError(
          'This acceptance evidence is already revoked. Refresh the Company acceptance list.'
        )
      case 'EVIDENCE_UNAVAILABLE':
        return notFoundError('The evidence source is not available to the authenticated principal.')
      case 'INVALID_ACCEPTANCE_CONTACT':
        return validationError(
          'A client contact can be recorded only for acceptance and must be a current contact of this Company.'
        )
      default:
        break
    }
  }

  // Service/database messages, params, and stacks are not safe model-facing diagnostics.
  return executionError(
    'The Company acceptance outcome could not be confirmed. Refresh the acceptance record before attempting another action.',
    { acceptance_outcome: 'unknown' },
    undefined,
    { runtimeRetryable: false, plannerRetryable: false }
  )
}

/** Canonical adapter for the existing Company-owned delivery acceptance service. */
export async function executeCanonicalAgentCompanyAcceptanceTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  const toolName = String(input.toolName)
  if (
    toolName !== COMPANY_ACCEPTANCE_LIST_TOOL &&
    toolName !== COMPANY_ACCEPTANCE_DECIDE_TOOL &&
    toolName !== COMPANY_ACCEPTANCE_REVOKE_DECISION_TOOL &&
    toolName !== COMPANY_ACCEPTANCE_ADD_EVIDENCE_TOOL &&
    toolName !== COMPANY_ACCEPTANCE_REVOKE_EVIDENCE_TOOL
  ) {
    return null
  }

  const actor = canonicalAcceptanceActor(ctx)
  const payload = parsed.data as Record<string, unknown>

  try {
    const { DeliveryAcceptanceService } =
      await import('../../../../services/DeliveryAcceptanceService')
    const service = new DeliveryAcceptanceService(ctx.db)
    let result: unknown
    switch (toolName) {
      case COMPANY_ACCEPTANCE_LIST_TOOL: {
        const list = payload as unknown as CompanyAcceptanceListPayload
        result = await service.list({
          tenantId: input.tenantId,
          companyId: list.company_id,
          page: list.page,
          pageSize: list.page_size,
          actor,
        })
        break
      }
      case COMPANY_ACCEPTANCE_DECIDE_TOOL: {
        const decision = payload as unknown as CompanyAcceptanceDecisionPayload
        result = await service.decide({
          tenantId: input.tenantId,
          companyId: decision.company_id,
          subjectType: decision.subject_type,
          subjectId: decision.subject_id,
          decision: decision.decision,
          reason: decision.reason,
          acceptedContactId: decision.accepted_contact_id,
          actor,
        })
        break
      }
      case COMPANY_ACCEPTANCE_REVOKE_DECISION_TOOL: {
        const revoke = payload as unknown as CompanyAcceptanceRevokeDecisionPayload
        result = await service.revoke({
          tenantId: input.tenantId,
          companyId: revoke.company_id,
          decisionId: revoke.decision_id,
          reason: revoke.reason,
          actor,
        })
        break
      }
      case COMPANY_ACCEPTANCE_ADD_EVIDENCE_TOOL: {
        const evidence = payload as unknown as CompanyAcceptanceAddEvidencePayload
        result = await service.addEvidence({
          tenantId: input.tenantId,
          companyId: evidence.company_id,
          decisionId: evidence.decision_id,
          evidenceType: evidence.evidence_type,
          textValue: evidence.text_value,
          sourceId: evidence.source_id,
          actor,
        })
        break
      }
      case COMPANY_ACCEPTANCE_REVOKE_EVIDENCE_TOOL: {
        const revoke = payload as unknown as CompanyAcceptanceRevokeEvidencePayload
        result = await service.revokeEvidence({
          tenantId: input.tenantId,
          companyId: revoke.company_id,
          evidenceId: revoke.evidence_id,
          reason: revoke.reason,
          actor,
        })
        break
      }
    }

    const serialized = JSON.stringify(result, null, 2)
    return serialized ?? safeAcceptanceFailure(undefined)
  } catch (error) {
    return safeAcceptanceFailure(error)
  }
}
