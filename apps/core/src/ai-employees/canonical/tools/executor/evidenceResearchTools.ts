import { normalizeLegacyToolName } from '@sara/contracts'
import { agentSessionScope, getEvidenceResearchSubprocessAuthority } from '../../../../db/repositories/agentSession'
import { evidenceResearchReadableStatus } from '../../../../workplanner/EvidenceResearchStore'
import type { CanonicalAgentExecutorContext } from './shared'
import {
  formatStructuredError,
  notFoundError,
  resultPayloadString,
  validationError,
} from './shared'
import { actingUserRefusalError } from './errors'
import { EvidenceResearchRunService } from '../../../../services/EvidenceResearchRunService'
import {
  EvidenceReopenError,
  persistedEvidenceSourcePin,
  type PersistedEvidenceSourcePin,
} from '../../../../workplanner/EvidenceReopen'
import { metadataMap } from '../metadata'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
  evidenceResearchChildBindingSchema,
  subprocessBudgetSchema,
  type EvidenceResearchChildBinding,
} from '../../subprocess/contracts'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { executeBoundEvidenceResearchChildRead, executeNativeChatEvidenceResearchRead, formatToolBrokerError } from './toolBrokerTools'
import { isPinnedTwoRailChatToolOffered } from './capabilityTools'

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function refArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(objectRecord) : []
}

function exactRefCount(
  refs: Array<Record<string, unknown>>,
  expected: { ref_type: string; ref_id: string; version_ref?: string }
): number {
  return refs.filter(
    (ref) =>
      ref.ref_type === expected.ref_type &&
      ref.ref_id === expected.ref_id &&
      (expected.version_ref === undefined || ref.version_ref === expected.version_ref)
  ).length
}

function childBindingRefusal(dimension: string): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message:
      'Evidence Research child execution requires an exact, current, server-bound Chat capability dispatch.',
    retryable: false,
    safe_details: { failed_dimension: dimension },
  })
}

function sourceIndexEntry(value: unknown): [string | null, 'reopenable' | 'unavailable', string?] {
  const pin = persistedEvidenceSourcePin(value)
  const entry: [string | null, 'reopenable' | 'unavailable', string?] = [pin.ref, pin.status]
  if (pin.unavailable_reason) entry[2] = pin.unavailable_reason
  return entry
}

function persistedCitationRefs(value: unknown): string[] {
  const refs = objectRecord(value).evidence_refs
  return Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : []
}

function sourceIndexOffset(cursor: string | undefined): number | null {
  if (cursor === undefined) return 0
  const match = /^v1:(0|[1-9]\d*)$/.exec(cursor)
  if (!match) return null
  const offset = Number(match[1])
  return Number.isSafeInteger(offset) ? offset : null
}

function sourceIndexPageResult(input: {
  base: Record<string, unknown>
  sources: unknown[]
  offset: number
}): string {
  const maxBytes = metadataMap.evidence_research_status_read.max_result_bytes
  const sourceIndex = input.sources.map(sourceIndexEntry)
  const selected: Array<ReturnType<typeof sourceIndexEntry>> = []
  let nextOffset = input.offset
  for (; nextOffset < sourceIndex.length; nextOffset += 1) {
    const candidateIndex = [...selected, sourceIndex[nextOffset]!]
    const candidateOffset = nextOffset + 1
    const candidate = {
      ...input.base,
      source_ref_index: candidateIndex,
      ...(candidateOffset < sourceIndex.length
        ? { source_index_continuation: `v1:${candidateOffset}` }
        : {}),
    }
    if (Buffer.byteLength(resultPayloadString(candidate), 'utf8') > maxBytes) break
    selected.push(sourceIndex[nextOffset]!)
  }
  const hasMore = input.offset + selected.length < sourceIndex.length
  const result = {
    ...input.base,
    source_ref_index: selected,
    ...(hasMore ? { source_index_continuation: `v1:${input.offset + selected.length}` } : {}),
    ...(hasMore && selected.length === 0
      ? { source_index_page_status: 'use_source_cursor_page' }
      : {}),
  }
  return resultPayloadString(result)
}

async function loadEvidenceResearchChildBinding(ctx: CanonicalAgentExecutorContext): Promise<{
  binding: EvidenceResearchChildBinding
  chatThreadId: string
  sourceMessageId: string
}> {
  const runtime = ctx.input.runtime
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    !runtime.runLeaseOwner ||
    !Number.isSafeInteger(runtime.runLeaseGeneration) ||
    !ctx.input.agentId
  ) {
    throw childBindingRefusal('child_run_lease')
  }

  const row = await getEvidenceResearchSubprocessAuthority(agentSessionScope(ctx.input.tenantId, (ctx.db as any)), { sessionId: runtime.sessionId, runId: runtime.runId, agentId: ctx.input.agentId, leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration })

  if (!row) throw childBindingRefusal('dispatch_lineage')
  const refs = refArray(row.dispatch_context_refs_json)
  const semanticSurface = objectRecord(
    objectRecord(row.parent_tool_scope_snapshot_json).semantic_broker_surface
  )
  const parentCapabilityRefs = Array.isArray(semanticSurface.capability_refs)
    ? semanticSurface.capability_refs.map(objectRecord)
    : []
  const capabilityGraphSnapshotId = semanticSurface.capability_graph_snapshot_id
  const rawDeadline =
    row.dispatch_deadline_at instanceof Date
      ? row.dispatch_deadline_at.getTime()
      : typeof row.dispatch_deadline_at === 'string'
        ? Date.parse(row.dispatch_deadline_at)
        : Number.NaN
  const deadline = Number.isFinite(rawDeadline) ? new Date(rawDeadline).toISOString() : null
  const budget = subprocessBudgetSchema.safeParse(row.dispatch_budget_reserved_json)
  const writeScope = objectRecord(row.dispatch_write_scope_json)
  const scopes = writeScope.data_scopes
  if (
    row.child_tenant_id !== ctx.input.tenantId ||
    row.child_active_run_id !== runtime.runId ||
    row.child_run_id !== runtime.runId ||
    row.child_run_session_id !== runtime.sessionId ||
    row.child_run_lease_owner !== runtime.runLeaseOwner ||
    Number(row.child_run_lease_generation) !== runtime.runLeaseGeneration ||
    !(row.child_run_lease_expires_at instanceof Date) ||
    row.child_run_lease_expires_at.getTime() <= Date.now() ||
    row.child_source_entity_type !== 'agent_subprocess_dispatch' ||
    row.child_source_entity_id !== row.dispatch_id ||
    row.dispatch_tenant_id !== ctx.input.tenantId ||
    row.dispatch_child_session_id !== runtime.sessionId ||
    row.dispatch_owner_employee_id !== ctx.input.agentId ||
    row.parent_session_id !== row.dispatch_parent_session_id ||
    row.parent_session_type !== 'chat' ||
    row.parent_source_entity_type !== 'chat_thread' ||
    row.parent_source_entity_id !== row.source_thread_id ||
    row.parent_run_id !== row.dispatch_parent_run_id ||
    row.parent_run_session_id !== row.parent_session_id ||
    row.parent_chat_turn_id !== row.source_turn_id ||
    row.source_turn_tenant_id !== ctx.input.tenantId ||
    row.source_requester_id == null ||
    row.source_session_id !== row.parent_session_id ||
    row.source_agent_id !== row.parent_agent_id ||
    !Array.isArray(row.dispatch_allowed_tools_json) ||
    !row.dispatch_allowed_tools_json.some(tool => typeof tool === 'string' && normalizeLegacyToolName(tool) === 'evidence_research_start') ||
    !Array.isArray(row.dispatch_denied_tools_json) ||
    row.dispatch_denied_tools_json.some(tool => typeof tool === 'string' && normalizeLegacyToolName(tool) === 'evidence_research_start') ||
    !budget.success ||
    !Array.isArray(scopes) ||
    deadline === null ||
    !Number.isFinite(Date.parse(deadline)) ||
    exactRefCount(refs, EVIDENCE_RESEARCH_CHILD_SELECTOR_REF) !== 1 ||
    exactRefCount(refs, {
      ref_type: EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
      ref_id: row.source_turn_id,
    }) !== 1 ||
    typeof capabilityGraphSnapshotId !== 'string' ||
    exactRefCount(refs, {
      ref_type: EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
      ref_id: capabilityGraphSnapshotId,
    }) !== 1 ||
    !parentCapabilityRefs.some(
      (ref) =>
        ref.id === EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID &&
        ref.version === EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION
    )
  ) {
    throw childBindingRefusal('dispatch_binding')
  }

  const parsed = evidenceResearchChildBindingSchema.safeParse({
    schema: 'sara.evidence-research.child-binding.v1',
    tenant_id: row.dispatch_tenant_id,
    agent_id: row.dispatch_owner_employee_id,
    dispatch_id: row.dispatch_id,
    child_session_id: row.dispatch_child_session_id,
    child_run_id: row.child_run_id,
    parent_session_id: row.dispatch_parent_session_id,
    parent_run_id: row.dispatch_parent_run_id,
    source_chat_turn_id: row.source_turn_id,
    requested_by_user_id: row.source_requester_id,
    capability_graph_snapshot_id: capabilityGraphSnapshotId,
    capability_id: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
    capability_version: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
    data_scopes: scopes,
    budget_reserved: budget.data,
    deadline_at: deadline,
  })
  if (!parsed.success) throw childBindingRefusal('binding_schema')
  return {
    binding: parsed.data,
    chatThreadId: row.source_thread_id,
    sourceMessageId: row.source_message_id,
  }
}

export async function executeCanonicalAgentEvidenceResearchTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName === 'evidence_research_status_read') {
    const payload = ctx.parsed.data as {
      run_id?: string
      source_ref?: string
      source_cursor?: string
      source_revision?: string
      source_content_hash?: string
      source_scope?: string
    }
    // A run reads its requester's own mailboxes, and its status carries the findings from them:
    // it is readable by that user only.
    const actorUserId = ctx.input.userId
    if (!actorUserId) {
      return actingUserRefusalError(
        'Evidence Research status is readable only by the user who requested the run, and this run is not acting for any user. Tell the person, and ask them to open the research themselves.',
        { reason: 'no_acting_user', tool_name: 'evidence_research_status_read' }
      )
    }
    const runService = new EvidenceResearchRunService(ctx.db as any)
    let runId = payload.run_id ?? null
    if (!runId && ctx.input.runtime?.chatThreadId) {
      const latest = await (ctx.db as any)
        .selectFrom('evidence_research_run')
        .select('id')
        .where('tenant_id', '=', ctx.input.tenantId)
        .where('thread_id', '=', ctx.input.runtime.chatThreadId)
        .where('user_id', '=', actorUserId)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()
      runId = latest?.id ?? null
    }
    if (!runId) return notFoundError('No Evidence Research run or chat thread was provided.')
    // Checked before `getRun`, which also refreshes the run's projection.
    const ownedRun = await (ctx.db as any)
      .selectFrom('evidence_research_run')
      .select(['id', 'sources_json', 'result_json'])
      .where('tenant_id', '=', ctx.input.tenantId)
      .where('id', '=', runId)
      .where('user_id', '=', actorUserId)
      .executeTakeFirst()
    if (!ownedRun) return notFoundError('Evidence Research run not found.')

    const persistedSources = Array.isArray(ownedRun.sources_json) ? ownedRun.sources_json : []
    const citationRefs = persistedCitationRefs(ownedRun.result_json)

    // A source pin is read from the original owner-authorized projection and handled before
    // getRun(), which may refresh sources_json from a later WorkPlanner projection. Never rebuild
    // an old pin from the current mailbox/source row.
    if (payload.source_ref) {
      const rawSources = Array.isArray(ownedRun.sources_json) ? ownedRun.sources_json : []
      const matches = rawSources.filter(
        (source: unknown) => objectRecord(source).ref === payload.source_ref
      )
      if (matches.length !== 1) {
        return resultPayloadString({
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId },
          source_pin: {
            status: 'unavailable',
            ref: payload.source_ref,
            unavailable_reason: matches.length ? 'SOURCE_REF_AMBIGUOUS' : 'SOURCE_REF_NOT_IN_RUN',
          },
        })
      }
      const pin = persistedEvidenceSourcePin(matches[0])
      const hasFullTuple =
        payload.source_revision !== undefined &&
        payload.source_content_hash !== undefined &&
        payload.source_scope !== undefined
      if (!hasFullTuple) {
        return resultPayloadString({
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId },
          source_pin: pin,
        })
      }
      if (pin.status !== 'reopenable') {
        return resultPayloadString({
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId },
          source_reopen: {
            status: 'unavailable',
            ref: payload.source_ref,
            unavailable_reason: pin.unavailable_reason,
          },
        })
      }
      try {
        const reopened = await runService.reopenPersistedEvidence({
          tenantId: ctx.input.tenantId,
          actorId: actorUserId,
          runId,
          refId: payload.source_ref,
          revision: payload.source_revision!,
          expectedPin: {
            contentHash: payload.source_content_hash!,
            sourceScope: payload.source_scope!,
          },
        })
        let content: string
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(reopened.bytes)
        } catch {
          return resultPayloadString({
            schema: 'sara.evidence-research-status.v1',
            run: { id: runId },
            source_reopen: {
              status: 'unavailable',
              ref: payload.source_ref,
              unavailable_reason: 'SOURCE_CONTENT_NOT_UTF8_TEXT',
            },
          })
        }
        return resultPayloadString({
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId },
          source_reopen: {
            status: 'available',
            ref: payload.source_ref,
            revision: reopened.revision,
            content_hash: payload.source_content_hash,
            source_scope: reopened.sourceScope,
            content,
            complete: reopened.complete,
            limitations: reopened.limitations,
          },
        })
      } catch (error) {
        if (!(error instanceof EvidenceReopenError)) throw error
        return resultPayloadString({
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId },
          source_reopen: {
            status: 'unavailable',
            ref: payload.source_ref,
            unavailable_reason: error.code,
          },
        })
      }
    }

    if (payload.source_cursor !== undefined) {
      const offset = sourceIndexOffset(payload.source_cursor)
      if (offset === null || offset > persistedSources.length) {
        return validationError(
          'source_cursor must be the exact source_index_continuation for this run.'
        )
      }
      return sourceIndexPageResult({
        base: {
          schema: 'sara.evidence-research-status.v1',
          run: { id: runId, source_count: persistedSources.length },
          citation_source_ref_count: citationRefs.length,
          citation_source_refs_are_subset: true,
          source_ref_index_note:
            'This page is from the complete owner-authorized stored sources_json index. For the next page, set source_cursor to the exact source_index_continuation returned; the citation refs are only a subset.',
        },
        sources: persistedSources,
        offset,
      })
    }

    const run = await runService.getRun(ctx.input.tenantId, runId)
    if (!run) return notFoundError('Evidence Research run not found.')
    const events = await runService.listEvents(ctx.input.tenantId, run.id)
    const diagnostics =
      run.search_diagnostics_json &&
      typeof run.search_diagnostics_json === 'object' &&
      !Array.isArray(run.search_diagnostics_json)
        ? run.search_diagnostics_json
        : {}

    const statusResult = {
      schema: 'sara.evidence-research-status.v1',
      ...evidenceResearchReadableStatus(run),
      run: {
        id: run.id,
        thread_id: run.thread_id,
        mode: run.mode,
        question: run.question,
        status: evidenceResearchReadableStatus(run).status_label,
        status_message: run.status_message,
        progress_key: run.progress_key,
        progress_label: run.progress_label,
        source_count: persistedSources.length,
        workplanner_run_id: run.workplanner_run_id ?? null,
        execution_strategy: run.execution_strategy ?? 'unknown',
        coverage_goal: run.coverage_goal ?? null,
        coverage_status: run.coverage_status ?? null,
        started_at: run.started_at,
        completed_at: run.completed_at,
        cancelled_at: run.cancelled_at,
        created_at: run.created_at,
        updated_at: run.updated_at,
      },
      citation_source_ref_count: citationRefs.length,
      citation_source_refs: citationRefs,
      citation_source_refs_are_subset: true,
      coverage: run.coverage_json ?? diagnostics,
      source_ref_index_note:
        'This complete index lists refs from the owner-authorized stored sources_json; request one source_ref to inspect its exact persisted pin. Citation refs are only the cited subset. If source_index_continuation is returned, set source_cursor to that exact returned token with the same run_id.',
      interim_result: run.interim_result_json ?? null,
      next_cursor: run.next_cursor_json ?? null,
      can_change_coverage_goal:
        run.execution_strategy === 'workplanner_v2' &&
        run.status !== 'cancelled' &&
        run.status !== 'failed',
      applied_limits: run.caps_json ?? {},
      recent_events: events.slice(-20),
      limitations: [
        ...evidenceResearchReadableStatus(run).limitations,
        ...(!evidenceResearchReadableStatus(run).source_coverage_complete
          ? [evidenceResearchReadableStatus(run).coverage_summary] : []),
        ...(run.execution_strategy === 'workplanner_v2'
          ? [
              'WorkPlanner page sizes and slice deadlines are continuation controls, not semantic evidence ceilings.',
            ]
          : [
              'Source count is the number of persisted source references, not proof that every mailbox message body was screened.',
              'Coverage and applied limits are authoritative for claims about completeness.',
            ]),
      ],
    }
    return sourceIndexPageResult({ base: statusResult, sources: persistedSources, offset: 0 })
  }

  if (ctx.input.toolName !== 'evidence_research_start') {
    return null
  }

  try {
    if (await isPinnedTwoRailChatToolOffered(ctx)) {
      return await executeNativeChatEvidenceResearchRead(ctx)
    }
    const child = await loadEvidenceResearchChildBinding(ctx)
    return await executeBoundEvidenceResearchChildRead(ctx, child)
  } catch (error) {
    if (error instanceof ToolBrokerError) return formatToolBrokerError(error)
    throw error
  }
}
