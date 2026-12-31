import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ToolBrokerService, type ExecuteToolBrokerReadInput } from './ToolBrokerService'
import {
  brokerPagingContentTasks, compactBrokerPagingState, executeBrokerPaging, restoreBrokerPagingState,
  type BrokerPagingState,
} from './ToolBrokerPaging'
import { ToolBrokerRunConstants } from './ToolBrokerRunConstants'
import { sealReadCursor, openStoredReadCursor, readCursorBinding } from '../services/read-adapters/ReadAdapter'
import { withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import {
  SARA_TASK_RETRIEVAL_CAPABILITY_ID,
  SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
  SARA_TASK_RETRIEVAL_ENTITY,
  SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
  SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
  SARA_DOCUMENT_RETRIEVAL_ENTITY,
  SARA_DOCUMENT_RETRIEVAL_RESOURCE,
  SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
  SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION,
  SARA_ATOMIC_CONTEXT_ENTITY,
  SaraAtomicContextReadInternalExecutor,
  SARA_INTERNAL_PROVIDER,
  SARA_PUBLIC_WEB_CAPABILITY_ID,
  SARA_PUBLIC_WEB_CAPABILITY_VERSION,
  SARA_PUBLIC_WEB_ENTITY,
  SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
  SARA_NOTE_RETRIEVAL_CAPABILITY_VERSION,
  SARA_NOTE_RETRIEVAL_ENTITY,
  WORKSPACE_READ_CAPABILITY_ID,
  WORKSPACE_READ_CAPABILITY_VERSION,
  WORKSPACE_READ_ENTITY,
  SaraPublicWebInternalExecutor,
  defaultToolBrokerInternalCapabilityExecutors,
  type ToolBrokerInternalCapabilityExecutor,
} from './internal/InternalCapabilityExecutors'
import { ToolBrokerError } from './errors/ToolBrokerError'
import type { ToolBrokerIntent } from './types'
import type { WebPageReadResult } from '../services/WebPageReadService'

const SNAPSHOT_ID = '33333333-3333-4333-8333-333333333333'
const PINNED_ADAPTER = { id: 'sara.internal', version: '1.0.0' }
function recorder() {
  const log: string[] = []
  return { log, note: (entry: string) => void log.push(entry) }
}

function publicWebGateway(rec: { note: (s: string) => void }) {
  return {
    resolveTenantPolicy: vi.fn(async () => {
      rec.note('gateway.resolveTenantPolicy')
      return { provider: 'auto' as const, source: 'product_default' as const }
    }),
    getProviderReadiness: vi.fn(async () => {
      rec.note('gateway.getProviderReadiness')
      return {
        probe_id: 'public_web_search_provider_readiness' as const,
        label: 'Public Web Search' as const,
        probe_status: 'determined' as const,
        providers: ['brave'] as const,
      }
    }),
    search: vi.fn(async () => {
      rec.note('gateway.search')
      return {
        provider: 'brave' as const,
        results: [
          {
            title: 'Reviewed public source',
            url: 'https://example.org/current-report',
            snippet: 'A current, public report.',
            published: '2026-08-20',
          },
        ],
      }
    }),
    readPage: vi.fn(
      async (): Promise<WebPageReadResult> => ({
        status: 'ok' as const,
        url: 'https://example.org/current-report',
        final_url: 'https://example.org/current-report',
        content_type: 'text/html',
        title: 'Reviewed public source',
        text: 'Full public source text.',
        metadata: {
          fetched_at: '2026-08-22T10:00:00.000Z',
          content_length_bytes: 24,
          text_length_chars: 24,
          extraction_method: 'http_html' as const,
        },
        links: [],
        warnings: [],
      })
    ),
  }
}

function recordingRuns(
  rec: ReturnType<typeof recorder>,
  existing?: {
    status: string
    requested_by?: string | null
    agent_session_id?: string | null
    agent_session_run_id?: string | null
    result_json?: unknown
    error_json?: unknown
    resolved_result?: unknown
    execution_snapshot_json?: unknown
  },
  options?: { freshAfterTerminalReplay?: boolean }
) {
  const state: Record<string, any> = {
    id: 'broker-run-internal-1',
    trace_id: 'trace-internal-1',
    status: existing?.status ?? 'created',
    result_json: existing?.result_json ?? null,
    error_json: existing?.error_json ?? null,
    execution_snapshot_json: existing?.execution_snapshot_json ?? {},
    requested_by: existing?.requested_by,
    agent_session_id: existing?.agent_session_id,
    agent_session_run_id: existing?.agent_session_run_id,
  }
  /*
   * A fresh row per call unless the test explicitly seeded an existing one. Returning the mutated
   * `state` made a second read on the same service replay the first read's cached result and never
   * execute -- which silently made the exhaustive arm of the negative-claim test and the deep-pool
   * test assert nothing. Only the replay tests want the seeded behaviour, and they say so by
   * passing `existing`.
   *
   * The row HONOURS `initialStatus`. A fake that always answered `created` is exactly what let the
   * born-in-planning regression through review: the guard it broke reads the status this row
   * carries, so a fake that lies about it cannot see the collision.
   */
  let replayExisting = Boolean(existing)
  const create = vi.fn(async (input: any) => {
    rec.note(`runs.create:${input.capabilityId}`)
    const useExisting = replayExisting
    if (options?.freshAfterTerminalReplay) replayExisting = false
    if (useExisting) {
      if (state.requested_by === undefined) state.requested_by = input.requestedBy ?? null
      return { ...state }
    }
    state.id = `broker-run-internal-${create.mock.calls.length}`
    state.trace_id = `trace-internal-${create.mock.calls.length}`
    state.status = input.initialStatus ?? 'created'
    state.result_json = null
    state.error_json = null
    state.execution_snapshot_json = {}
    state.requested_by = input.requestedBy ?? null
    state.agent_session_id = input.agentSessionId ?? null
    state.agent_session_run_id = input.agentSessionRunId ?? null
    return {
      id: state.id,
      trace_id: state.trace_id,
      status: input.initialStatus ?? 'created',
      result_json: null,
      execution_snapshot_json: {},
      requested_by: state.requested_by,
      agent_session_id: state.agent_session_id,
      agent_session_run_id: state.agent_session_run_id,
    }
  })
  return {
    state,
    create,
    /*
     * `fresh` mirrors the real service: the insert won (fresh) unless the idempotency key was
     * already taken, which is what a seeded `existing` row stands for here.
     */
    createOrReplay: vi.fn(async (input: any) => {
      const fresh = !replayExisting
      return { run: await create(input), fresh }
    }),
    transition: vi.fn(async (input: any) => {
      rec.note(`runs.transition:${input.to}`)
      state.status = input.to
      if (input.result !== undefined) state.result_json = input.result
      if (input.error !== undefined) state.error_json = input.error
      if (input.sourceAuthorization !== undefined) {
        state.execution_snapshot_json = {
          ...state.execution_snapshot_json,
          source_authorization: input.sourceAuthorization,
        }
      }
      return { ...state }
    }),
    appendEvent: vi.fn(async (input: any) => {
      rec.note(`runs.appendEvent:${input.eventType}`)
      return {}
    }),
    resolvePersistedResult: vi.fn(async (input: any) => {
      const result = existing?.resolved_result ?? state.result_json
      const sourceAuthorization = state.execution_snapshot_json?.source_authorization
      if (!sourceAuthorization || !input.authorizeBeforeBackingRead) return null
      if (!(await input.authorizeBeforeBackingRead(sourceAuthorization))) return null
      return result
    }),
    isCancellationRequested: vi.fn(async () => {
      rec.note('runs.isCancellationRequested')
      return false
    }),
  }
}

function recordingRollout(rec: ReturnType<typeof recorder>) {
  return {
    assertExecutionAllowed: vi.fn(async (_t: string, id: string, v: string) => {
      rec.note(`rollout.assertExecutionAllowed:${id}`)
      return {
        capability_id: id,
        capability_version: v,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      }
    }),
  }
}

function workspaceReadIntent(): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: WORKSPACE_READ_CAPABILITY_ID,
    entity: WORKSPACE_READ_ENTITY,
    mode: 'read',
    result_level: 'preview',
    workspace: {
      domain: 'email',
      answer_contract: 'list',
      participants: [{ name: 'Ada' }],
      direction: 'inbound',
      count: 2,
      order_by: 'newest_first',
      question: 'List recent messages from Ada.',
    },
  }
}

function workspaceReadExecutor(rec: ReturnType<typeof recorder>) {
  const execute = vi.fn(async (_input: any) => {
    rec.note('workspace.execute')
    return {
      status: 'success' as const,
      records: [{ record_ref: 'email_message:message-1', subject: 'Project update' }],
      source_refs: ['email_message:message-1'],
      limitations: [],
      complete_for_request: true,
      returned_count: 1,
      examined_count: 1,
      omitted_count: 0,
      has_more: false,
      negative_claims_allowed: false,
      effective_query_terms: [],
      dropped_query_terms: [],
      order_by: 'newest_first',
      candidate_pool_limit: 2,
    }
  })
  const executor: ToolBrokerInternalCapabilityExecutor = {
    capability_id: WORKSPACE_READ_CAPABILITY_ID,
    capability_version: WORKSPACE_READ_CAPABILITY_VERSION,
    entity: WORKSPACE_READ_ENTITY,
    resource: 'test.workspace-read',
    canHandle: (intent) => intent.capability_id === WORKSPACE_READ_CAPABILITY_ID,
    validateIntent: (intent) => intent,
    readAvailability: () => ({ available: true, unavailable_reason: null }),
    execute,
  }
  return { executor, execute }
}

function workspaceReadGraphs(rec: ReturnType<typeof recorder>) {
  const graphs: any = recordingGraphs(rec)
  graphs.snapshot.input_versions.capability_cards.push({
    id: WORKSPACE_READ_CAPABILITY_ID,
    version: WORKSPACE_READ_CAPABILITY_VERSION,
    schema: 'sara.toolbroker.capability-card.v2',
    adapter: PINNED_ADAPTER,
  })
  graphs.snapshot.snapshot.workspace_read = {
    id: WORKSPACE_READ_CAPABILITY_ID,
    version: WORKSPACE_READ_CAPABILITY_VERSION,
    available: true,
    unavailable_reason: null,
  }
  return graphs
}

function workspaceRolloutDecisionError(input: {
  stage: 'disabled' | 'shadow'
  emergencyDisabled: boolean
}) {
  return new ToolBrokerError({
    code: 'TOOL_DISABLED',
    message: 'workspace.read is disabled by rollout policy.',
    provider: SARA_INTERNAL_PROVIDER,
    entity: WORKSPACE_READ_ENTITY,
    safe_details: {
      capability_id: WORKSPACE_READ_CAPABILITY_ID,
      capability_version: WORKSPACE_READ_CAPABILITY_VERSION,
      rollout_stage: input.stage,
      emergency_disabled: input.emergencyDisabled,
      rollout_decision_id: 'workspace-read-rollout-decision-1',
    },
  })
}

function workspaceRollout(
  rec: ReturnType<typeof recorder>,
  changeAtCall?: {
    call: number
    stage: 'disabled' | 'shadow'
    emergencyDisabled?: boolean
  }
) {
  let calls = 0
  return {
    assertExecutionAllowed: vi.fn(async (_tenantId: string, id: string, _version: string) => {
      calls += 1
      rec.note(`rollout.assertExecutionAllowed:${id}`)
      if (changeAtCall && calls >= changeAtCall.call) {
        throw workspaceRolloutDecisionError({
          stage: changeAtCall.stage,
          emergencyDisabled: changeAtCall.emergencyDisabled ?? false,
        })
      }
      return {
        capability_id: id,
        capability_version: WORKSPACE_READ_CAPABILITY_VERSION,
        managed: false,
        stage: null,
        execution_allowed: true,
        emergency_disabled: false,
        decision_id: null,
        reason: null,
      }
    }),
  }
}

function recordingSessions(rec: ReturnType<typeof recorder>) {
  const patches: any[] = []
  return {
    patches,
    markBrokerRunActive: vi.fn(async () => rec.note('sessions.markBrokerRunActive')),
    attachBrokerRun: vi.fn(async (input: any) => {
      patches.push(input)
      rec.note(`sessions.attachBrokerRun:${input.eventType}`)
    }),
    close: vi.fn(async (input: any) => rec.note(`sessions.close:${input.status}`)),
  }
}

function recordingGraphs(
  rec: ReturnType<typeof recorder>,
  options?: { available?: boolean; unavailableReason?: string | null; pinCard?: boolean }
) {
  const snapshot = {
    reference: {
      id: SNAPSHOT_ID,
      schema: 'sara.toolbroker.capability-graph.v1',
      graph_hash: '1'.repeat(64),
      manifest_hash: '2'.repeat(64),
      source_fingerprint: '3'.repeat(64),
      generated_at: '2026-08-20T10:00:00.000Z',
    },
    input_versions: {
      capability_cards:
        options?.pinCard === false
          ? [{ id: 'moco.invoice.semantic', version: '2.0.0', adapter: { id: 'm', version: '1' } }]
          : [
              {
                id: SARA_PUBLIC_WEB_CAPABILITY_ID,
                version: SARA_PUBLIC_WEB_CAPABILITY_VERSION,
                schema: 'sara.toolbroker.capability-card.v2',
                adapter: PINNED_ADAPTER,
              },
              {
                id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
                version: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
                schema: 'sara.toolbroker.capability-card.v2',
                adapter: PINNED_ADAPTER,
              },
            ],
    },
    snapshot: {
      adapter_manifests: [],
      capabilities: [],
      connector_catalog: [],
      public_web: {
        id: SARA_PUBLIC_WEB_CAPABILITY_ID,
        version: SARA_PUBLIC_WEB_CAPABILITY_VERSION,
        available: options?.available ?? true,
        unavailable_reason: options?.unavailableReason ?? null,
        modes: ['search', 'page_read'],
        coverage: { search_available: true, page_read_available: true },
      },
      document_retrieval: {
        id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
        version: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
        available: options?.available ?? true,
        unavailable_reason: options?.unavailableReason ?? null,
      },
    },
  }
  return {
    snapshot,
    getCurrentSnapshot: vi.fn(async () => {
      rec.note('graphs.getCurrentSnapshot')
      return snapshot
    }),
    getSnapshotById: vi.fn(async (_t: string, id: string) => {
      rec.note('graphs.getSnapshotById')
      return id === SNAPSHOT_ID ? snapshot : null
    }),
  }
}

function createService(parts: {
  runs: unknown
  rollout: unknown
  graphs: unknown
  gateway: any
  sessions?: unknown
  /** Injectable only so a test can make run bookkeeping fail between create and execute. */
  aborts?: unknown
  executors?: ToolBrokerInternalCapabilityExecutor[]
}) {
  return new ToolBrokerService(
    undefined as any,
    {
      listConnections: vi.fn(async () => {
        throw new Error('the internal branch must never touch the connector gateway')
      }),
      listResources: vi.fn(async () => []),
      executeReadOperation: vi.fn(async () => {
        throw new Error('the internal branch must never issue a provider request')
      }),
    } as any,
    parts.runs as any,
    undefined,
    parts.rollout as any,
    parts.aborts as any,
    parts.graphs as any,
    parts.sessions as any,
    1_000_000,
    parts.executors ?? []
  )
}

function publicWebIntent(overrides?: Partial<ToolBrokerIntent>): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: SARA_PUBLIC_WEB_CAPABILITY_ID,
    provider: SARA_INTERNAL_PROVIDER,
    entity: SARA_PUBLIC_WEB_ENTITY,
    mode: 'search',
    query: 'current public report',
    count: 5,
    result_level: 'preview',
    ...overrides,
  }
}

function freshFallbackExecutor(input: {
  capabilityId: string
  capabilityVersion: string
  entity: string
  intent: ToolBrokerIntent
}) {
  const gateway = {
    read: vi.fn(async () => {
      return {
        status: 'success' as const,
        records: [{ ref: `${input.entity}:fresh` }],
        source_refs: [`${input.entity}:fresh`],
        limitations: [],
        complete_for_request: true,
        returned_count: 1,
        examined_count: 1,
        omitted_count: 0,
        has_more: false,
        negative_claims_allowed: false,
        effective_query_terms: [],
        dropped_query_terms: [],
        order_by: 'fresh',
        candidate_pool_limit: 1,
      }
    }),
  }
  const executor: ToolBrokerInternalCapabilityExecutor = {
    capability_id: input.capabilityId,
    capability_version: input.capabilityVersion,
    entity: input.entity,
    resource: `test.${input.entity}`,
    canHandle: (intent) => intent.capability_id === input.capabilityId,
    validateIntent: (intent) => intent,
    readAvailability: () => ({ available: true, unavailable_reason: null }),
    execute: vi.fn(async () => gateway.read()),
  }
  return { executor, gateway, intent: input.intent }
}

describe('ToolBrokerService.read — internal capability branch', () => {
  it('5.46 measures the same internal Broker projection with real run ids before delivery', async () => {
    const rec=recorder(),runs=recordingRuns(rec),sessions=recordingSessions(rec)
    const {executor,execute}=workspaceReadExecutor(rec)
    const original=execute.getMockImplementation()!
    executor.execute=vi.fn(async (input: Parameters<ToolBrokerInternalCapabilityExecutor['execute']>[0])=>{
      const execution=await original(input)
      expect(input.resultFits?.(execution)).toBe(true)
      return execution
    })
    const service=createService({runs,sessions,rollout:recordingRollout(rec),
      graphs:workspaceReadGraphs(rec),gateway:{},executors:[executor]})
    vi.spyOn(service as any,'loadAgentSessionRunFacts').mockResolvedValue({agent_runtime:null,run_provenance:null})
    vi.spyOn(service as any,'shouldCancel').mockResolvedValue(false)
    const fit=vi.fn((_output:unknown)=>true)
    const output=await service.read({tenantId:'tenant-1',requestedBy:'user-1',toolBrokerSessionId:'session-1',
      intent:workspaceReadIntent(),workspaceResultFits:fit})
    expect(fit).toHaveBeenCalledTimes(1)
    const preview=fit.mock.calls[0]![0] as any
    expect(preview).toMatchObject({broker_run_id:output.broker_run_id,trace_id:output.trace_id,
      capability:output.capability,result:{records:output.result.records,coverage:output.result.coverage,
        provenance:output.result.provenance,warnings:output.result.warnings}})
    expect(preview.result.freshness.fetched_at).toBeTypeOf('string')
  })

  it('keeps the complete oversized signed Knowledge cursor in the Tool Broker run receipt', async () => {
    const scope={tenantId:randomUUID(),actorId:randomUUID()}
    const request={user:{tenantId:scope.tenantId,userId:scope.actorId,workspace:'workspace'},runId:randomUUID(),
      question:'the same knowledge search',area:'knowledge',view:'current',revision:randomUUID()}
    const ids=Array.from({length:136},()=>randomUUID())
    const resolvedIssues=Array.from({length:72},()=>`atomic_unit:${randomUUID()}`)
    const position={request,token:JSON.stringify({ids,examined:144,limitations:[
      'Ranked candidates left for source verification: 136. '+ 'Long source verification caveat. '.repeat(12),
      'Some original sources changed or became unavailable.',
    ],through:8}),through:8,incomplete:true,resolvedIssues}
    const claims={scope,adapter:'knowledge' as const,shape:'chat.knowledge.current.search',
      binding:readCursorBinding({question:request.question,view:'current',run:request.runId,count:8,area:'knowledge'}),revision:request.revision}
    const cursor=sealReadCursor({...claims,position})
    expect(cursor.length).toBeGreaterThan(4096)
    const rec=recorder(),runs=recordingRuns(rec),sessions=recordingSessions(rec)
    let received: string | undefined
    const executor: ToolBrokerInternalCapabilityExecutor={
      capability_id:WORKSPACE_READ_CAPABILITY_ID,capability_version:WORKSPACE_READ_CAPABILITY_VERSION,
      entity:WORKSPACE_READ_ENTITY,resource:'test.knowledge-cursor',
      canHandle:intent=>intent.capability_id===WORKSPACE_READ_CAPABILITY_ID,
      validateIntent:intent=>intent,readAvailability:()=>({available:true,unavailable_reason:null}),
      execute:vi.fn(async input=>{
        received=input.workspaceReadDeadline?.retainedCursor
        if (received) openStoredReadCursor({...claims,token:received,field:'knowledge_cursor'})
        return {status:'success',records:[],source_refs:[],limitations:[],complete_for_request:false,
          returned_count:8,examined_count:144,omitted_count:136,has_more:true,
          continuation:{supported:true,token:cursor},negative_claims_allowed:false,
          effective_query_terms:[],dropped_query_terms:[],order_by:'ranked',candidate_pool_limit:144}
      }),
    }
    const service=createService({runs,sessions,rollout:recordingRollout(rec),graphs:workspaceReadGraphs(rec),gateway:{},executors:[executor]})
    vi.spyOn(service as any,'loadAgentSessionRunFacts').mockResolvedValue({agent_runtime:null,run_provenance:null})
    vi.spyOn(service as any,'shouldCancel').mockResolvedValue(false)
    const output=await service.read({tenantId:'tenant-1',requestedBy:'user-1',toolBrokerSessionId:'session-1',
      intent:{...workspaceReadIntent(),workspace:{domain:'knowledge',answer_contract:'fact',read_mode:'search',question:request.question,rank_question:true}},
      workspaceReadDeadline:{retainedCursor:cursor,retain:()=>{}}} as never)
    const receipt=JSON.parse(JSON.stringify(runs.state.result_json))
    expect(received).toBe(cursor)
    expect(output.result.continuation.token).toBe(cursor)
    expect(receipt.result.continuation.token).toBe(cursor)
    expect(Buffer.byteLength(JSON.stringify(receipt))).toBeGreaterThan(4096)
    expect(openStoredReadCursor({...claims,token:cursor,field:'knowledge_cursor'})).toEqual(position)
  })


  it('shows every phase and stores none: the run row alone carries a read that completes', async () => {
    const rec = recorder(), runs = recordingRuns(rec), sessions = recordingSessions(rec)
    const pulse = vi.fn(async () => {})
    const { executor } = workspaceReadExecutor(rec)
    const service = createService({ runs: { ...runs, recordSemanticProgress: pulse }, sessions,
      rollout: recordingRollout(rec), graphs: workspaceReadGraphs(rec), gateway: {}, executors: [executor] })
    vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockResolvedValue({ agent_runtime: null, run_provenance: null })
    vi.spyOn(service as any, 'shouldCancel').mockResolvedValue(false)
    const phases: string[] = []
    await service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', toolBrokerSessionId: 'session-1',
      intent: workspaceReadIntent(), onProgress: async event => { phases.push(event.progressKey.split(':').at(-1)!) } })
    expect(phases).toEqual(['capability.resolving', 'provider.read.started', 'provider.response.normalizing'])
    expect(runs.appendEvent).not.toHaveBeenCalled()
    expect(pulse).not.toHaveBeenCalled()
    // The two writes that happen anyway say that the read is alive.
    expect(runs.createOrReplay.mock.calls[0]![0].semanticProgressAt).toBeInstanceOf(Date)
    expect(runs.transition.mock.calls.map(([args]) => [args.to, args.semanticProgressAt instanceof Date]))
      .toEqual([['waiting_for_provider', true], ['completed', false]])
    expect(runs.transition.mock.calls.at(-1)![0]).toMatchObject({ metrics: expect.any(Object), coverage: expect.any(Object) })
  })

  it.each([false, true])('binds a refreshed transcript tail to its actual receipt (continuation=%s)', async continuation => {
    const rec = recorder()
    const runs = recordingRuns(rec, { status: 'partial' }, { freshAfterTerminalReplay: true })
    const { executor, execute } = workspaceReadExecutor(rec)
    const service = createService({ runs, sessions: recordingSessions(rec), rollout: recordingRollout(rec),
      graphs: workspaceReadGraphs(rec), gateway: {}, executors: [{ ...executor, execute: async args => ({
        ...await execute(args), records: [{ messages: [{ content_token: 'signed-tail' }] }],
      }) }] })
    vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockResolvedValue({ agent_runtime: null, run_provenance: null })
    vi.spyOn(service as any, 'shouldCancel').mockResolvedValue(false)
    const request: ExecuteToolBrokerReadInput = {
      tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionRunId: 'agent-run-1', surface: 'chat',
      toolBrokerSessionId: 'session-1', chatThreadId: 'thread-1', idempotencyKey: 'logical-key',
      capabilityGraphSnapshotId: SNAPSHOT_ID, toolBrokerRunConstants: new ToolBrokerRunConstants('tenant-1', 'agent-run-1'),
      intent: { ...workspaceReadIntent(), workspace: { domain: 'chat', read_mode: 'transcript',
        answer_contract: 'fact', record_ref: 'chat_thread:source', ...(continuation ? { continuation_token: 'prior' } : {}) } },
    }
    const judge = async () => { throw Error('A transcript does not need a relevance decision') }
    const states: BrokerPagingState[] = []
    const persist = async (state: BrokerPagingState) => {
      states.push(restoreBrokerPagingState(JSON.parse(JSON.stringify(compactBrokerPagingState(state))))!)
    }
    const first = await executeBrokerPaging({ request, state: null, read: r => service.read(r), judge, persist })
    const actualKey = runs.createOrReplay.mock.calls[1]![0].idempotencyKey
    expect(actualKey).toMatch(/^toolbroker:fresh:/)
    expect(JSON.stringify(first)).not.toContain(actualKey)
    const state = states[0]!
    expect(state.rootTask.key).toBe('logical-key')
    expect(state.pending).toMatchObject([{ kind: 'content_of', runId: runs.state.id, readKey: actualKey }])
    const resume = (saved: BrokerPagingState, read: (input: ExecuteToolBrokerReadInput) => Promise<typeof first>) =>
      executeBrokerPaging({ request: { ...request, pageNext: true }, state: saved, read, judge, persist,
        reopenContent: async entry => entry.runId === runs.state.id && entry.readKey === actualKey
          ? brokerPagingContentTasks(entry.intent, runs.state.result_json) : [] })
    const read = vi.fn(async () => ({ ...first, result: { ...first.result, records: [{ body: 'authorized tail' }] } }))
    for (const patch of [{ readKey: 'logical-key' }, { runId: 'another-run' }]) {
      const wrong = structuredClone(state)
      Object.assign(wrong.pending[0]!, patch)
      await expect(resume(wrong, read)).rejects.toMatchObject({ error_class: 'PAGING_RECEIPT_UNAVAILABLE' })
    }
    expect(read).not.toHaveBeenCalled()
    const denied = new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: 'Revoked' })
    await expect(resume(state, async () => { throw denied })).rejects.toBe(denied)
    expect(states).toHaveLength(1)
    expect((await resume(state, read)).result.records).toEqual([{ body: 'authorized tail' }])
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(expect.objectContaining({
      intent: expect.objectContaining({ workspace: expect.objectContaining({ continuation_token: 'signed-tail' }) }),
    }), expect.anything())
  })

  it.each(['same', 'reordered selectors', 'different explicit key', 'different cursor', 'different actor', 'different thread', 'different session', 'cancelled follower'])(
    '5.46 shares only identical authorized pending continuations: %s', async variant => {
      const rec = recorder(), graphs = workspaceReadGraphs(rec), sessions = recordingSessions(rec)
      const { executor, execute } = workspaceReadExecutor(rec)
      const original = execute.getMockImplementation()!
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { entered = resolve })
      execute.mockImplementation(async input => { entered(); await gate; return original(input) })
      const constants = new ToolBrokerRunConstants('tenant-1', 'agent-run-1')
      const input = { tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionRunId: 'agent-run-1',
        toolBrokerSessionId: 'session-1', chatThreadId: 'thread-1',
        capabilityGraphSnapshotId: SNAPSHOT_ID, toolBrokerRunConstants: constants,
        intent: { ...workspaceReadIntent(), workspace: { ...workspaceReadIntent().workspace!, email_cursor: 'page-2' } } }
      const make = () => {
        const runs = recordingRuns(rec)
        const service = createService({ runs, sessions, rollout: recordingRollout(rec), graphs, gateway: {}, executors: [executor] })
        vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockResolvedValue({ agent_runtime: null, run_provenance: null })
        vi.spyOn(service as any, 'shouldCancel').mockResolvedValue(false)
        return { service, runs }
      }
      const first = make(), second = make()
      const pending = first.service.read(input)
      await started
      const following = { ...input,
        ...(variant === 'reordered selectors' ? { intent: { ...input.intent, workspace: Object.fromEntries(Object.entries(input.intent.workspace).reverse()) as typeof input.intent.workspace } } : {}),
        ...(variant === 'different explicit key' ? { idempotencyKey: 'another-explicit-read' } : {}),
        ...(variant === 'different actor' ? { requestedBy: 'user-2' } : {}),
        ...(variant === 'different thread' ? { chatThreadId: 'thread-2' } : {}),
        ...(variant === 'different session' ? { toolBrokerSessionId: 'session-2' } : {}),
        ...(variant === 'different cursor' ? { intent: { ...input.intent, workspace: { ...input.intent.workspace, email_cursor: 'page-3' } } } : {}),
        ...(variant === 'cancelled follower' ? { shouldCancel: async () => true } : {}),
      }
      const duplicate = second.service.read(following)
      // Attach the rejection handler before releasing the original read.
      const settled = duplicate.then(value => ({ value }), error => ({ error }))
      release()
      const output = await pending
      const joined = await settled
      const shared = variant === 'same' || variant === 'reordered selectors' || variant === 'cancelled follower'
      expect(execute).toHaveBeenCalledTimes(shared ? 1 : 2)
      expect(second.runs.createOrReplay).toHaveBeenCalledTimes(shared ? 0 : 1)
      if (variant === 'cancelled follower') expect(joined).toMatchObject({ error: { code: 'CANCELLED' } })
      else if (variant === 'same' || variant === 'reordered selectors') {
        expect(joined).toEqual({ value: output })
        expect((joined as { value: unknown }).value).not.toBe(output)
        // Settled results are not an in-memory cache.
        await second.service.read(input)
        expect(execute).toHaveBeenCalledTimes(2)
      }
    })

  it('passes the current loop to unpinned reads and stops a cancelled follower before creating a run', async () => {
    const rec = recorder(), graphs = workspaceReadGraphs(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const loop = new ToolBrokerRunConstants('tenant-1', 'agent-run-1')
    const controller = new AbortController()
    graphs.getWorkspaceReadPin = vi.fn(async () => {
      controller.abort(new Error('read cancelled during build'))
      return graphs.snapshot
    })
    const runs = recordingRuns(rec)
    const service = createService({ runs, rollout: recordingRollout(rec), graphs, gateway: {}, executors: [executor] })
    vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockResolvedValue({ agent_runtime: null, run_provenance: null })
    await expect(service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionRunId: 'agent-run-1',
      capabilityGraphSnapshotId: null, toolBrokerRunConstants: loop, signal: controller.signal,
      intent: { ...workspaceReadIntent(), capability_version: WORKSPACE_READ_CAPABILITY_VERSION } }))
      .rejects.toThrow('read cancelled during build')
    expect(graphs.getWorkspaceReadPin.mock.calls[0][2]).toEqual({ loop, runId: 'agent-run-1', actorId: 'user-1' })
    expect(graphs.getWorkspaceReadPin.mock.calls[0][2].loop).toBe(loop)
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('reuses the loop pin across new Broker services while keeping rollout and cancellation live', async () => {
    const rec = recorder(), graphs = workspaceReadGraphs(rec)
    const freeze = (value: object) => {
      Object.values(value).forEach(child => { if (child && typeof child === 'object') freeze(child) })
      Object.freeze(value)
    }
    freeze(graphs.snapshot)
    const { executor, execute } = workspaceReadExecutor(rec)
    const constants = new ToolBrokerRunConstants('tenant-1', 'agent-run-1')
    const input = { tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionRunId: 'agent-run-1',
      capabilityGraphSnapshotId: SNAPSHOT_ID, toolBrokerRunConstants: constants,
      intent: { ...workspaceReadIntent(), capability_version: WORKSPACE_READ_CAPABILITY_VERSION } }
    const make = () => {
      const runs = recordingRuns(rec), rollout = recordingRollout(rec)
      const service = createService({ runs, rollout, graphs, gateway: {}, executors: [executor] })
      vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockResolvedValue({ agent_runtime: null, run_provenance: null })
      const cancel = vi.spyOn(service as any, 'shouldCancel').mockResolvedValue(false)
      return { service, rollout, cancel, runs }
    }
    const first = make()
    await first.service.read(input)
    const concurrent = [make(), make()]
    await Promise.all(concurrent.map(({ service }) => service.read(input)))
    expect(execute).toHaveBeenCalledTimes(3)
    expect(graphs.getSnapshotById).toHaveBeenCalledTimes(1)
    expect(graphs.getCurrentSnapshot).not.toHaveBeenCalled()
    for (const { rollout, cancel } of [first, ...concurrent]) {
      expect(rollout.assertExecutionAllowed).toHaveBeenCalledTimes(3)
      expect(cancel).toHaveBeenCalledTimes(2)
    }
    const denied = make()
    denied.rollout.assertExecutionAllowed.mockRejectedValue(workspaceRolloutDecisionError({ stage: 'disabled', emergencyDisabled: true }))
    await expect(denied.service.read(input)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(denied.runs.createOrReplay).not.toHaveBeenCalled()
    const cancelled = make()
    cancelled.cancel.mockResolvedValue(true)
    await expect(cancelled.service.read(input)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(execute).toHaveBeenCalledTimes(3)
    expect(cancelled.runs.state.status).toBe('cancelled')
    const postDenied = make()
    const original = postDenied.rollout.assertExecutionAllowed.getMockImplementation()!
    postDenied.rollout.assertExecutionAllowed.mockImplementation(async (...args) => {
      if (postDenied.rollout.assertExecutionAllowed.mock.calls.length === 3) {
        throw workspaceRolloutDecisionError({ stage: 'disabled', emergencyDisabled: true })
      }
      return original(...args)
    })
    await expect(postDenied.service.read(input)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(execute).toHaveBeenCalledTimes(4)
    expect(postDenied.runs.state.status).toBe('failed')
    const postCancelled = make()
    postCancelled.cancel.mockResolvedValueOnce(false).mockResolvedValue(true)
    await expect(postCancelled.service.read(input)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(execute).toHaveBeenCalledTimes(5)
    expect(postCancelled.runs.state.status).toBe('cancelled')
    expect(postCancelled.runs.state.result_json).toBeNull()
    expect(graphs.getSnapshotById).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('takes the run facts of its own turn without a query, of any other run from the row (own run=%s)', async own => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const row = { id: runId, agent_loop_version: 'canonical', execution_mode: 'native',
      ingress_environment: 'demo', ingress_release_sha: 'ingress-sha', model_id: 'model-1',
      policy_id: 'policy-1', prompt_hash: 'prompt-1', tool_scope_hash: 'scope-1',
      last_worker_environment: 'demo', last_worker_release_sha: 'worker-1' }
    const executeTakeFirst = vi.fn(async () => ({ ...row }))
    const query: any = { select: () => query, where: () => query, executeTakeFirst }
    const service = new ToolBrokerService({ isTransaction: true, selectFrom: () => query } as any)
    const constants = new ToolBrokerRunConstants('tenant-1', own ? runId : 'another-run', row as never)
    const load = () => (service as any).loadAgentSessionRunFacts('tenant-1', runId, { tenantId: 'tenant-1',
      agentSessionRunId: runId, capabilityGraphSnapshotId: null, toolBrokerRunConstants: constants })
    await load()
    row.tool_scope_hash = 'scope-2'
    // Tools loaded during the turn change the hash. The next read names the new one.
    expect(await load()).toMatchObject({
      agent_runtime: { agent_loop_version: 'canonical', tool_scope_hash: 'scope-2', model_id: 'model-1', policy_id: 'policy-1' },
      run_provenance: { ingress_release_sha: 'ingress-sha', last_worker_release_sha: 'worker-1' } })
    expect(executeTakeFirst).toHaveBeenCalledTimes(own ? 0 : 2)
  })

  it.each([true, false])('attributes only the reader to reader_ms and fences terminal publication (source allowed=%s)', async allowed => {
    const rec = recorder(), runs = recordingRuns(rec), sessions = recordingSessions(rec)
    const rollout = recordingRollout(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const authority = { schema: 'sara.toolbroker.source-authorization.v1' as const,
      kind: 'source_set' as const, connector_targets: [], email_scopes: [{ owner_user_id: 'user-1',
        source_account_ids: ['account-1'], scope_digest: 'a'.repeat(64) }] }
    let clock = 0, readerReturned = false
    const values: Record<string, number> = {}
    const originalExecute = execute.getMockImplementation()!
    execute.mockImplementation(async args => {
      expect(values).not.toHaveProperty('reader_returned_offset_ms')
      const result = await originalExecute(args)
      clock += 29
      readerReturned = true
      return { ...result, sourceAuthorization: authority }
    })
    executor.authorizeSourceAuthorization = vi.fn(async () => { clock += 11; return allowed })
    const originalRollout = rollout.assertExecutionAllowed.getMockImplementation()!
    rollout.assertExecutionAllowed.mockImplementation(async (...args) => {
      if (readerReturned) {
        expect(values.reader_ms).toBe(29)
        expect(values.reader_returned_offset_ms).toBe(29)
        clock += 7
      }
      return originalRollout(...args)
    })
    const originalTransition = runs.transition.getMockImplementation()!
    runs.transition.mockImplementation(async args => {
      if (args.to === 'completed') { expect(allowed).toBe(true); clock += 17 }
      return originalTransition(args)
    })
    const originalAttach = sessions.attachBrokerRun.getMockImplementation()!
    sessions.attachBrokerRun.mockImplementation(async args => { clock += 23; return originalAttach(args) })
    const service = createService({ runs, sessions, rollout, graphs: workspaceReadGraphs(rec),
      gateway: {}, executors: [executor] })
    vi.spyOn(service as any, 'shouldCancel').mockImplementation(async () => {
      if (readerReturned) clock += 5
      return false
    })
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const pending = withStepTimings(values, () => service.read({ tenantId: 'tenant-1',
        requestedBy: 'user-1', toolBrokerSessionId: 'session-1', intent: workspaceReadIntent(),
        onProgress: async event => { if (event.progressKey.endsWith('provider.response.normalizing')) clock += 13 },
      }))
      if (allowed) {
        const output = await pending
        expect(output).not.toHaveProperty('runtime_timings')
        expect(runs.state.result_json).not.toHaveProperty('runtime_timings')
        expect(values).toMatchObject({ reader_ms: 29, reader_returned_offset_ms: 29,
          post_rollout: expect.any(Number), post_cancel: expect.any(Number) })
        // Overlapping awaits have inclusive elapsed spans, not additive exclusive CPU times.
        for (const [key, minimum] of Object.entries({ post_rollout: 7, post_cancel: 5, normalizing_progress: 13, source_authorization: 11,
          terminal_transition: 17, attach_session: 23 })) {
          expect(values[key]).toBeGreaterThanOrEqual(minimum)
        }
        expect(rec.log.indexOf('workspace.execute')).toBeLessThan(rec.log.indexOf('runs.transition:completed'))
        expect(rec.log.indexOf('runs.transition:completed')).toBeLessThan(rec.log.indexOf('sessions.attachBrokerRun:broker.read.completed'))
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
        expect(values).toMatchObject({ reader_ms: 29, reader_returned_offset_ms: 29,
          post_rollout: expect.any(Number), post_cancel: expect.any(Number) })
        expect(values.post_rollout).toBeGreaterThanOrEqual(7)
        expect(values.post_cancel).toBeGreaterThanOrEqual(5)
        expect(values.normalizing_progress).toBeGreaterThanOrEqual(13)
        expect(values.source_authorization).toBeGreaterThanOrEqual(11)
        expect(values.source_authorization_finished_offset_ms).toBeGreaterThanOrEqual(values.source_authorization_started_offset_ms!)
        expect(values).not.toHaveProperty('terminal_transition')
        expect(values).not.toHaveProperty('attach_session')
        expect(runs.transition.mock.calls.some(([args]) => args.to === 'completed')).toBe(false)
        expect(sessions.attachBrokerRun).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'broker.read.failed' }))
        expect(sessions.attachBrokerRun.mock.calls.some(([args]) => args.eventType === 'broker.read.completed')).toBe(false)
      }
    } finally { now.mockRestore() }
  })

  it.each([false, true])('refreshes cancellation beside pre-reader rollout and waits for both (cancelled=%s)', async cancelled => {
    const rec = recorder(), runs = recordingRuns(rec), rollout = recordingRollout(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const service = createService({ runs, rollout, graphs: workspaceReadGraphs(rec),
      gateway: {}, executors: [executor] })
    let releaseRollout!: () => void, cancellationStarted!: () => void
    const rolloutGate = new Promise<void>(resolve => { releaseRollout = resolve })
    const cancellationStart = new Promise<void>(resolve => { cancellationStarted = resolve })
    const original = rollout.assertExecutionAllowed.getMockImplementation()!
    let calls = 0
    rollout.assertExecutionAllowed.mockImplementation(async (...args) => {
      if (++calls === 2) await rolloutGate
      return original(...args)
    })
    vi.spyOn(service as any, 'shouldCancel').mockImplementation(async () => {
      cancellationStarted()
      return cancelled
    })
    const pending = service.read({ tenantId: 'tenant-1', requestedBy: 'user-1',
      intent: workspaceReadIntent(), onProgress: async event => {
        if (event.progressKey.endsWith('capability.resolving')) await rolloutGate
      } })
    // Attach rejection observation before opening either gate.
    const result = pending.then(value => ({ value }), error => ({ error }))
    await cancellationStart
    expect(execute).not.toHaveBeenCalled()
    expect(runs.transition.mock.calls.some(([args]) => args.to === 'waiting_for_provider')).toBe(false)
    releaseRollout()
    if (cancelled) {
      expect(await result).toMatchObject({ error: { code: 'CANCELLED' } })
      expect(execute).not.toHaveBeenCalled()
    } else {
      expect(await result).toHaveProperty('value')
      expect(execute).toHaveBeenCalledTimes(1)
    }
  })

  it('overlaps rollout and graph with run facts, without reusing another run facts', async () => {
    const rec = recorder(), runs = recordingRuns(rec), rollout = recordingRollout(rec)
    const graphs = workspaceReadGraphs(rec), { executor, execute } = workspaceReadExecutor(rec)
    const service = createService({ runs, rollout, graphs, gateway: {}, executors: [executor] })
    let factsStarted = false
    const originalRollout = rollout.assertExecutionAllowed.getMockImplementation()!
    rollout.assertExecutionAllowed.mockImplementation(async (...args) => {
      expect(factsStarted).toBe(true)
      return originalRollout(...args)
    })
    let graphStarted!: () => void
    let graphGate: Promise<void>
    const facts = vi.spyOn(service as any, 'loadAgentSessionRunFacts').mockImplementation(async (tenant, runId) => {
      expect(tenant).toBe('tenant-1')
      expect(runId).toMatch(/^agent-run-[12]$/)
      factsStarted = true
      await graphGate
      return { agent_runtime: null, run_provenance: null }
    })
    vi.spyOn(service as any, 'shouldCancel').mockResolvedValue(false)
    graphs.getCurrentSnapshot.mockImplementation(async () => {
      expect(factsStarted).toBe(true)
      graphStarted()
      return graphs.snapshot
    })
    for (const runId of ['agent-run-1', 'agent-run-2']) {
      factsStarted = false
      graphGate = new Promise(resolve => { graphStarted = resolve })
      await service.read({ tenantId: 'tenant-1', requestedBy: 'user-1',
        agentSessionRunId: runId, intent: workspaceReadIntent() })
    }
    expect(facts).toHaveBeenCalledTimes(2)
    expect(graphs.getCurrentSnapshot).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('overlaps reader progress and post fences, draining progress before return (cancelled=%s)', async cancelled => {
    const rec = recorder(), runs = recordingRuns(rec), rollout = recordingRollout(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const service = createService({ runs, rollout, graphs: workspaceReadGraphs(rec), gateway: {}, executors: [executor] })
    let releaseProgress!: () => void, releaseRollout!: () => void, cancellationStarted!: () => void
    const progressGate = new Promise<void>(resolve => { releaseProgress = resolve })
    const rolloutGate = new Promise<void>(resolve => { releaseRollout = resolve })
    const cancellationStart = new Promise<void>(resolve => { cancellationStarted = resolve })
    const original = rollout.assertExecutionAllowed.getMockImplementation()!
    rollout.assertExecutionAllowed.mockImplementation(async (...args) => {
      if (execute.mock.calls.length > 0) await rolloutGate
      return original(...args)
    })
    vi.spyOn(service as any, 'shouldCancel').mockImplementation(async () => {
      if (execute.mock.calls.length > 0) { cancellationStarted(); return cancelled }
      return false
    })
    let returned = false
    const result = service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: workspaceReadIntent(),
      onProgress: async event => { if (event.progressKey.endsWith('provider.read.started')) await progressGate },
    }).then(value => { returned = true; return { value } }, error => { returned = true; return { error } })
    await cancellationStart
    expect(execute).toHaveBeenCalledTimes(1)
    expect(returned).toBe(false)
    expect(runs.transition.mock.calls.some(([args]) => args.to === 'completed')).toBe(false)
    releaseRollout()
    await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(returned).toBe(false)
    releaseProgress()
    if (cancelled) {
      expect(await result).toMatchObject({ error: { code: 'CANCELLED' } })
      expect(runs.state.status).toBe('cancelled')
    } else {
      expect(await result).toHaveProperty('value')
      expect(runs.state.status).toBe('completed')
      expect(runs.appendEvent).not.toHaveBeenCalled()
    }
  })

  it('overlaps normalizing and terminal bookkeeping but waits for every durable boundary before return', async () => {
    const rec = recorder(), runs = recordingRuns(rec), sessions = recordingSessions(rec)
    const { executor } = workspaceReadExecutor(rec)
    const service = createService({ runs, sessions, rollout: recordingRollout(rec),
      graphs: workspaceReadGraphs(rec), gateway: {}, executors: [executor] })
    let releaseNormalizing!: () => void, releaseTerminal!: () => void, releaseSession!: () => void
    const normalizingGate = new Promise<void>(resolve => { releaseNormalizing = resolve })
    const terminalGate = new Promise<void>(resolve => { releaseTerminal = resolve })
    const sessionGate = new Promise<void>(resolve => { releaseSession = resolve })
    let terminalStarted!: () => void, sessionStarted!: () => void
    const terminalStart = new Promise<void>(resolve => { terminalStarted = resolve })
    const sessionStart = new Promise<void>(resolve => { sessionStarted = resolve })
    let normalizingStarted = false, returned = false
    const transition = runs.transition.getMockImplementation()!
    runs.transition.mockImplementation(async args => {
      if (args.to === 'completed') {
        expect(normalizingStarted).toBe(true)
        terminalStarted()
        await terminalGate
      }
      return transition(args)
    })
    const attach = sessions.attachBrokerRun.getMockImplementation()!
    sessions.attachBrokerRun.mockImplementation(async args => {
      expect(runs.state.status).toBe('completed')
      sessionStarted()
      await sessionGate
      return attach(args)
    })
    const values: Record<string, number> = {}
    const pending = withStepTimings(values, () => service.read({ tenantId: 'tenant-1', requestedBy: 'user-1',
      toolBrokerSessionId: 'session-1', intent: workspaceReadIntent(), onProgress: async event => {
        if (event.progressKey.endsWith('provider.response.normalizing')) {
          normalizingStarted = true
          await normalizingGate
        }
      },
    })).then(output => { returned = true; return output })
    await terminalStart
    expect(returned).toBe(false)
    expect(sessions.attachBrokerRun).not.toHaveBeenCalled()
    releaseTerminal()
    await sessionStart
    expect(returned).toBe(false)
    releaseSession()
    await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(returned).toBe(false) // normalizing is still pending, even after the session has the result
    releaseNormalizing()
    await pending
    expect(returned).toBe(true)
    for (const key of ['reader_ms', 'reader_returned_offset_ms', 'normalizing_progress',
      'terminal_transition', 'attach_session', 'broker.create_or_replay_ms',
      'broker.run_created_offset_ms', 'broker.ownership_ms', 'broker.session_active_ms',
      'broker.ownership_ready_offset_ms', 'broker.resolving_progress_ms', 'broker.pre_cancel_ms',
      'broker.pre_rollout_ms', 'broker.waiting_transition_ms', 'broker.reader_started_progress_ms',
      'reader_started_offset_ms']) {
      expect(values[key]).toBeGreaterThanOrEqual(0)
    }
    for (const key of ['broker.create_or_replay_ms', 'broker.ownership_ms', 'broker.session_active_ms',
      'broker.resolving_progress_ms', 'broker.pre_cancel_ms', 'broker.pre_rollout_ms',
      'broker.waiting_transition_ms', 'broker.reader_started_progress_ms', 'reader_ms',
      'broker.run_facts_wait_ms', 'broker.pre_cancel_wait_ms', 'broker.resolving_progress_wait_ms',
      'broker.post_cancel_wait_ms', 'broker.reader_started_progress_wait_ms',
      'post_cancel', 'post_rollout', 'normalizing_progress', 'terminal_transition',
      'attach_session']) {
      expect(values[`${key}_started_offset_ms`]).toBeGreaterThanOrEqual(0)
      expect(values[`${key}_finished_offset_ms`]).toBeGreaterThanOrEqual(values[`${key}_started_offset_ms`]!)
    }
    expect(values.terminal_transition_started_offset_ms).toBeGreaterThanOrEqual(values.reader_returned_offset_ms!)
    expect(values.attach_session_started_offset_ms).toBeGreaterThanOrEqual(values.terminal_transition_finished_offset_ms!)
    expect(values.normalizing_progress_finished_offset_ms).toBeGreaterThanOrEqual(values.attach_session_finished_offset_ms!)
    expect(runs.appendEvent).not.toHaveBeenCalled()
    expect(sessions.attachBrokerRun).toHaveBeenCalledTimes(1)
  })

  it('keeps a post-reader cancellation ahead of progress, source rights and terminal success', async () => {
    const rec = recorder(), runs = recordingRuns(rec), sessions = recordingSessions(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const service = createService({ runs, sessions, rollout: recordingRollout(rec),
      graphs: workspaceReadGraphs(rec), gateway: {}, executors: [executor] })
    const cancel = vi.spyOn(service as any, 'shouldCancel').mockImplementation(async () => execute.mock.calls.length > 0)
    await expect(service.read({ tenantId: 'tenant-1', requestedBy: 'user-1',
      toolBrokerSessionId: 'session-1', intent: workspaceReadIntent() })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(runs.state.status).toBe('cancelled')
    expect(runs.transition.mock.calls.some(([args]) => args.to === 'completed')).toBe(false)
    expect(runs.appendEvent.mock.calls.some(([args]) => args.eventType === 'provider.response.normalizing')).toBe(false)
    expect(sessions.attachBrokerRun.mock.calls.some(([args]) => args.eventType === 'broker.read.completed')).toBe(false)
  })

  it('returns and persists document continuation without fabricating read-adapter metadata', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const continuation = { supported: true, token: 'opaque-document-continuation' }
    const executor: ToolBrokerInternalCapabilityExecutor = {
      capability_id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
      capability_version: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
      entity: SARA_DOCUMENT_RETRIEVAL_ENTITY,
      resource: SARA_DOCUMENT_RETRIEVAL_RESOURCE,
      canHandle: (intent) => intent.capability_id === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
      validateIntent: (intent) => intent,
      readAvailability: () => ({ available: true, unavailable_reason: null }),
      execute: vi.fn(async () => ({
        status: 'partial' as const,
        records: [],
        source_refs: [],
        limitations: ['Additional matching documents exist.'],
        complete_for_request: false,
        returned_count: 0,
        examined_count: 0,
        omitted_count: 0,
        has_more: true,
        negative_claims_allowed: false,
        effective_query_terms: [],
        dropped_query_terms: [],
        order_by: 'created_at',
        candidate_pool_limit: 2,
        continuation,
      })),
    }
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway: {},
      executors: [executor],
    })

    const output = await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: {
        operation: 'read',
        capability_id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
        entity: SARA_DOCUMENT_RETRIEVAL_ENTITY,
        mode: 'search',
        count: 2,
        coverage_goal: 'bounded',
        result_level: 'preview',
        sort: { semantic_field: 'created_at', direction: 'desc' },
      },
    })

    expect(output.result.continuation).toEqual(continuation)
    expect(output.result).not.toHaveProperty('read_adapter_meta')
    expect(runs.state.result_json).toMatchObject({ result: { continuation } })
  })

  it('returns and persists the exact continuation produced by Atomic Context', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const continuationRef = 'b'.repeat(64)
    const execute = vi.fn(async () => ({
      profile: 'current',
      rollout_cell_id: 'atomic-context.current',
      context: {
        schema: 'sara.atomic-context-result.v1',
        status: 'partial',
        subject_refs: [{ object_ref_id: '44444444-4444-4444-8444-444444444444' }],
        coverage: {
          status: 'partial',
          scanned_head_count: 25,
          continuation_available: true,
          limitations: ['The bounded page has more verified facts.'],
        },
        omitted_count: 3,
        continuation_ref: continuationRef,
        limitations: [],
      },
    }))
    const executor = new SaraAtomicContextReadInternalExecutor(async () => ({ execute }))
    const graphs: any = recordingGraphs(rec)
    graphs.snapshot.input_versions.capability_cards.push({
      id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      version: SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION,
      schema: 'sara.toolbroker.capability-card.v2',
      adapter: PINNED_ADAPTER,
    })
    graphs.snapshot.snapshot.atomic_context_read = {
      id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      version: SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION,
      available: true,
      unavailable_reason: null,
    }
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs,
      gateway: {},
      executors: [executor],
    })

    const output = await service.read({
      tenantId: '11111111-1111-4111-8111-111111111111',
      requestedBy: '22222222-2222-4222-8222-222222222222',
      intent: {
        operation: 'read',
        capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
        entity: SARA_ATOMIC_CONTEXT_ENTITY,
        mode: 'read',
        object_ref_id: '44444444-4444-4444-8444-444444444444',
        profile: 'current',
        count: 25,
        coverage_goal: 'bounded',
        result_level: 'preview',
      },
    })

    expect(output.result).toMatchObject({
      status: 'partial',
      continuation: { supported: true, token: continuationRef },
      coverage: { status: 'partial', has_more: true, negative_claims_allowed: false },
    })
    expect(runs.state.result_json).toMatchObject({
      result: { continuation: { supported: true, token: continuationRef } },
    })
  })

  it('creates and links a durable Broker run before reviewed public-web search starts', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const sessions = recordingSessions(rec)
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      sessions,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const output = await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      toolBrokerSessionId: 'session-web-1',
      surface: 'chat',
      intent: publicWebIntent(),
    })

    expect(rec.log.indexOf(`runs.create:${SARA_PUBLIC_WEB_CAPABILITY_ID}`)).toBeGreaterThan(-1)
    expect(rec.log.indexOf(`runs.create:${SARA_PUBLIC_WEB_CAPABILITY_ID}`)).toBeLessThan(
      rec.log.indexOf('gateway.search')
    )
    expect(runs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityId: SARA_PUBLIC_WEB_CAPABILITY_ID,
        capabilityVersion: SARA_PUBLIC_WEB_CAPABILITY_VERSION,
        capabilityGraphSnapshotId: SNAPSHOT_ID,
        surface: 'chat',
      })
    )
    expect(sessions.markBrokerRunActive).toHaveBeenCalled()
    expect(sessions.attachBrokerRun).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'broker.read.completed' })
    )
    expect(gateway.search).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'current public report', limit: 5 }),
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
    expect(output.result).toMatchObject({
      status: 'partial',
      records: [
        expect.objectContaining({
          entity: 'web',
          url: 'https://example.org/current-report',
          snippet: 'A current, public report.',
        }),
      ],
      coverage: { negative_claims_allowed: false },
      provenance: { resource: 'sara.public-web' },
    })
  })

  it('persists the real public-page continuation produced by the reviewed executor', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const gateway = publicWebGateway(rec)
    const cursor = 'opaque-public-page-continuation'
    gateway.readPage.mockResolvedValue({
      status: 'ok',
      url: 'https://example.org/current-report',
      final_url: 'https://example.org/current-report',
      content_type: 'text/html',
      title: 'Reviewed public source',
      text: 'First bounded public source range.',
      metadata: {
        fetched_at: '2026-09-09T07:00:00.000Z',
        content_length_bytes: 900,
        text_length_chars: 500,
        extraction_method: 'http_html',
      },
      links: [],
      warnings: ['text_truncated'],
      cursor,
    })
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      sessions: recordingSessions(rec),
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const output = await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: publicWebIntent({
        mode: 'page_read',
        query: undefined,
        url: 'https://example.org/current-report',
      }),
    })

    expect(output.result).toMatchObject({
      status: 'partial',
      continuation: { supported: true, token: cursor },
      coverage: { has_more: true, negative_claims_allowed: false },
    })
    expect(runs.state.result_json).toMatchObject({
      result: { continuation: { supported: true, token: cursor } },
    })
    expect(gateway.readPage).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.org/current-report' }),
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
  })

  it('rejects a web search absent from the pinned mode surface before starting a run', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const gateway = publicWebGateway(rec)
    const graphs = recordingGraphs(rec)
    ;(graphs.snapshot.snapshot.public_web as any).modes = ['page_read']
    ;(graphs.snapshot.snapshot.public_web as any).coverage.search_available = false
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs,
      gateway,
      sessions: recordingSessions(rec),
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    await expect(
      service.read({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        toolBrokerSessionId: 'session-web-page-only',
        intent: publicWebIntent(),
      })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
    expect(runs.create).not.toHaveBeenCalled()
    expect(gateway.search).not.toHaveBeenCalled()
  })

  it('freshly re-executes a backed public-web replay without exact source authority', async () => {
    const rec = recorder()
    const runs = recordingRuns(
      rec,
      {
        status: 'completed',
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          partial: true,
          status: 'partial',
          backing: { asset_version_id: 'version-1' },
        },
        resolved_result: { broker_run_id: 'broker-run-internal-1' },
      },
      { freshAfterTerminalReplay: true }
    )
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const output = await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: publicWebIntent(),
    })

    expect(output.broker_run_id).toBe('broker-run-internal-2')
    expect(runs.resolvePersistedResult).not.toHaveBeenCalled()
    expect(gateway.search).toHaveBeenCalledTimes(1)
    expect(gateway.readPage).not.toHaveBeenCalled()
  })

  it.each([
    [
      'task retrieval',
      SARA_TASK_RETRIEVAL_CAPABILITY_ID,
      SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
      SARA_TASK_RETRIEVAL_ENTITY,
      {
        operation: 'read',
        capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
        entity: SARA_TASK_RETRIEVAL_ENTITY,
        mode: 'search',
        count: 1,
        result_level: 'preview',
        sort: { semantic_field: 'due_at', direction: 'asc' },
      },
    ],
    [
      'atomic context',
      SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
      SARA_ATOMIC_CONTEXT_CAPABILITY_VERSION,
      SARA_ATOMIC_CONTEXT_ENTITY,
      {
        operation: 'read',
        capability_id: SARA_ATOMIC_CONTEXT_CAPABILITY_ID,
        entity: SARA_ATOMIC_CONTEXT_ENTITY,
        mode: 'read',
        object_ref_id: '44444444-4444-4444-8444-444444444444',
        profile: 'current',
        count: 1,
        result_level: 'preview',
      },
    ],
    [
      'document retrieval',
      SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
      SARA_DOCUMENT_RETRIEVAL_CAPABILITY_VERSION,
      SARA_DOCUMENT_RETRIEVAL_ENTITY,
      {
        operation: 'read',
        capability_id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
        entity: SARA_DOCUMENT_RETRIEVAL_ENTITY,
        mode: 'search',
        count: 1,
        result_level: 'preview',
        sort: { semantic_field: 'created_at', direction: 'desc' },
      },
    ],
    [
      'note retrieval',
      SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
      SARA_NOTE_RETRIEVAL_CAPABILITY_VERSION,
      SARA_NOTE_RETRIEVAL_ENTITY,
      {
        operation: 'read',
        capability_id: SARA_NOTE_RETRIEVAL_CAPABILITY_ID,
        entity: SARA_NOTE_RETRIEVAL_ENTITY,
        mode: 'search',
        count: 1,
        query: 'status',
        result_level: 'preview',
        sort: { semantic_field: 'updated_at', direction: 'desc' },
      },
    ],
    [
      'public web',
      SARA_PUBLIC_WEB_CAPABILITY_ID,
      SARA_PUBLIC_WEB_CAPABILITY_VERSION,
      SARA_PUBLIC_WEB_ENTITY,
      publicWebIntent(),
    ],
    [
      'workspace read',
      WORKSPACE_READ_CAPABILITY_ID,
      WORKSPACE_READ_CAPABILITY_VERSION,
      WORKSPACE_READ_ENTITY,
      {
        operation: 'read',
        capability_id: WORKSPACE_READ_CAPABILITY_ID,
        entity: WORKSPACE_READ_ENTITY,
        mode: 'search',
        count: 1,
        result_level: 'preview',
        workspace: { domain: 'contacts', read_mode: 'list', question: 'List contacts.' },
      },
    ],
  ] as Array<[string, string, string, string, ToolBrokerIntent]>)(
    'freshly re-executes a legacy inline %s replay without source metadata',
    async (_label, capabilityId, capabilityVersion, entity, intent) => {
      const rec = recorder()
      const runs = recordingRuns(
        rec,
        {
          status: 'completed',
          result_json: {
            broker_run_id: 'broker-run-internal-1',
            trace_id: 'trace-internal-1',
            result: { status: 'success', records: [], coverage: {} },
          },
        },
        { freshAfterTerminalReplay: true }
      )
      const replay = freshFallbackExecutor({
        capabilityId,
        capabilityVersion,
        entity,
        intent,
      })
      const graphs: any = recordingGraphs(rec)
      graphs.snapshot.input_versions.capability_cards.push({
        id: capabilityId,
        version: capabilityVersion,
        schema: 'sara.toolbroker.capability-card.v2',
        adapter: PINNED_ADAPTER,
      })
      const service = createService({
        runs,
        rollout: recordingRollout(rec),
        graphs,
        gateway: replay.gateway,
        executors: [replay.executor],
      })

      const output = await service.read({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        agentSessionId: 'agent-session-1',
        agentSessionRunId: 'agent-session-run-1',
        intent,
      })

      expect(output.broker_run_id).toBe('broker-run-internal-2')
      expect(replay.executor.execute).toHaveBeenCalledTimes(1)
      expect(replay.gateway.read).toHaveBeenCalledTimes(1)
      expect(runs.resolvePersistedResult).not.toHaveBeenCalled()
      expect(runs.createOrReplay).toHaveBeenCalledTimes(2)
      const [storedKey, freshKey] = runs.createOrReplay.mock.calls.map(
        ([call]) => call.idempotencyKey
      )
      expect(freshKey).not.toBe(storedKey)
      expect(freshKey).toMatch(/^toolbroker:fresh:[0-9a-f-]{36}$/)
      expect(runs.createOrReplay.mock.calls[1]![0]).toMatchObject({
        requestedBy: 'user-1',
        agentSessionId: 'agent-session-1',
        agentSessionRunId: 'agent-session-run-1',
        serverRunLineage: { kind: 'agent_session_run', runId: 'agent-session-run-1' },
      })
      expect(output.fresh_reexecution).toEqual({
        re_read_at: output.result.freshness.fetched_at,
        stored_result_reused: false,
        message: `Re-read at ${output.result.freshness.fetched_at}, stored result not reused.`,
      })
      expect((runs.state.result_json as any).fresh_reexecution).toEqual(output.fresh_reexecution)
      expect(output.result.warnings).not.toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('stored result not reused') })
      )
    }
  )

  it('denies workspace.read before durable admission when rollout is disabled', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const rollout = workspaceRollout(rec, { call: 1, stage: 'disabled' })
    const service = createService({
      runs,
      rollout,
      graphs: workspaceReadGraphs(rec),
      gateway: {},
      executors: [executor],
    })

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: workspaceReadIntent() })
    ).rejects.toMatchObject({ code: 'TOOL_DISABLED' })

    expect(rollout.assertExecutionAllowed).toHaveBeenCalledTimes(1)
    expect(runs.createOrReplay).not.toHaveBeenCalled()
    expect(runs.create).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    { boundary: 'after durable create', call: 2, stage: 'disabled' as const },
    { boundary: 'after executor starts', call: 3, stage: 'shadow' as const },
  ])(
    'finishes the admitted workspace.read when ordinary rollout changes $boundary',
    async ({ call, stage }) => {
      const rec = recorder()
      const runs = recordingRuns(rec)
      const { executor, execute } = workspaceReadExecutor(rec)
      const rollout = workspaceRollout(rec, { call, stage })
      const service = createService({
        runs,
        rollout,
        graphs: workspaceReadGraphs(rec),
        gateway: {},
        executors: [executor],
      })

      const output = await service.read({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        intent: workspaceReadIntent(),
      })

      expect(rollout.assertExecutionAllowed).toHaveBeenCalledTimes(3)
      expect(runs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          capabilityId: WORKSPACE_READ_CAPABILITY_ID,
          capabilityVersion: WORKSPACE_READ_CAPABILITY_VERSION,
        })
      )
      expect(rec.log.indexOf(`runs.create:${WORKSPACE_READ_CAPABILITY_ID}`)).toBeLessThan(
        rec.log.indexOf('workspace.execute')
      )
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          requestedBy: 'user-1',
          intent: expect.objectContaining({
            workspace: {
              domain: 'email',
              answer_contract: 'list',
              participants: [{ name: 'Ada' }],
              direction: 'inbound',
              count: 2,
              order_by: 'newest_first',
              question: 'List recent messages from Ada.',
            },
          }),
        })
      )
      expect(execute.mock.calls[0]![0].signal.aborted).toBe(false)
      expect(runs.isCancellationRequested).toHaveBeenCalled()
      expect(output.result.provenance.source_refs).toEqual(['email_message:message-1'])
      expect(runs.state.status).toBe('completed')
      expect(runs.state.result_json).toMatchObject({
        result: { provenance: { source_refs: ['email_message:message-1'] } },
      })
    }
  )

  it('discards a workspace.read result when emergency rollout disable activates in flight', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const { executor, execute } = workspaceReadExecutor(rec)
    const rollout = workspaceRollout(rec, {
      call: 3,
      stage: 'disabled',
      emergencyDisabled: true,
    })
    const service = createService({
      runs,
      rollout,
      graphs: workspaceReadGraphs(rec),
      gateway: {},
      executors: [executor],
    })

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: workspaceReadIntent() })
    ).rejects.toMatchObject({
      code: 'TOOL_DISABLED',
      safe_details: { emergency_disabled: true },
    })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(runs.state.status).toBe('failed')
    expect(runs.state.result_json).toBeNull()
    expect(runs.state.error_json).toMatchObject({ code: 'TOOL_DISABLED' })
  })

  it('bounds a cancelled fresh re-execution to one new durable attempt', async () => {
    const rec = recorder()
    const intent: ToolBrokerIntent = {
      operation: 'read',
      capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
      entity: SARA_TASK_RETRIEVAL_ENTITY,
      mode: 'search',
      count: 1,
      result_level: 'preview',
      sort: { semantic_field: 'due_at', direction: 'asc' },
    }
    const runs = recordingRuns(
      rec,
      {
        status: 'completed',
        result_json: { broker_run_id: 'broker-run-internal-1' },
      },
      { freshAfterTerminalReplay: true }
    )
    const replay = freshFallbackExecutor({
      capabilityId: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
      capabilityVersion: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
      entity: SARA_TASK_RETRIEVAL_ENTITY,
      intent,
    })
    vi.mocked(replay.executor.execute).mockRejectedValue(
      new ToolBrokerError({
        code: 'CANCELLED',
        message: 'Fresh read was cancelled.',
        provider: SARA_INTERNAL_PROVIDER,
        entity: SARA_TASK_RETRIEVAL_ENTITY,
      })
    )
    const graphs: any = recordingGraphs(rec)
    graphs.snapshot.input_versions.capability_cards.push({
      id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
      version: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
      schema: 'sara.toolbroker.capability-card.v2',
      adapter: PINNED_ADAPTER,
    })
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs,
      gateway: replay.gateway,
      executors: [replay.executor],
    })

    await expect(
      service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent })
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(runs.createOrReplay).toHaveBeenCalledTimes(2)
    expect(replay.executor.execute).toHaveBeenCalledTimes(1)
    expect(replay.gateway.read).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'timed_out'] as const)(
    'does not fresh-execute an already terminal %s run',
    async (status) => {
      const rec = recorder()
      const replay = freshFallbackExecutor({
        capabilityId: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
        capabilityVersion: SARA_TASK_RETRIEVAL_CAPABILITY_VERSION,
        entity: SARA_TASK_RETRIEVAL_ENTITY,
        intent: {
          operation: 'read',
          capability_id: SARA_TASK_RETRIEVAL_CAPABILITY_ID,
          entity: SARA_TASK_RETRIEVAL_ENTITY,
          mode: 'search',
          count: 1,
          result_level: 'preview',
          sort: { semantic_field: 'due_at', direction: 'asc' },
        },
      })
      const graphs: any = recordingGraphs(rec)
      graphs.snapshot.input_versions.capability_cards.push({
        id: replay.executor.capability_id,
        version: replay.executor.capability_version,
        schema: 'sara.toolbroker.capability-card.v2',
        adapter: PINNED_ADAPTER,
      })
      const runs = recordingRuns(rec, { status })
      const service = createService({
        runs,
        rollout: recordingRollout(rec),
        graphs,
        gateway: replay.gateway,
        executors: [replay.executor],
      })

      await expect(
        service.read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: replay.intent })
      ).rejects.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
      expect(runs.createOrReplay).toHaveBeenCalledTimes(1)
      expect(replay.executor.execute).not.toHaveBeenCalled()
      expect(replay.gateway.read).not.toHaveBeenCalled()
    }
  )

  describe('a workspace page cancelled with its program', () => {
    function resume(existing: Partial<NonNullable<Parameters<typeof recordingRuns>[1]>> = {}, rollout?: unknown) {
      const rec = recorder()
      const runs = recordingRuns(rec, { status: 'cancelled', requested_by: 'user-1', ...existing }, { freshAfterTerminalReplay: true })
      const { executor, execute } = workspaceReadExecutor(rec)
      const service = createService({ runs, rollout: rollout ?? workspaceRollout(rec), graphs: workspaceReadGraphs(rec),
        gateway: {}, executors: [executor] })
      const read = (input: Partial<ExecuteToolBrokerReadInput> = {}) => service.read({ tenantId: 'tenant-1', requestedBy: 'user-1',
        idempotencyKey: 'pending-page', intent: workspaceReadIntent(), workspaceReadDeadline: { retain: () => {} }, ...input } as never)
      return { runs, execute, read }
    }

    it('runs once again under a fresh receipt with a new admission', async () => {
      const f = resume()
      const output = await f.read()
      expect(output.result.records).toHaveLength(1)
      expect(f.execute).toHaveBeenCalledTimes(1)
      expect(f.runs.createOrReplay).toHaveBeenCalledTimes(2)
      const [first, second] = f.runs.createOrReplay.mock.calls.map(([input]) => input.idempotencyKey)
      expect(second).toMatch(/^toolbroker:fresh:/)
      expect(second).not.toBe(first)
      expect(output.broker_run_id).toBe('broker-run-internal-2')
    })

    it('reads nothing when the right was withdrawn after the cancellation', async () => {
      const f = resume({}, workspaceRollout(recorder(), { call: 2, stage: 'disabled', emergencyDisabled: true }))
      await expect(f.read()).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
      expect(f.execute).not.toHaveBeenCalled()
    })

    it('never re-runs the page of another requester', async () => {
      const f = resume({ requested_by: 'user-2' })
      await expect(f.read()).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
      expect(f.runs.createOrReplay).toHaveBeenCalledTimes(1)
      expect(f.execute).not.toHaveBeenCalled()
    })

    it('stays cancelled when the user stopped the turn', async () => {
      const abort = new AbortController()
      const f = resume()
      const create = f.runs.createOrReplay.getMockImplementation()!
      f.runs.createOrReplay.mockImplementationOnce(async (...input: Parameters<typeof create>) => {
        const run = await create(...input)
        abort.abort(new Error('turn stopped'))
        return run
      })
      await expect(f.read({ signal: abort.signal })).rejects.toThrow('turn stopped')
      expect(f.runs.createOrReplay).toHaveBeenCalledTimes(1)
      expect(f.execute).not.toHaveBeenCalled()
    })

    it.each([['timed_out', {}], ['cancelled', { workspaceReadDeadline: undefined }]])(
      'keeps every other terminal run closed (%s)', async (status, input) => {
        const f = resume({ status })
        await expect(f.read(input)).rejects.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
        expect(f.execute).not.toHaveBeenCalled()
      })
  })

  it('replays the original typed public-web failure without re-running provider work', async () => {
    const rec = recorder()
    const storedError = {
      name: 'ToolBrokerError',
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'The public search provider request failed.',
      retryable: true,
      provider: SARA_INTERNAL_PROVIDER,
      entity: SARA_PUBLIC_WEB_ENTITY,
      field: null,
      safe_details: { search_provider: 'brave' },
    }
    const runs = recordingRuns(rec, { status: 'failed', error_json: storedError })
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({
        tenantId: 'tenant-1',
        idempotencyKey: 'same-public-web-read',
        surface: 'chat',
        intent: publicWebIntent(),
      })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toBeInstanceOf(ToolBrokerError)
    expect(thrown).toMatchObject({
      code: storedError.code,
      message: storedError.message,
      retryable: storedError.retryable,
      provider: storedError.provider,
      entity: storedError.entity,
      safe_details: storedError.safe_details,
    })
    expect(thrown).not.toMatchObject({ code: 'PRIOR_RUN_TERMINAL' })
    expect(gateway.search).not.toHaveBeenCalled()
    expect(gateway.readPage).not.toHaveBeenCalled()
    expect(runs.transition).not.toHaveBeenCalled()
  })

  it('rejects a requested public-web version that differs from the pinned card before execution', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({
        tenantId: 'tenant-1',
        intent: publicWebIntent({ capability_version: '9.9.9' }),
      })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      field: 'capability_version',
      retryable: false,
    })
    expect(gateway.search).not.toHaveBeenCalled()
    expect(runs.create).not.toHaveBeenCalled()
  })

  it('persists the canonical envelope when session linkage fails before a public-web read', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const sessions: any = recordingSessions(rec)
    sessions.markBrokerRunActive.mockRejectedValue(new Error('session link failed'))
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      sessions,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        toolBrokerSessionId: 'session-1',
        intent: publicWebIntent(),
      })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toMatchObject({
      code: 'INVALID_EXECUTION_CONTEXT',
      runtime_retryable: true,
      planner_retryable: true,
    })
    expect(runs.state.error_json).toMatchObject({
      schema: 'sara.tool-broker-error.v2',
      recovery: { strategy: 'start_a_new_semantic_read', automatic: false },
    })
  })

  it('redacts an unexpected public-web provider failure in the persisted Broker error', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const gateway = publicWebGateway(rec)
    gateway.search.mockRejectedValueOnce(new Error('provider api_key=super-secret-token-value'))
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: publicWebIntent() })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      provider: null,
      entity: null,
      retryable: true,
      message: 'Public web search failed.',
      raw_message: null,
    })
    expect(runs.state.error_json).not.toHaveProperty('raw_message')
    expect(JSON.stringify({ thrown, persisted: runs.state.error_json })).not.toContain(
      'super-secret-token-value'
    )
  })

  it('uses a requested public-web graph snapshot without reloading the current graph', async () => {
    const rec = recorder()
    const graphs = recordingGraphs(rec)
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs: recordingRuns(rec),
      rollout: recordingRollout(rec),
      graphs,
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    await service.read({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      capabilityGraphSnapshotId: SNAPSHOT_ID,
      intent: publicWebIntent(),
    })

    expect(graphs.getSnapshotById).toHaveBeenCalledWith('tenant-1', SNAPSHOT_ID)
    expect(graphs.getCurrentSnapshot).not.toHaveBeenCalled()
  })

  it('refuses a concurrent public-web read without touching the sibling run', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec, { status: 'planning' })
    const gateway = publicWebGateway(rec)
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({
        tenantId: 'tenant-1',
        idempotencyKey: 'same-public-web-read',
        surface: 'chat',
        intent: publicWebIntent(),
      })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toMatchObject({
      code: 'RUN_ALREADY_ACTIVE',
      retryable: true,
      safe_details: { broker_run_id: 'broker-run-internal-1', status: 'planning' },
    })
    expect(gateway.search).not.toHaveBeenCalled()
    expect(runs.transition).not.toHaveBeenCalled()
  })

  it('does not leave a public-web run planning when bookkeeping fails before execution', async () => {
    const rec = recorder()
    const runs = recordingRuns(rec)
    const gateway = publicWebGateway(rec)
    const registrationFailure = new Error('abort registry unavailable')
    const service = createService({
      runs,
      rollout: recordingRollout(rec),
      graphs: recordingGraphs(rec),
      gateway,
      aborts: {
        register: vi.fn(() => {
          throw registrationFailure
        }),
        release: vi.fn(),
        abort: vi.fn(),
      },
      executors: [new SaraPublicWebInternalExecutor(gateway)],
    })

    const thrown = await service
      .read({ tenantId: 'tenant-1', requestedBy: 'user-1', intent: publicWebIntent() })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toBe(registrationFailure)
    expect(gateway.search).not.toHaveBeenCalled()
    expect(runs.transition).toHaveBeenCalledWith(
      expect.objectContaining({ from: ['created', 'planning'], to: 'failed' })
    )
    expect(runs.state.status).toBe('failed')
  })
})

describe('internal and provider dispatch are disjoint', () => {
  const providerIntents: Array<[string, ToolBrokerIntent]> = [
    [
      'Moco invoice',
      {
        operation: 'read',
        provider: 'moco',
        entity: 'invoice',
        mode: 'latest_n',
        count: 3,
        result_level: 'preview',
      },
    ],
    [
      'Pipedrive contact',
      {
        operation: 'read',
        provider: 'pipedrive',
        entity: 'contact',
        mode: 'search',
        query: 'x',
        result_level: 'preview',
      },
    ],
  ]

  it.each(providerIntents)('no internal executor claims the %s intent', (_name, intent) => {
    for (const executor of defaultToolBrokerInternalCapabilityExecutors(undefined)) {
      expect(executor.canHandle(intent)).toBe(false)
    }
  })
})

describe('the production Atomic Context gateway is resolved lazily', () => {
  it('imports AtomicUnitProductionRuntime dynamically, never at module scope', async () => {
    const source = await readFile(
      path.resolve(__dirname, 'internal/InternalCapabilityExecutors.ts'),
      'utf8'
    )
    const valueImports = [
      ...source.matchAll(/^import\s+(?!type\b)[\s\S]*?\sfrom\s+'([^']+)'/gmu),
    ].map((match) => match[1])

    expect(valueImports).not.toContain('../../services/atomic-units/AtomicUnitProductionRuntime')
    expect(source).toContain("import('../../services/atomic-units/AtomicUnitProductionRuntime')")
  })
})

// Exercise the model-facing Chat tool, the actual Broker, and the existing SQL text reader together.
describe('exact attached text through the canonical Broker-only Chat tool', () => {
  const tenant = '11111111-1111-4111-8111-111111111111'
  const owner = '22222222-2222-4222-8222-222222222222'
  const other = '99999999-9999-4999-8999-999999999999'
  const asset = '44444444-4444-4444-8444-444444444444'
  const version = '55555555-5555-4555-8555-555555555555'
  const latest = '66666666-6666-4666-8666-666666666666'
  const thread = '77777777-7777-4777-8777-777777777777'

  async function fixture(
    options: {
      text?: string
      user?: string
      requestTenant?: string
      privateCapture?: boolean
      mail?: boolean
      shared?: boolean
      coverage?: string
      noAi?: boolean
    } = {}
  ) {
    const { createHash } = await import('node:crypto')
    const { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
      await import('kysely')
    const { SaraAssetTextReadInternalExecutor } =
      await import('./internal/InternalCapabilityExecutors')
    const { executeCanonicalAgentTool } =
      await import('../ai-employees/canonical/tools/executor/index')
    const { ToolBrokerSessionService } = await import('./ToolBrokerSessionService')
    const runtime = await import('./runtime')
    const text = options.text ?? 'transcript '.repeat(842).slice(0, 8420)
    let hash = createHash('sha256').update(text).digest('hex')
    const rec = recorder()
    const statements: any[] = []
    const actor = options.user ?? owner
    const requestTenant = options.requestTenant ?? tenant
    const connection = {
      async executeQuery(query: any) {
        statements.push(query)
        const params = query.parameters
        if (query.sql.includes('from "chat_threads"'))
          return { rows: [{ visibility: options.shared ? 'tenant' : 'private' }] }
        if (query.sql.includes('FROM public.integration_account ia'))
          return { rows: [{ id: 'owned-mailbox' }] }
        if (query.sql.includes('from "assets"')) {
          rec.note('source.asset.read')
          expect(query.sql).toContain('"work_capture_id"')
          expect(query.sql).toContain('"owner_id"')
          expect(query.sql).toMatch(/"assets"\."work_capture_id" IS NULL OR\s+"assets"\."owner_id" = \$\d+::uuid/)
          expect(query.sql).toContain('where "tenant_id" =')
          expect(query.sql).toContain('and "id" =')
          expect(query.sql).toContain('"deleted_at" is null')
          expect(params).toContain(asset)

          expect(query.sql).toContain('mail_attachment.asset_id')
          if (!options.shared) expect(query.sql).toContain('owned_attachment')
          expect(params).toContain(requestTenant)
          expect(params).toContain(actor)
          const allowed =
            requestTenant === tenant &&
            (!options.privateCapture || actor === owner) &&
            (!options.mail || (actor === owner && !options.shared))
          return {
            rows: allowed
              ? [
                  {
                    id: asset,
                    tenant_id: tenant,
                    owner_id: owner,
                    current_version: 20,
                    status: 'ready',
                    no_ai_usage: options.noAi ?? false,
                    mime: 'text/plain',
                    original_filename: 'recording.txt',
                    mail_attachment_asset: Boolean(options.mail),
                  },
                ]
              : [],
          }
        }
        if (query.sql.includes('from "asset_versions"'))
          return {
            rows: [
              {
                id: params.includes(version) ? version : latest,
                asset_id: asset,
                version_number: params.includes(version) ? 1 : 20,
                status: 'ready',
              },
            ],
          }
        if (query.sql.includes('from "asset_text_extraction_attempt"')) return { rows: [] }
        if (query.sql.includes('from "asset_text_segment"')) return { rows: [] }
        if (query.sql.includes('from "asset_text"') && query.sql.includes('substring')) {
          const numbers = params.filter((p: unknown) => typeof p === 'number')
          return { rows: [{ text_exact: text.slice(numbers[0] - 1, numbers[0] - 1 + numbers[1]) }] }
        }
        if (query.sql.includes('from "asset_text"'))
          return {
            rows: [
              {
                asset_version_id: version,
                text_source: 'transcript',
                resolved_char_count: text.length,
                normalized_char_count: text.length,
                resolved_content_hash: hash,
                coverage_status: options.coverage ?? 'complete_for_request',
                extraction_version: 'fixture',
              },
            ],
          }
        return { rows: [] }
      },
      async *streamQuery() {
        throw new Error('Not used')
      },
    }
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createIntrospector: (d: any) => new PostgresIntrospector(d),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createDriver: () => ({
          init: async () => {},
          acquireConnection: async () => connection,
          beginTransaction: async () => {},
          commitTransaction: async () => {},
          rollbackTransaction: async () => {},
          releaseConnection: async () => {},
          destroy: async () => {},
        }),
      },
    })
    const graphs: any = recordingGraphs(rec)
    graphs.snapshot.input_versions.capability_cards.push({
      id: 'sara.asset.text.read',
      version: '1.0.0',
      schema: 'sara.toolbroker.capability-card.v2',
      adapter: PINNED_ADAPTER,
    })
    graphs.snapshot.snapshot.asset_text_read = {
      id: 'sara.asset.text.read',
      version: '1.0.0',
      available: true,
      unavailable_reason: null,
    }
    const service = createService({
      runs: recordingRuns(rec),
      rollout: recordingRollout(rec),
      graphs,
      gateway: {},
      sessions: recordingSessions(rec),
      executors: [new SaraAssetTextReadInternalExecutor(db)],
    })
    const actualRead = service.read.bind(service)
    const readSpy = vi
      .spyOn(ToolBrokerService.prototype, 'read')
      .mockImplementation((input) => actualRead(input))
    const sessionSpy = vi
      .spyOn(ToolBrokerSessionService.prototype, 'startOrReuse')
      .mockImplementation(async () => {
        rec.note('session.create')
        return { session: { id: '88888888-8888-4888-8888-888888888888' } } as any
      })
    const readinessSpy = vi
      .spyOn(runtime, 'getToolBrokerHarnessReadiness')
      .mockResolvedValue({ ready: true } as any)
    async function read(cursor?: string, pinnedVersion = version) {
      return JSON.parse(
        await executeCanonicalAgentTool(
          {
            tenantId: requestTenant,
            userId: actor,
            agentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            toolName: 'connected_system_read',
            runtime: {
              sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              chatThreadId: thread,
              chatTurnId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              sourceMessageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              capabilityGraphSnapshotId: SNAPSHOT_ID,
            },
            payload: {
              capability_id: 'sara.asset.text.read',
              capability_version: '1.0.0',
              entity: 'asset',
              mode: 'read',
              asset_id: asset,
              asset_version_id: pinnedVersion,
              max_chars: 12000,
              ...(cursor ? { asset_text_cursor: cursor } : {}),
            },
          },
          db as any
        )
      )
    }
    return {
      read,
      rec,
      statements,
      text,
      setHash: (value: string) => {
        hash = value
      },
      originalHash: hash,
      dispose: async () => {
        readSpy.mockRestore()
        sessionSpy.mockRestore()
        readinessSpy.mockRestore()
        await db.destroy()
      },
    }
  }

  it('returns all 8420 characters of an old exact pin after durable session and run creation', async () => {
    const f = await fixture({ privateCapture: true })
    try {
      const output = await f.read()
      expect(output.result.records[0].text_exact).toBe(f.text)
      expect(output.result.records[0].text_exact).toHaveLength(8420)
      expect(output.result.records[0].version.id).toBe(version)
      expect(output.result.records[0].access).toMatchObject({
        full_text_char_count: 8420,
        has_more: false,
        next_cursor: null,
        coverage_status: 'complete_for_request',
      })
      expect(output.result.coverage.status).toBe('complete_for_request')
      expect(f.rec.log.indexOf('session.create')).toBeLessThan(
        f.rec.log.indexOf('runs.create:sara.asset.text.read')
      )
      expect(f.rec.log.indexOf('runs.create:sara.asset.text.read')).toBeLessThan(
        f.rec.log.indexOf('source.asset.read')
      )
      const exact = f.statements.find(
        (q) => q.sql.includes('from "asset_versions"') && q.parameters.includes(version)
      )
      expect(exact.parameters).toContain(asset)
      expect(exact.sql).toContain('where "asset_id" =')
      expect(exact.sql).toContain('and "id" =')
      expect(exact.sql).toContain('"deleted_at" is null')
      expect(exact.sql).not.toContain('limit')
    } finally {
      await f.dispose()
    }
  })

  it.each([
    { privateCapture: true, user: other },
    { mail: true, user: other },
    { requestTenant: other },
  ])('refuses unreadable source scope %j', async (options) => {
    const f = await fixture(options)
    try {
      const output = await f.read()
      expect(output.error_code).toBe('NOT_FOUND')
      expect(f.statements.some((q) => q.sql.includes('from "asset_text"'))).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('preserves shared DAM reads and refuses private mail in tenant-visible threads', async () => {
    for (const mail of [false, true]) {
      const f = await fixture({ shared: true, user: mail ? owner : other, mail })
      try {
        const output = await f.read()
        if (mail) {
          expect(output.error_code).toBe('NOT_FOUND')
          expect(output.message).toContain('mail access is disabled in shared threads')
          expect(f.statements.some((q) => q.sql.includes('from "asset_text"'))).toBe(false)
        } else expect(output.result.records[0].text_exact).toBe(f.text)
        expect(f.statements.some((q) => q.sql.includes('FROM public.integration_account ia'))).toBe(
          false
        )
      } finally {
        await f.dispose()
      }
    }
  })

  it('reports local no_ai_usage denial without implying provider credential failure', async () => {
    const f = await fixture({ noAi: true })
    try {
      const output = await f.read()
      expect(output.error_code).toBe('PERMISSION_DENIED')
      expect(JSON.stringify(output)).toContain('AUTHORIZATION_DENIED')
      expect(output.message).toContain('no_ai_usage')
      expect(JSON.stringify(output)).not.toContain('refresh_connection_credential')
      expect(f.statements.some((q) => q.sql.includes('from "asset_text"'))).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('reads complete larger text with version/hash-bound continuation and never claims partial extraction is complete', async () => {
    const f = await fixture({
      text: 'larger transcript '.repeat(1500),
      coverage: 'complete_for_request',
    })
    try {
      const first = await f.read()
      const one = first.result.records[0]
      expect(one.text_exact).toHaveLength(12000)
      expect(one.access.has_more).toBe(true)
      expect(first.result.coverage.status).toBe('partial')
      f.setHash('a'.repeat(64))
      const badHash = await f.read(one.access.next_cursor)
      f.setHash(f.originalHash)
      expect(badHash.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      const mismatch = await f.read(one.access.next_cursor, latest)
      expect(mismatch.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      let text = one.text_exact
      let cursor = one.access.next_cursor
      while (cursor) {
        const output = await f.read(cursor)
        const record = output.result.records[0]
        text += record.text_exact
        cursor = record.access.next_cursor
        expect(output.result.coverage.status).toBe(cursor ? 'partial' : 'complete_for_request')
      }
      expect(text).toBe(f.text)
    } finally {
      await f.dispose()
    }
    const partial = await fixture({ coverage: 'partial' })
    try {
      const output = await partial.read()
      expect(output.result.records[0].access.has_more).toBe(false)
      expect(output.result.coverage.status).toBe('partial')
    } finally {
      await partial.dispose()
    }
  })
})
