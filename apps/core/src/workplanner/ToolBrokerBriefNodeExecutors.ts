import type { ToolBrokerIntent } from '../toolbroker/types'
import { canonicalJson } from '../toolbroker/capabilities/CapabilityGraphContracts'
import {
  buildToolBrokerSourceSetAuthorization,
  type ToolBrokerEmailSourceScope,
} from '../toolbroker/ToolBrokerStoredSourceAuthorization'
import type {
  WorkPlannerNodeExecutionContext,
  WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import type { WorkPlannerNodeExecutionResult, WorkPlannerNodeType } from './types'

export const TOOL_BROKER_BRIEF_SOURCE_SCHEMA = 'sara.toolbroker.brief-source.v1'
export const TOOL_BROKER_BRIEF_RESULT_SCHEMA = 'sara.toolbroker.brief.v1'

export interface ToolBrokerBriefCoverage {
  status: 'complete_for_request' | 'partial' | 'unknown'
  freshness: 'fresh' | 'stale' | 'unknown'
  returned_count: number
  has_more: boolean | null
  negative_claims_allowed: boolean
  details?: Record<string, string | number | boolean | null>
}

export interface ToolBrokerBriefLimitation {
  code: string
  severity: 'info' | 'warning' | 'blocking'
  message: string
}

export interface ToolBrokerBriefPreview {
  ref: string
  entity: string
  title: string | null
  subtitle: string | null
  occurred_at: string | null
  fields: Record<string, string | number | boolean | null>
  evidence_refs: string[]
}

export interface ToolBrokerBriefSourceReadResult {
  status: 'success' | 'partial' | 'needs_more_context'
  previews: ToolBrokerBriefPreview[]
  evidence_refs: string[]
  coverage: ToolBrokerBriefCoverage
  limitations: ToolBrokerBriefLimitation[]
  next_actions?: string[]
  /** Internal source facts safe for WorkPlanner persistence. Connector credentials remain solely
   * in the nested Tool Broker run and are resolved only at the parent terminal fence. */
  source_scope_facts: ToolBrokerBriefSourceScopeFacts
}

export type ToolBrokerBriefSourceScopeFacts =
  | {
      kind: 'email_scope'
      email_scope: ToolBrokerEmailSourceScope
    }
  | {
      kind: 'connector_broker_run'
      broker_run_id: string
      node_key: string
      attempt: number
    }

export interface ToolBrokerBriefReaderContext {
  tenantId: string
  requestedBy?: string | null
  runId: string
  nodeKey: string
  attempt?: number
  subject: { entity: string; query: string }
  maxPreviewRecords: number
  signal: AbortSignal
  isCancellationRequested: () => Promise<boolean>
}

export interface ToolBrokerBriefEmailReader {
  read(
    input: Record<string, unknown>,
    context: ToolBrokerBriefReaderContext
  ): Promise<ToolBrokerBriefSourceReadResult>
}

export interface ToolBrokerBriefSemanticConnectorReader {
  read(
    intent: ToolBrokerIntent,
    context: ToolBrokerBriefReaderContext
  ): Promise<ToolBrokerBriefSourceReadResult>
}

interface BriefSourceNodeOutput extends Record<string, unknown> {
  schema: typeof TOOL_BROKER_BRIEF_SOURCE_SCHEMA
  source_key: string
  source_kind: 'email_retrieval' | 'semantic_connector_read'
  status: 'success' | 'partial' | 'needs_more_context'
  previews: ToolBrokerBriefPreview[]
  evidence_refs: string[]
  coverage: ToolBrokerBriefCoverage
  limitations: ToolBrokerBriefLimitation[]
  next_actions: string[]
  source_scope_facts?: ToolBrokerBriefSourceScopeFacts
}

type FailedBriefSourceReadResult = Omit<ToolBrokerBriefSourceReadResult, 'source_scope_facts'>

const MAX_REF_LENGTH = 512
const MAX_TEXT_LENGTH = 2_000
const MAX_FIELD_COUNT = 16
const MAX_EVIDENCE_REFS_PER_PREVIEW = 24
const MAX_SOURCE_EVIDENCE_REFS = 96
const MAX_LIMITATIONS = 24
const MAX_NEXT_ACTIONS = 16

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`)
  return value.trim()
}

function boundedText(value: unknown, maximum = MAX_TEXT_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized ? normalized.slice(0, maximum) : null
}

function uniqueStrings(value: unknown, maximum: number, itemMaximum = MAX_REF_LENGTH): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().slice(0, itemMaximum))
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function scalarFields(value: unknown): Record<string, string | number | boolean | null> {
  const entries = Object.entries(record(value))
    .filter(([, item]) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
    .slice(0, MAX_FIELD_COUNT)
    .map(([key, item]) => [
      key.slice(0, 96),
      typeof item === 'string' ? item.slice(0, MAX_TEXT_LENGTH) : item,
    ])
  return Object.fromEntries(entries) as Record<string, string | number | boolean | null>
}

function sanitizePreview(value: ToolBrokerBriefPreview): ToolBrokerBriefPreview | null {
  const ref = boundedText(value.ref, MAX_REF_LENGTH)
  const entity = boundedText(value.entity, 128)
  if (!ref || !entity) return null
  return {
    ref,
    entity,
    title: boundedText(value.title),
    subtitle: boundedText(value.subtitle),
    occurred_at: boundedText(value.occurred_at, 64),
    fields: scalarFields(value.fields),
    evidence_refs: uniqueStrings(
      value.evidence_refs,
      MAX_EVIDENCE_REFS_PER_PREVIEW,
      MAX_REF_LENGTH
    ),
  }
}

function sanitizeCoverage(value: ToolBrokerBriefCoverage, returnedCount: number) {
  const status = ['complete_for_request', 'partial', 'unknown'].includes(value.status)
    ? value.status
    : 'unknown'
  const freshness = ['fresh', 'stale', 'unknown'].includes(value.freshness)
    ? value.freshness
    : 'unknown'
  return {
    status: status as ToolBrokerBriefCoverage['status'],
    freshness: freshness as ToolBrokerBriefCoverage['freshness'],
    returned_count: returnedCount,
    has_more: typeof value.has_more === 'boolean' ? value.has_more : null,
    negative_claims_allowed:
      value.negative_claims_allowed === true && status === 'complete_for_request',
    details: scalarFields(value.details),
  }
}

function sanitizeLimitations(value: unknown): ToolBrokerBriefLimitation[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      const candidate = record(item)
      const code = boundedText(candidate.code, 128)
      const message = boundedText(candidate.message)
      if (!code || !message) return null
      const severity = ['info', 'warning', 'blocking'].includes(String(candidate.severity))
        ? (candidate.severity as ToolBrokerBriefLimitation['severity'])
        : 'warning'
      return { code, severity, message }
    })
    .filter((item): item is ToolBrokerBriefLimitation => item !== null)
    .slice(0, MAX_LIMITATIONS)
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === expected.length && actual.every((key) => expected.includes(key))
}

export function parseToolBrokerBriefSourceScopeFacts(
  value: unknown
): ToolBrokerBriefSourceScopeFacts | null {
  const source = record(value)
  if (source.kind === 'email_scope' && hasExactKeys(source, ['kind', 'email_scope'])) {
    try {
      const exact = buildToolBrokerSourceSetAuthorization({
        emailScopes: [source.email_scope as ToolBrokerEmailSourceScope],
      })
      return { kind: 'email_scope', email_scope: exact.email_scopes[0]! }
    } catch {
      return null
    }
  }
  if (
    source.kind === 'connector_broker_run' &&
    hasExactKeys(source, ['kind', 'broker_run_id', 'node_key', 'attempt']) &&
    typeof source.broker_run_id === 'string' &&
    source.broker_run_id.trim() === source.broker_run_id &&
    source.broker_run_id.length > 0 &&
    typeof source.node_key === 'string' &&
    source.node_key.trim() === source.node_key &&
    source.node_key.length > 0 &&
    Number.isSafeInteger(source.attempt) &&
    (source.attempt as number) >= 1
  ) {
    return source as ToolBrokerBriefSourceScopeFacts
  }
  return null
}

export function parseToolBrokerBriefSourceScopeFactsList(
  value: unknown
): ToolBrokerBriefSourceScopeFacts[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null
  const parsed = value.map(parseToolBrokerBriefSourceScopeFacts)
  if (parsed.some((entry) => entry === null)) return null
  const exact = parsed as ToolBrokerBriefSourceScopeFacts[]
  const keys = exact.map(canonicalJson)
  if (keys.some((key, index) => index > 0 && keys[index - 1]! >= key)) return null
  return exact
}

function sanitizeReadResult(
  sourceKey: string,
  sourceKind: BriefSourceNodeOutput['source_kind'],
  value: ToolBrokerBriefSourceReadResult | FailedBriefSourceReadResult,
  maximum: number,
  sourceFactsRequired = false,
  expectedNodeKey?: string,
  expectedAttempt?: number
): BriefSourceNodeOutput {
  const previews = value.previews
    .map(sanitizePreview)
    .filter((item): item is ToolBrokerBriefPreview => item !== null)
    .slice(0, maximum)
  const status = ['success', 'partial', 'needs_more_context'].includes(value.status)
    ? value.status
    : 'partial'
  const sourceFacts = parseToolBrokerBriefSourceScopeFacts(
    'source_scope_facts' in value ? value.source_scope_facts : null
  )
  if (sourceFactsRequired && !sourceFacts) {
    throw new Error('Brief source scope facts are missing or malformed.')
  }
  if (
    sourceFactsRequired &&
    sourceFacts &&
    ((sourceKind === 'email_retrieval' && sourceFacts.kind !== 'email_scope') ||
      (sourceKind === 'semantic_connector_read' &&
        (sourceFacts.kind !== 'connector_broker_run' ||
          sourceFacts.node_key !== expectedNodeKey ||
          sourceFacts.attempt !== expectedAttempt)))
  ) {
    throw new Error(`Brief source scope facts do not match ${sourceKind}.`)
  }
  return {
    schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
    source_key: sourceKey,
    source_kind: sourceKind,
    status: status as BriefSourceNodeOutput['status'],
    previews,
    evidence_refs: uniqueStrings(value.evidence_refs, MAX_SOURCE_EVIDENCE_REFS),
    coverage: sanitizeCoverage(value.coverage, previews.length),
    limitations: sanitizeLimitations(value.limitations),
    next_actions: uniqueStrings(value.next_actions, MAX_NEXT_ACTIONS, 256),
    ...(sourceFacts ? { source_scope_facts: sourceFacts } : {}),
  }
}

function mergeSourceScopeFacts(
  outputs: BriefSourceNodeOutput[]
): ToolBrokerBriefSourceScopeFacts[] {
  const facts = new Map<string, ToolBrokerBriefSourceScopeFacts>()
  for (const output of outputs) {
    const sourceFacts = parseToolBrokerBriefSourceScopeFacts(output.source_scope_facts)
    const sourceReadFailed = output.limitations.some(
      (limitation) => limitation.code === 'SOURCE_READ_FAILED'
    )
    if (!sourceFacts) {
      if (sourceReadFailed) continue
      throw new Error(`Brief source scope facts are missing for ${output.source_key}.`)
    }
    facts.set(canonicalJson(sourceFacts), sourceFacts)
  }
  const merged = [...facts.values()].sort((left, right) =>
    canonicalJson(left).localeCompare(canonicalJson(right))
  )
  if (merged.length === 0 || !parseToolBrokerBriefSourceScopeFactsList(merged)) {
    throw new Error('Brief source scope facts are incomplete or malformed.')
  }
  return merged
}

function publicSourceSection(
  output: BriefSourceNodeOutput
): Omit<BriefSourceNodeOutput, 'source_scope_facts'> {
  const visible = { ...output }
  delete visible.source_scope_facts
  return visible
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

async function assertActive(context: WorkPlannerNodeExecutionContext): Promise<void> {
  context.signal.throwIfAborted()
  if (await context.isCancellationRequested()) {
    throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
  }
}

export class ToolBrokerBriefSourceNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(
    private readonly emailReader: ToolBrokerBriefEmailReader,
    private readonly connectorReader: ToolBrokerBriefSemanticConnectorReader
  ) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    if (input.operation !== 'toolbroker_brief_source_read') return false
    return (
      (nodeType === 'email_retrieval' && input.source_kind === 'email_retrieval') ||
      (nodeType === 'provider_live_read' && input.source_kind === 'semantic_connector_read')
    )
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    if (context.input.operation !== 'toolbroker_brief_source_read') {
      throw new Error('Unsupported Tool Broker brief source operation.')
    }
    await assertActive(context)
    const sourceKey = requiredText(context.input.source_key, 'Brief source key')
    const sourceKind = requiredText(context.input.source_kind, 'Brief source kind')
    if (sourceKind !== 'email_retrieval' && sourceKind !== 'semantic_connector_read') {
      throw new Error(`Unsupported Tool Broker brief source kind: ${sourceKind}`)
    }
    const subjectValue = record(context.input.subject)
    const subject = {
      entity: requiredText(subjectValue.entity, 'Brief subject entity'),
      query: requiredText(subjectValue.query, 'Brief subject query'),
    }
    const maximum = Number(context.input.max_preview_records)
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > 20) {
      throw new Error('Brief source preview limit must be between 1 and 20.')
    }
    const readerContext: ToolBrokerBriefReaderContext = {
      tenantId: context.tenantId,
      requestedBy: context.requestedBy ?? null,
      runId: context.runId,
      nodeKey: context.nodeKey,
      attempt: context.attempt,
      subject,
      maxPreviewRecords: maximum,
      signal: context.signal,
      isCancellationRequested: context.isCancellationRequested,
    }

    try {
      const result =
        sourceKind === 'email_retrieval'
          ? await this.emailReader.read(record(context.input.request), readerContext)
          : await this.connectorReader.read(
              record(context.input.semantic_intent) as unknown as ToolBrokerIntent,
              readerContext
            )
      await assertActive(context)
      const output = sanitizeReadResult(
        sourceKey,
        sourceKind,
        result,
        maximum,
        true,
        context.nodeKey,
        context.attempt ?? 1
      )
      return {
        status: 'completed',
        output,
        coverage: output.coverage,
        safe_detail: {
          source_key: sourceKey,
          source_kind: sourceKind,
          status: output.status,
          preview_count: output.previews.length,
          evidence_ref_count: output.evidence_refs.length,
          raw_provider_payloads_persisted: false,
        },
      }
    } catch (error) {
      if (isAbort(error) || context.signal.aborted || (await context.isCancellationRequested())) {
        throw error
      }
      if (context.input.required === true) throw error
      const output = sanitizeReadResult(
        sourceKey,
        sourceKind,
        {
          status: 'partial',
          previews: [],
          evidence_refs: [],
          coverage: {
            status: 'unknown',
            freshness: 'unknown',
            returned_count: 0,
            has_more: null,
            negative_claims_allowed: false,
          },
          limitations: [
            {
              code: 'SOURCE_READ_FAILED',
              severity: 'warning',
              message: 'The source read did not complete.',
            },
          ],
          next_actions: ['Retry or refine this source request.'],
        },
        maximum
      )
      return {
        status: 'completed',
        output,
        coverage: output.coverage,
        safe_detail: {
          source_key: sourceKey,
          source_kind: sourceKind,
          status: 'partial',
          preview_count: 0,
          evidence_ref_count: 0,
          raw_provider_payloads_persisted: false,
        },
      }
    }
  }
}

function briefSourceOutputs(
  dependencyOutputs: WorkPlannerNodeExecutionContext['dependencyOutputs']
): BriefSourceNodeOutput[] {
  return Object.values(dependencyOutputs)
    .map(record)
    .filter((output) => output.schema === TOOL_BROKER_BRIEF_SOURCE_SCHEMA)
    .map((output) => output as BriefSourceNodeOutput)
}

export class ToolBrokerBriefFinalPackNodeExecutor implements WorkPlannerNodeExecutor {
  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return nodeType === 'final_pack' && input.operation === 'toolbroker_brief_final_pack'
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    if (context.input.operation !== 'toolbroker_brief_final_pack') {
      throw new Error('Unsupported Tool Broker brief final-pack operation.')
    }
    await assertActive(context)
    const subjectValue = record(context.input.subject)
    const subject = {
      entity: requiredText(subjectValue.entity, 'Brief subject entity'),
      query: requiredText(subjectValue.query, 'Brief subject query'),
    }
    const expectedSourceKeys = uniqueStrings(context.input.source_keys, 8, 48)
    const descriptorByKey = new Map(
      (Array.isArray(context.input.source_descriptors) ? context.input.source_descriptors : [])
        .map(record)
        .flatMap((descriptor) => {
          const sourceKey = boundedText(descriptor.source_key, 48)
          const sourceKind = boundedText(descriptor.source_kind, 64)
          if (
            !sourceKey ||
            (sourceKind !== 'email_retrieval' && sourceKind !== 'semantic_connector_read')
          ) {
            return []
          }
          return [[sourceKey, sourceKind] as const]
        })
    )
    const byKey = new Map(
      briefSourceOutputs(context.dependencyOutputs).map((item) => [item.source_key, item])
    )
    const sections = expectedSourceKeys.map((sourceKey) => {
      const output = byKey.get(sourceKey)
      if (output) return output
      return sanitizeReadResult(
        sourceKey,
        descriptorByKey.get(sourceKey) ?? 'semantic_connector_read',
        {
          status: 'partial',
          previews: [],
          evidence_refs: [],
          coverage: {
            status: 'unknown',
            freshness: 'unknown',
            returned_count: 0,
            has_more: null,
            negative_claims_allowed: false,
          },
          limitations: [
            {
              code: 'SOURCE_OUTPUT_MISSING',
              severity: 'warning',
              message: 'The planned source did not produce a usable normalized output.',
            },
          ],
        },
        20
      )
    })
    const allNeedContext = sections.every((section) => section.status === 'needs_more_context')
    const allSuccessful =
      sections.length > 0 &&
      sections.every(
        (section) =>
          section.status === 'success' && section.coverage.status === 'complete_for_request'
      )
    const status = allSuccessful ? 'success' : allNeedContext ? 'needs_more_context' : 'partial'
    const evidenceRefs = [
      ...new Set(
        sections.flatMap((section) => [
          ...section.evidence_refs,
          ...section.previews.flatMap((preview) => [preview.ref, ...preview.evidence_refs]),
        ])
      ),
    ].slice(0, 256)
    const limitations = sections
      .flatMap((section) =>
        section.limitations.map((limitation) => ({ ...limitation, source_key: section.source_key }))
      )
      .slice(0, 64)
    const nextActions = [...new Set(sections.flatMap((section) => section.next_actions))].slice(
      0,
      24
    )
    const sourceCoverage = sections.map((section) => ({
      source_key: section.source_key,
      source_kind: section.source_kind,
      result_status: section.status,
      coverage_status: section.coverage.status,
      freshness: section.coverage.freshness,
      returned_count: section.coverage.returned_count,
      has_more: section.coverage.has_more,
      negative_claims_allowed: section.coverage.negative_claims_allowed,
      details: section.coverage.details,
    }))
    const sourceScopeFacts = mergeSourceScopeFacts([...byKey.values()])

    const output = {
      schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
      status,
      subject,
      brief: {
        result_mode: context.input.result_mode === 'preview' ? 'preview' : 'summary',
        source_count: sections.length,
        preview_count: sections.reduce((total, section) => total + section.previews.length, 0),
      },
      sections: sections.map(publicSourceSection),
      evidence_refs: evidenceRefs,
      coverage: {
        source_count: sections.length,
        complete_source_count: sourceCoverage.filter(
          (source) =>
            source.result_status === 'success' && source.coverage_status === 'complete_for_request'
        ).length,
        partial_source_count: sourceCoverage.filter(
          (source) => source.result_status === 'partial' || source.coverage_status === 'partial'
        ).length,
        unknown_source_count: sourceCoverage.filter(
          (source) => source.coverage_status === 'unknown'
        ).length,
        negative_claims_allowed: sourceCoverage.every(
          (source) => source.negative_claims_allowed === true
        ),
        sources: sourceCoverage,
      },
      limitations,
      next_actions: nextActions,
      policy: {
        normalized_previews_only: true,
        raw_provider_payloads_persisted: false,
        missing_sources_are_not_negative_evidence: true,
      },
      source_scope_facts: sourceScopeFacts,
    }

    return {
      status: 'completed',
      output,
      coverage: output.coverage,
      safe_detail: {
        status,
        source_count: sections.length,
        evidence_ref_count: evidenceRefs.length,
        raw_provider_payloads_persisted: false,
      },
    }
  }
}
