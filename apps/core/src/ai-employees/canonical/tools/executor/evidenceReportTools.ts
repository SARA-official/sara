import { agentSessionScope, listEvidenceResearchHistoryStepsPage } from '../../../../db/repositories/agentSession'
import {
  EVIDENCE_REPORT_TASK_RESULT_CONTENT,
  evidenceReportService,
  type EvidenceReportFormat,
} from '../../../../services/EvidenceReportService'
import type { EvidenceSource } from '../../../../services/evidence-research/evidenceSource'
import {
  getReferenceStore,
  rememberEvidenceResearchResult,
  rememberWorkspaceSource,
} from './references'
import { notFoundError, validationError, type CanonicalAgentExecutorContext } from './shared'
import { contentHash, recordContentProof } from './agentContentProof'

const evidenceSourceKinds = new Set<EvidenceSource['kind']>([
  'email_message',
  'email_attachment',
  'asset',
  'document_text',
  'report',
])

function toEvidenceSource(input: unknown): EvidenceSource | null {
  if (!input || typeof input !== 'object') return null
  const record = input as Record<string, unknown>
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  const kind = typeof record.kind === 'string' ? record.kind : ''
  const entityType = typeof record.entity_type === 'string' ? record.entity_type : ''
  const entityId = typeof record.entity_id === 'string' ? record.entity_id : ''
  if (!title || !evidenceSourceKinds.has(kind as EvidenceSource['kind'])) return null
  if (!entityType || !entityId) return null
  return {
    title,
    url: typeof record.url === 'string' ? record.url : undefined,
    kind: kind as EvidenceSource['kind'],
    entity_type: entityType,
    entity_id: entityId,
    evidence_ids: Array.isArray(record.evidence_ids)
      ? record.evidence_ids.filter((value): value is string => typeof value === 'string')
      : [],
    description: typeof record.description === 'string' ? record.description : undefined,
  }
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function runtimeReferencesFromStepResult(resultJson: unknown): Record<string, unknown> | null {
  const result = parseJsonObject(resultJson)
  const refs = result?.runtime_references
  return refs && typeof refs === 'object' && !Array.isArray(refs)
    ? (refs as Record<string, unknown>)
    : null
}

function evidenceResultFromStepResult(resultJson: unknown): Record<string, unknown> | null {
  const result = parseJsonObject(resultJson)
  return parseJsonObject(result?.tool_result)
}

function payloadId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * The agent session and run a report may read from and link to: only the run executing this call.
 *
 * Evidence Research results carry mailbox content, and `agent_session` records no user of its own,
 * so a session or run id that is not the current run's is answered as missing rather than read.
 * The runtime enriches this tool's payload with exactly the current ids, so a legitimate call
 * never names another one. Undefined when the payload names no session at all.
 */
function currentRunSessionScope(
  ctx: CanonicalAgentExecutorContext,
  payload: Record<string, unknown>
): { sessionId: string; runId: string } | 'foreign' | undefined {
  const sessionId = payloadId(payload.agent_session_id)
  const runId = payloadId(payload.agent_session_run_id)
  if (!sessionId && !runId) return undefined
  const runtime = ctx.input.runtime
  if (!runtime?.sessionId || !runtime.runId) return 'foreign'
  if (sessionId && sessionId !== runtime.sessionId) return 'foreign'
  if (runId && runId !== runtime.runId) return 'foreign'
  return { sessionId: runtime.sessionId, runId: runtime.runId }
}

async function hydrateLatestEvidenceResearchFromHistory(
  ctx: CanonicalAgentExecutorContext,
  scope: { sessionId: string; runId: string } | undefined
): Promise<void> {
  const store = getReferenceStore(ctx.input)
  if (store.latestEvidenceResearch?.report_markdown?.trim()) return
  if (!scope) return
  const { sessionId, runId } = scope

  const { rows } = await listEvidenceResearchHistoryStepsPage(agentSessionScope(ctx.input.tenantId, ctx.db), { sessionId, runId }, { size: 10 })

  for (const row of rows) {
    const refs = runtimeReferencesFromStepResult(row.result_json)
    const latestRef = refs?.latest_evidence_research
    if (latestRef && typeof latestRef === 'object' && !Array.isArray(latestRef)) {
      rememberEvidenceResearchResult(
        ctx.input,
        {
          ...(latestRef as Record<string, unknown>),
          report_markdown: (latestRef as Record<string, unknown>).report_markdown,
          sources: (latestRef as Record<string, unknown>).sources,
        },
        typeof (latestRef as Record<string, unknown>).title === 'string'
          ? ((latestRef as Record<string, unknown>).title as string)
          : 'Evidence Research Dossier'
      )
      if (store.latestEvidenceResearch?.report_markdown?.trim()) return
    }

    const result = evidenceResultFromStepResult(row.result_json)
    if (!result) continue

    const normalizedInput = parseJsonObject(row.normalized_input_json)
    const fallbackTitle =
      typeof normalizedInput?.query === 'string' && normalizedInput.query.trim()
        ? normalizedInput.query.trim().slice(0, 180)
        : 'Evidence Research Dossier'
    rememberEvidenceResearchResult(ctx.input, result, fallbackTitle)
    if (store.latestEvidenceResearch?.report_markdown?.trim()) return
  }
}

export async function executeCanonicalAgentEvidenceReportTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'evidence_report_create') {
    return null
  }

  const payload = ctx.parsed.data as Record<string, unknown>
  const store = getReferenceStore(ctx.input)
  const sessionScope = currentRunSessionScope(ctx, payload)
  if (sessionScope === 'foreign') {
    return notFoundError('Agent session not found')
  }
  const source =
    payload.source === 'explicit_markdown' || typeof payload.markdown === 'string'
      ? 'explicit_markdown'
      : 'latest_evidence_research'
  if (source === 'latest_evidence_research') {
    await hydrateLatestEvidenceResearchFromHistory(ctx, sessionScope)
  }
  const latest = store.latestEvidenceResearch
  const markdown =
    source === 'explicit_markdown'
      ? typeof payload.markdown === 'string'
        ? payload.markdown.trim()
        : ''
      : latest?.report_markdown?.trim() || ''

  if (!markdown) {
    return validationError(
      'No evidence report Markdown is available. Run evidence_research_start first or pass source=explicit_markdown with markdown.'
    )
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : latest?.title || 'Evidence report'
  const sources =
    source === 'latest_evidence_research'
      ? latest?.sources
          .map(toEvidenceSource)
          .filter((item): item is EvidenceSource => Boolean(item))
      : []
  const result = await evidenceReportService.create({
    tenantId: ctx.input.tenantId,
    agentId: ctx.input.agentId,
    userId: ctx.input.userId ?? null,
    title,
    markdown,
    formats: Array.isArray(payload.formats)
      ? payload.formats.filter(
          (format): format is EvidenceReportFormat => format === 'markdown' || format === 'pdf'
        )
      : undefined,
    sources,
    taskId: typeof payload.task_id === 'string' ? payload.task_id : null,
    expectedTaskUpdatedAt:
      typeof payload.expected_task_updated_at === 'string'
        ? payload.expected_task_updated_at
        : null,
    agentSessionId: sessionScope?.sessionId ?? null,
    agentSessionRunId: sessionScope?.runId ?? null,
    status: payload.status === 'draft' ? 'draft' : 'final',
  })

  if (result.report.task_result_id) {
    const committedContent = result[EVIDENCE_REPORT_TASK_RESULT_CONTENT]
    if (!committedContent) {
      throw new Error('EXECUTION_ERROR: evidence report task result has no committed content proof')
    }
    recordContentProof(ctx.input, {
      table: 'task_result',
      id: result.report.task_result_id,
      before: null,
      after: contentHash('task_result', committedContent),
    })
  }

  for (const reportSource of result.sources) {
    rememberWorkspaceSource(ctx.input, {
      title: reportSource.title,
      url: reportSource.url,
      kind: reportSource.kind,
      entity_type: reportSource.entity_type,
      entity_id: reportSource.entity_id,
      evidence_ids: reportSource.evidence_ids,
      description: reportSource.description,
      tool: 'evidence_report_create',
      purpose: reportSource.purpose,
    })
  }

  return JSON.stringify(result, null, 2)
}
