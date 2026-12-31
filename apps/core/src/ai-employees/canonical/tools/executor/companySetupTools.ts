import { createHash, randomUUID } from 'node:crypto'

import { coreEngine } from '../../../../coreengine'
import {
  companySetupToolFindingSchema,
  type CompanySetupFindingInput,
  type CompanySetupToolFinding,
  type CompanySetupToolSubmission,
} from '../../../../coreengine/companySetupFindingSchema'
import type { CompanySetupTaskContext as CoreCompanySetupTaskContext } from '../../../../coreengine/types'
import { OperationError } from '../../../../utils/errors'
import { resolveCompanySetupTaskContext } from './companySetupReadContext'
import { executionError, notFoundError, policyDeniedError, validationError } from './errors'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const COMPANY_SETUP_APPLY_FINDINGS_TOOL = 'company_setup_apply_findings'

type CompanySetupApplyFindingsPayload = CompanySetupToolSubmission

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Retries of one durable Task tool step reuse the same CoreEngine mutation identity. */
export function canonicalCompanySetupApplyFindingsIdempotencyKey(
  input: CanonicalAgentExecutorInput,
  task: CoreCompanySetupTaskContext,
  findings: readonly CompanySetupFindingInput[],
  finalSubmission: boolean
): string | null {
  const runtime = input.runtime
  const stepId = runtime?.stepId?.trim()
  if (!runtime?.sessionId?.trim() || !runtime.runId?.trim() || !stepId) return null

  return createHash('sha256')
    .update(
      stableJson({
        operation: COMPANY_SETUP_APPLY_FINDINGS_TOOL,
        tenant_id: input.tenantId,
        agent_id: input.agentId,
        task_id: task.taskId,
        company_id: task.companyId,
        creator_user_id: task.creatorUserId,
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepId,
        findings,
        final_submission: finalSubmission,
      })
    )
    .digest('hex')
}

function isExpectedSetupAuthority(
  task: CoreCompanySetupTaskContext,
  ctx: CanonicalAgentExecutorContext
) {
  const runtime = ctx.input.runtime
  return Boolean(
    runtime &&
    task.taskId &&
    task.companyId &&
    task.creatorUserId &&
    task.sessionId === runtime.sessionId &&
    task.runId === runtime.runId &&
    task.actorContext.actorType === 'ai_employee' &&
    task.actorContext.actorId === ctx.input.agentId &&
    task.actorContext.tenantId === ctx.input.tenantId
  )
}

function resolverFailure(error: unknown): string {
  if (error instanceof OperationError) {
    if (error.code === 'FORBIDDEN' || error.code === 'POLICY_VIOLATION') {
      return policyDeniedError('The active Company Setup Task could not be authorized.')
    }
    if (error.code === 'NOT_FOUND') {
      return notFoundError('The active Company Setup Task is not available.')
    }
    if (error.code === 'VALIDATION_ERROR') {
      return validationError('The active Company Setup Task context is invalid.')
    }
  }
  return executionError(
    'The active Company Setup Task could not be verified; no findings were applied.',
    { authority_check: 'company_setup_task_unavailable' },
    undefined,
    { runtimeRetryable: true, plannerRetryable: false }
  )
}

/** Service refusals that roll the whole submission back and that the agent can correct itself. */
const CORRECTABLE_NOT_APPLIED: Record<string, string> = {
  COMPANY_SETUP_SOURCE_OBSERVATION_REQUIRED:
    'Nothing was applied: this run has no recorded website read yet. Use web_search or web_page_read first, then submit again.',
  COMPANY_SETUP_SOURCES_NOT_TERMINAL:
    'Nothing was applied: a selected source has not been read to its end yet. Finish reading it, then submit again.',
  COMPANY_SETUP_FINAL_SUBMISSION_REQUIRED:
    'Nothing was applied: an intermediate submission needs at least one finding. Send an empty findings array only with final_submission=true.',
  COMPANY_SETUP_SOURCE_UNAVAILABLE:
    'Nothing was applied: at least one finding cites a source this run did not read, or a logo image that could not be fetched as a public image. source.url must be exactly a URL returned by web_search or the final_url of a web_page_read in this Task; a logo sourceUrl must be one of the logo_candidates of a page you read. Correct or drop that finding and submit the others again.',
  COMPANY_SETUP_SOURCE_NOT_SELECTED:
    'Nothing was applied: this run reads only the website, so every finding must cite a web source.',
  COMPANY_PROFILE_STALE:
    'Nothing was applied: the Company changed while the findings were being written. Submit the same findings again.',
  COMPANY_LOGO_UPLOAD_FAILED:
    'Nothing was applied: the logo image could not be stored. Submit the other findings again without the logo.',
  VALIDATION_ERROR:
    'Nothing was applied: at least one finding is not valid (an address needs line_1 or locality, a phone needs a number, a logo needs an http(s) image URL). Correct or drop it and submit again.',
}

function coreErrorCode(result: Awaited<ReturnType<typeof coreEngine.execute>>): string | null {
  const first = result.errors[0] as { code?: unknown; details?: unknown } | undefined
  const details = first?.details as { code?: unknown } | null | undefined
  // CoreEngine reports every thrown service error as EXECUTION_ERROR and keeps the service's own
  // error (with its code) in `details`.
  const code = typeof details?.code === 'string' ? details.code : first?.code
  return typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code) ? code : null
}

function coreEngineFailure(result: Awaited<ReturnType<typeof coreEngine.execute>>): string {
  const code = coreErrorCode(result)
  if (code === 'NOT_FOUND')
    return notFoundError('The Company Setup Task or Company is unavailable.')
  if (code === 'FORBIDDEN' || code === 'POLICY_VIOLATION') {
    return policyDeniedError('The Company Setup findings were not authorized.')
  }
  if (code === 'COMPANY_SETUP_RUN_CANCELLED') {
    return executionError(
      'This Company Setup run was cancelled by a person. Nothing was written. Do not call any further tool and do not submit again; end your turn now.',
      { outcome: 'not_applied', core_error_code: code },
      undefined,
      { runtimeRetryable: false, plannerRetryable: false }
    )
  }
  if (code === 'COMPANY_SETUP_SOURCE_POSITION_STALE') {
    return executionError(
      'This Company Setup run is already completed; nothing further can be submitted. End the Task.',
      { outcome: 'not_applied', core_error_code: code },
      undefined,
      { runtimeRetryable: false, plannerRetryable: false }
    )
  }
  if (code && CORRECTABLE_NOT_APPLIED[code]) {
    return executionError(
      CORRECTABLE_NOT_APPLIED[code],
      { outcome: 'not_applied', core_error_code: code },
      undefined,
      { runtimeRetryable: false, plannerRetryable: true }
    )
  }
  return executionError(
    'The Company Setup findings could not be confirmed. Do not submit a new operation until the same Task step is inspected.',
    { outcome: 'unconfirmed', ...(code ? { core_error_code: code } : {}) },
    undefined,
    { runtimeRetryable: false, plannerRetryable: false }
  )
}

type StructuredAddress = Extract<CompanySetupFindingInput, { field: 'address' }>['proposedValue']

/**
 * An address the model sent as one line ("Ring 1a, 3100 St. Pölten, AT") becomes the structured
 * value: a trailing two-letter part is the country, a part that starts with a postal code carries
 * postal code and locality, the first remaining part is the street line.
 */
export function companySetupAddressFromText(text: string): StructuredAddress {
  const parts = text
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
  let countryCode: string | null = null
  if (parts.length > 1 && /^[A-Za-z]{2}$/.test(parts[parts.length - 1]!)) {
    countryCode = parts.pop()!.toUpperCase()
  }
  let postalCode: string | null = null
  let locality: string | null = null
  const postalIndex = parts.findIndex((part) => /^(?:[A-Za-z]{1,2}-)?\d{4,5}\s+\S/.test(part))
  if (postalIndex >= 0) {
    const match = /^(?:[A-Za-z]{1,2}-)?(\d{4,5})\s+(.+)$/.exec(parts[postalIndex]!)!
    postalCode = match[1]!
    locality = match[2]!.trim()
    parts.splice(postalIndex, 1)
  }
  const [line1 = '', ...rest] = parts
  return {
    line_1: line1,
    line_2: rest.length > 0 ? rest.join(', ') : null,
    postal_code: postalCode,
    locality,
    country_code: countryCode,
  }
}

/**
 * The model reports what it found; the values the service compares against are current server
 * state. Read them here so a model never has to guess (or can forge) a fingerprint or asset id.
 */
async function withServerObservedState(
  ctx: CanonicalAgentExecutorContext,
  companyId: string,
  findings: readonly CompanySetupToolFinding[]
): Promise<CompanySetupFindingInput[]> {
  const needsProfile = findings.some((finding) =>
    ['address', 'phone', 'logo'].includes(finding.field)
  )
  let fingerprints: { addresses: string | null; phones: string | null } | null = null
  let logoAssetId: string | null = null
  if (needsProfile) {
    const { companyProfileService } = await import('../../../../services/CompanyProfileService')
    const active = await companyProfileService.getActiveFingerprints(companyId, ctx.input.tenantId)
    fingerprints = { addresses: active.addresses ?? null, phones: active.phones ?? null }
    logoAssetId = active.logo_asset_id ?? null
  }
  return findings.map((finding): CompanySetupFindingInput => {
    if (finding.field === 'address') {
      return {
        field: 'address',
        proposedValue:
          typeof finding.proposedValue === 'string'
            ? companySetupAddressFromText(finding.proposedValue)
            : finding.proposedValue,
        observedCurrentFingerprint: fingerprints?.addresses ?? null,
        confidenceScore: finding.confidenceScore,
        source: finding.source,
      }
    }
    if (finding.field === 'phone') {
      return {
        field: 'phone',
        proposedValue:
          typeof finding.proposedValue === 'string'
            ? { value: finding.proposedValue }
            : finding.proposedValue,
        observedCurrentFingerprint: fingerprints?.phones ?? null,
        confidenceScore: finding.confidenceScore,
        source: finding.source,
      }
    }
    if (finding.field === 'logo') {
      const logo =
        typeof finding.proposedValue === 'string'
          ? { sourceUrl: finding.proposedValue }
          : finding.proposedValue
      return {
        field: 'logo',
        proposedValue: logo,
        observedCurrentAssetId: logoAssetId,
        confidenceScore: finding.confidenceScore,
        // The service binds a logo to the image it actually fetched: source is that image URL.
        source: { kind: 'web', url: logo.sourceUrl },
      }
    }
    return {
      field: finding.field,
      proposedValue: finding.proposedValue,
      observedCurrentValue: null,
      confidenceScore: finding.confidenceScore,
      source: finding.source,
    }
  })
}

export interface DroppedCompanySetupFinding {
  field: string
  reason: string
}

function objectOrJsonText(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (!text.startsWith('{')) return text
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : text
  } catch {
    return text
  }
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Turns what the model sent into usable findings. Every `proposedValue` may be text, an object or
 * an object written as JSON text; a confidence given as a percentage is read as one. A finding
 * that cannot be used is dropped with a reason instead of refusing the whole submission.
 */
export function normalizeCompanySetupToolFindings(raw: CompanySetupToolSubmission['findings']): {
  findings: CompanySetupToolFinding[]
  dropped: DroppedCompanySetupFinding[]
} {
  const findings: CompanySetupToolFinding[] = []
  const dropped: DroppedCompanySetupFinding[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const field = String(item.field ?? '').trim()
    const drop = (reason: string) => dropped.push({ field, reason })
    if (seen.has(field)) {
      drop('A second finding for the same field; only the first one was used.')
      continue
    }
    const value = objectOrJsonText(item.proposedValue)
    const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
    let proposedValue: unknown
    if (field === 'address') {
      proposedValue = record
        ? {
            line_1: textOrNull(record.line_1) ?? '',
            line_2: textOrNull(record.line_2),
            postal_code: textOrNull(record.postal_code),
            locality: textOrNull(record.locality),
            region: textOrNull(record.region),
            country_code: textOrNull(record.country_code),
          }
        : typeof value === 'string' && value
          ? companySetupAddressFromText(value)
          : null
    } else if (field === 'phone') {
      const number = record ? textOrNull(record.value) : textOrNull(value)
      proposedValue = number ? { value: number } : null
    } else if (field === 'logo') {
      const url = record
        ? (textOrNull(record.sourceUrl) ?? textOrNull(record.url))
        : textOrNull(value)
      proposedValue = url ? { sourceUrl: url } : null
    } else {
      proposedValue = record ? textOrNull(record.value) : textOrNull(value)
    }
    if (proposedValue === null) {
      drop('proposedValue is empty or not readable.')
      continue
    }

    const rawConfidence =
      typeof item.confidenceScore === 'string' ? Number(item.confidenceScore) : item.confidenceScore
    const confidence =
      typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
        ? Math.min(1, Math.max(0, rawConfidence > 1 ? rawConfidence / 100 : rawConfidence))
        : null
    if (confidence === null) {
      drop('confidenceScore is missing; send a number between 0 and 1.')
      continue
    }

    const source = objectOrJsonText(item.source)
    const sourceUrl =
      source && typeof source === 'object'
        ? textOrNull((source as Record<string, unknown>).url)
        : textOrNull(source)
    const parsed = companySetupToolFindingSchema.safeParse({
      field,
      proposedValue,
      confidenceScore: confidence,
      ...(sourceUrl ? { source: { kind: 'web', url: sourceUrl } } : {}),
    })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      drop(
        issue
          ? `${issue.path.join('.') || 'finding'}: ${issue.message}`
          : 'The finding is not valid.'
      )
      continue
    }
    seen.add(field)
    findings.push(parsed.data)
  }
  return { findings, dropped }
}

/** Service refusals caused by one finding; the others can still be applied on their own. */
const ISOLATABLE_NOT_APPLIED = new Set([
  'COMPANY_SETUP_SOURCE_UNAVAILABLE',
  'COMPANY_SETUP_SOURCE_NOT_SELECTED',
  'COMPANY_LOGO_UPLOAD_FAILED',
  'COMPANY_PROFILE_STALE',
  'VALIDATION_ERROR',
])

export async function executeCanonicalAgentCompanySetupTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (String(input.toolName) !== COMPANY_SETUP_APPLY_FINDINGS_TOOL) return null

  const payload = parsed.data as CompanySetupApplyFindingsPayload
  let setupTask: Awaited<ReturnType<typeof resolveCompanySetupTaskContext>>
  try {
    setupTask = await resolveCompanySetupTaskContext(ctx)
  } catch (error) {
    return resolverFailure(error)
  }

  if (!setupTask) {
    return policyDeniedError('This tool is available only during an active Company Setup Task.')
  }
  if (!isExpectedSetupAuthority(setupTask, ctx)) {
    return policyDeniedError('The active Company Setup Task does not match this agent run.')
  }
  const task = setupTask

  const normalized = normalizeCompanySetupToolFindings(payload.findings)
  const dropped = [...normalized.dropped]
  if (!payload.final_submission && normalized.findings.length === 0) {
    return validationError(
      dropped.length > 0
        ? `Nothing was applied: no finding was usable (${dropped
            .map((item) => `${item.field}: ${item.reason}`)
            .join(
              ' | '
            )}). Correct them, or end the run with { "findings": [], "final_submission": true }.`
        : 'An intermediate submission needs at least one finding. Send an empty findings array only with final_submission=true.'
    )
  }

  type Submitted =
    | { ok: true; filled: number; suggestions: number }
    | { ok: false; code: string | null; error: string }
  const unconfirmed = (): Submitted => ({
    ok: false,
    code: null,
    error: executionError(
      'The Company Setup findings could not be confirmed. Do not submit a new operation until the same Task step is inspected.',
      { outcome: 'unconfirmed' },
      undefined,
      { runtimeRetryable: false, plannerRetryable: false }
    ),
  })
  const submit = async (
    toolFindings: readonly CompanySetupToolFinding[],
    finalSubmission: boolean
  ): Promise<Submitted> => {
    let findings: CompanySetupFindingInput[]
    try {
      findings = await withServerObservedState(ctx, task.companyId, toolFindings)
    } catch {
      return {
        ok: false,
        code: null,
        error: executionError(
          'The current Company profile could not be read; no findings were applied. Submit again.',
          { outcome: 'not_applied' },
          undefined,
          { runtimeRetryable: true, plannerRetryable: true }
        ),
      }
    }
    // Keyed on the usable findings of this call, not on the server-read state, so a retry of the
    // same step keeps one mutation identity per write.
    const idempotencyKey = canonicalCompanySetupApplyFindingsIdempotencyKey(
      input,
      task,
      toolFindings as unknown as readonly CompanySetupFindingInput[],
      finalSubmission
    )
    if (!idempotencyKey) {
      return {
        ok: false,
        code: null,
        error: validationError(
          'Company Setup findings require durable session, run, and step identity for idempotency.'
        ),
      }
    }
    const traceId = randomUUID()
    const executionTaskContext: CoreCompanySetupTaskContext = {
      ...task,
      actorContext: { ...task.actorContext, traceId },
    }
    let result: Awaited<ReturnType<typeof coreEngine.execute>>
    try {
      result = await coreEngine.execute(
        {
          source: 'agent',
          lane: 'execution',
          tenant_id: input.tenantId,
          actor: { type: 'agent', id: input.agentId },
          principal_type: 'agent',
          principal_id: input.agentId,
          active_hat_id: input.runtime?.activeHatId ?? null,
          idempotency_key: idempotencyKey,
          raw_intent: {
            intent: 'company.setup.apply_findings',
            payload: { findings, final_submission: finalSubmission },
          },
        },
        {
          traceId,
          authenticatedTenantId: input.tenantId,
          authenticatedUserId: executionTaskContext.actorContext.principalUserId ?? undefined,
          actorContext: executionTaskContext.actorContext,
          companySetupTaskContext: executionTaskContext,
        }
      )
    } catch {
      // The deterministic idempotency key remains bound to this exact Task step. Do not mint a
      // new operation identity or automatically replay an outcome CoreEngine could not confirm.
      return unconfirmed()
    }
    if (result.status !== 'success' || result.execution.status !== 'executed') {
      return { ok: false, code: coreErrorCode(result), error: coreEngineFailure(result) }
    }
    const actionResult = result.data?.find((value): value is Record<string, unknown> =>
      Boolean(
        value &&
        typeof value === 'object' &&
        (value as Record<string, unknown>).type === 'company.setup.apply_findings.result'
      )
    )
    if (
      !actionResult ||
      actionResult.final_submission !== finalSubmission ||
      typeof actionResult.filled_fields_total !== 'number' ||
      typeof actionResult.suggestions_created !== 'number'
    ) {
      return unconfirmed()
    }
    return {
      ok: true,
      filled: actionResult.filled_fields_total,
      suggestions: actionResult.suggestions_created,
    }
  }

  let outcome = await submit(normalized.findings, payload.final_submission)
  if (
    !outcome.ok &&
    outcome.code !== null &&
    ISOLATABLE_NOT_APPLIED.has(outcome.code) &&
    normalized.findings.length > 0
  ) {
    // The service rolls a submission back as a whole when one finding is refused (a source the
    // run did not read, a logo that cannot be fetched). Apply the findings one by one instead, so
    // one bad finding costs only itself, then close the run if this was the final submission.
    let suggestions = 0
    let last: Submitted | null = null
    for (const finding of normalized.findings) {
      const single = await submit([finding], false)
      if (single.ok) {
        suggestions += single.suggestions
        last = single
        continue
      }
      if (single.code !== null && ISOLATABLE_NOT_APPLIED.has(single.code)) {
        dropped.push({
          field: finding.field,
          reason: CORRECTABLE_NOT_APPLIED[single.code] ?? single.code,
        })
        continue
      }
      return single.error
    }
    if (payload.final_submission) {
      const closing = await submit([], true)
      if (!closing.ok) return closing.error
      outcome = { ok: true, filled: closing.filled, suggestions: suggestions + closing.suggestions }
    } else if (last) {
      outcome = { ok: true, filled: last.filled, suggestions }
    }
  }
  if (!outcome.ok) return outcome.error

  return JSON.stringify(
    {
      status: payload.final_submission ? 'submitted' : 'applied',
      final_submission: payload.final_submission,
      next: payload.final_submission
        ? 'The Company Setup run is completed. Do not read or submit anything further; end the Task with a one-sentence summary.'
        : 'Applied. Continue reading if fields are still missing, then send exactly one submission with final_submission=true.',
      filled_fields_total: outcome.filled,
      suggestions_created: outcome.suggestions,
      ...(dropped.length > 0 ? { dropped_findings: dropped } : {}),
    },
    null,
    2
  )
}
