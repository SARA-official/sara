import { beforeEach, describe, expect, it, vi } from 'vitest'

const getRun = vi.hoisted(() => vi.fn())
const listEvents = vi.hoisted(() => vi.fn())
const requestCancellation = vi.hoisted(() => vi.fn())
const getReplayReadiness = vi.hoisted(() => vi.fn())
const abortRun = vi.hoisted(() => vi.fn())
const cancelWorkPlannerRuns = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/ToolBrokerRunService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../toolbroker/ToolBrokerRunService')>()),
  ToolBrokerRunService: class ToolBrokerRunService {
    get = getRun
    listEvents = listEvents
    requestCancellation = requestCancellation
    getReplayReadiness = getReplayReadiness
  },
}))

vi.mock('../../../../toolbroker/BrokerRunAbortRegistry', () => ({
  toolBrokerRunAbortRegistry: { abort: abortRun },
}))

vi.mock('../../../../workplanner/WorkPlannerBrokerCancellationService', () => ({
  cancelWorkPlannerRunsForBrokerRun: cancelWorkPlannerRuns,
}))

import { executeCanonicalAgentToolBrokerRunTool } from './toolBrokerRunTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const sessionRunId = '33333333-3333-4333-8333-333333333333'
const brokerRunId = '44444444-4444-4444-8444-444444444444'

function context(toolName: 'connected_search_status_read' | 'connected_search_cancel') {
  return {
    input: {
      tenantId,
      userId: '55555555-5555-4555-8555-555555555555',
      toolName,
      runtime: { sessionId, runId: sessionRunId },
    },
    db: {},
    parsed: { data: { broker_run_id: brokerRunId } },
  } as any
}

function activeRun() {
  return {
    id: brokerRunId,
    trace_id: 'trace-1',
    agent_session_id: sessionId,
    agent_session_run_id: sessionRunId,
    requested_by: null,
    capability_id: 'moco.invoice.latest_n',
    capability_version: '1.0.0',
    adapter_key: 'moco.invoice.latest_n',
    adapter_version: '1.0.0',
    normalized_schema_version: 'invoice.preview.v1',
    capability_graph_snapshot_id: '66666666-6666-4666-8666-666666666666',
    execution_snapshot_json: { capability_graph: { graph_hash: 'a'.repeat(64) } },
    retries_json: [],
    fallbacks_json: [],
    status: 'waiting_for_provider',
    status_message: 'Reading the connected provider.',
    coverage_json: {},
    metrics_json: {},
    semantic_progress_at: null,
    cancel_requested_at: null,
    completed_at: null,
  }
}

describe('Canonical agent runtime Tool Broker run tools', () => {
  beforeEach(() => {
    getRun.mockReset()
    listEvents.mockReset()
    requestCancellation.mockReset()
    getReplayReadiness.mockReset()
    abortRun.mockReset()
    cancelWorkPlannerRuns.mockReset()
    cancelWorkPlannerRuns.mockResolvedValue({ matched_run_count: 1, cancelled_run_count: 1 })
    getRun.mockResolvedValue(activeRun())
    listEvents.mockResolvedValue([
      {
        event_type: 'provider.read.started',
        category: 'semantic_progress',
        phase: 'waiting_for_provider',
        status: 'running',
        safe_detail_json: { provider: 'moco' },
        coverage_json: {},
        created_at: '2026-07-10T12:00:00.000Z',
      },
    ])
    getReplayReadiness.mockResolvedValue({
      exact_replay: 'available',
      code: 'EXACT_CONTRACT_REPLAY_PASSED',
      message: 'Exact historical normalization replay passed.',
      replay_mode: 'historical_normalization',
      capability_graph_snapshot: {
        id: '66666666-6666-4666-8666-666666666666',
        schema_version: 'sara.toolbroker.capability-graph.v1',
        graph_hash: 'a'.repeat(64),
        manifest_hash: 'b'.repeat(64),
      },
      normalized_schema_version: 'invoice.preview.v1',
      adapter: { key: 'moco.invoice.latest_n', version: '1.0.0' },
      report: { status: 'passed', code: 'EXACT_CONTRACT_REPLAY_PASSED' },
    })
  })

  it('returns tenant-scoped Broker status with pinned execution provenance', async () => {
    getRun.mockResolvedValue({
      ...activeRun(),
      execution_snapshot_json: {
        capability_graph: { graph_hash: 'a'.repeat(64) },
        normalized_input: { limit: 10 },
        source_authorization: {
          connector_credential_api_key_id: 'credential-secret-id',
          mailbox_id: 'mailbox-secret-id',
        },
      },
    })
    const raw = await executeCanonicalAgentToolBrokerRunTool(context('connected_search_status_read'))
    const result = JSON.parse(raw ?? '{}')

    expect(result).toMatchObject({
      broker_run_id: brokerRunId,
      capability_graph_snapshot_id: '66666666-6666-4666-8666-666666666666',
      execution_snapshot: {
        capability_graph: { graph_hash: 'a'.repeat(64) },
        normalized_input: { limit: 10 },
      },
      status: 'waiting_for_provider',
      replay: { exact_replay: 'available', code: 'EXACT_CONTRACT_REPLAY_PASSED' },
    })
    expect(result.events).toHaveLength(1)
    expect(requestCancellation).not.toHaveBeenCalled()
    expect(abortRun).not.toHaveBeenCalled()
  })

  it('persists cancellation and requests a same-process provider abort', async () => {
    const cancelled = {
      ...activeRun(),
      status: 'cancel_requested',
      cancel_requested_at: new Date(),
    }
    requestCancellation.mockResolvedValue(cancelled)
    abortRun.mockReturnValue(true)

    const raw = await executeCanonicalAgentToolBrokerRunTool(context('connected_search_cancel'))
    const result = JSON.parse(raw ?? '{}')

    expect(requestCancellation).toHaveBeenCalledWith(tenantId, brokerRunId)
    expect(getReplayReadiness).toHaveBeenCalledWith(tenantId, brokerRunId)
    expect(abortRun).toHaveBeenCalledWith(brokerRunId)
    expect(result).toMatchObject({
      broker_run_id: brokerRunId,
      status: 'cancel_requested',
      provider_abort_requested: true,
      workplanner_cancellation: { matched_run_count: 1, cancelled_run_count: 1 },
    })
  })

  it('does not expose a run owned by another chat session or user', async () => {
    getRun.mockResolvedValue({
      ...activeRun(),
      agent_session_id: '77777777-7777-4777-8777-777777777777',
      agent_session_run_id: '88888888-8888-4888-8888-888888888888',
      requested_by: '99999999-9999-4999-8999-999999999999',
    })

    const raw = await executeCanonicalAgentToolBrokerRunTool(context('connected_search_status_read'))
    const result = JSON.parse(raw ?? '{}')

    expect(result).toMatchObject({ error_code: 'NOT_FOUND' })
    expect(listEvents).not.toHaveBeenCalled()
  })
})
