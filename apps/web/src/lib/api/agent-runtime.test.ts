import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import {
  AgentRuntimeRequestError,
  getAgentRuntimeRuns,
  getAgentRuntimeTrace,
  getAgentRuntimeRunsPage,
  getAgentRuntimeSubprocessDetail,
  listAgentRuntimeSessions,
} from './agent-runtime'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(),
}))
vi.mock('../api-config', () => ({
  getApiBaseUrl: vi.fn(),
}))

const detail = {
  schemaVersion: 'team_coordination_read.v1' as const,
  tenantId: 'tenant-a',
  subprocess: {
    kind: 'subprocess' as const,
    subprocessRef: 'subprocess:dispatch-target',
    ownerEmployeeId: 'employee-a',
    workRef: 'session:parent',
    state: 'completed' as const,
    resultRef: 'result:result-target',
    deliveryState: 'delivered' as const,
    deliveryBlockedReasonCode: null,
    children: [],
  },
  requesterEmployeeId: 'employee-a',
  responseOwnerEmployeeId: 'employee-a',
  reportingLine: [
    { kind: 'subprocess' as const, ref: 'subprocess:dispatch-target' },
    { kind: 'employee' as const, employeeId: 'employee-a' },
    { kind: 'response_owner' as const, employeeId: 'employee-a' },
  ],
}

describe('agent runtime subprocess detail API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAuthHeaders).mockResolvedValue({ Authorization: 'Bearer test-token' })
    vi.mocked(getApiBaseUrl).mockReturnValue('https://core.example.test')
  })

  it('uses the authenticated runtime proxy path and encodes the subprocess ID', async () => {
    const response = {
      ok: true,
      status: 200,
      json: async () => detail,
    } as Response
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    const signal = new AbortController().signal

    await expect(getAgentRuntimeSubprocessDetail('dispatch/target', signal)).resolves.toEqual(
      detail
    )
    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/system/agent-runtime/subprocesses/dispatch%2Ftarget',
      expect.objectContaining({
        cache: 'no-store',
        signal,
        headers: { Authorization: 'Bearer test-token' },
      })
    )
  })

  it('preserves forbidden response status and code for fail-closed rendering', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ error: 'Forbidden', code: 'READ_MODEL_UNAUTHORIZED' }),
      } as Response)
    )

    await expect(getAgentRuntimeSubprocessDetail('dispatch-target')).rejects.toEqual(
      expect.objectContaining<Partial<AgentRuntimeRequestError>>({
        status: 403,
        code: 'READ_MODEL_UNAUTHORIZED',
        message: 'Forbidden',
      })
    )
  })
})

describe('agent runtime run history API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAuthHeaders).mockResolvedValue({ Authorization: 'Bearer test-token' })
    vi.mocked(getApiBaseUrl).mockReturnValue('https://core.example.test')
  })

  it('requests list pages with server-side filters and an opaque cursor', async () => {
    const page = { runs: [], next_cursor: null, has_more: false }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => page,
      } as Response)
    )

    await expect(
      getAgentRuntimeRunsPage({
        source: 'task',
        status: 'failed',
        cursor: 'cursor+/token',
        limit: 100,
      })
    ).resolves.toEqual(page)
    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/system/agent-runtime/runs?source=task&status=failed&cursor=cursor%2B%2Ftoken&limit=100',
      expect.objectContaining({
        cache: 'no-store',
        headers: { Authorization: 'Bearer test-token' },
      })
    )
  })

  it('retains the existing per-session runs URL and response contract', async () => {
    const runs = [{ id: 'run/one' }]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ runs }),
      } as Response)
    )

    await expect(getAgentRuntimeRuns('session/one')).resolves.toEqual({ runs })
    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/system/agent-runtime/runs?sessionId=session%2Fone',
      expect.objectContaining({ cache: 'no-store' })
    )
  })
})

describe('agent runtime session preview API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAuthHeaders).mockResolvedValue({ Authorization: 'Bearer test-token' })
    vi.mocked(getApiBaseUrl).mockReturnValue('https://core.example.test')
  })

  it('preserves the backend forced-yield reason code on each session', async () => {
    const response = {
      sessions: [
        {
          id: 'session-1',
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: 'task-1',
          agent_id: 'agent-1',
          model_id: null,
          agent_label: 'SARA',
          status: 'waiting',
          decision_state: 'waiting',
          awaiting_input: false,
          next_recheck_at: null,
          lock_status: 'idle',
          active_run_id: null,
          last_forced_yield_reason: 'principal_mail_output_blocked',
          focus_subtask_id: null,
          focus_subtask_title: null,
          updated_at: '2026-10-03T08:00:00.000Z',
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => response,
      } as Response)
    )

    const result = await listAgentRuntimeSessions({ sessionType: 'task', limit: 100 })

    expect(result.sessions[0]?.last_forced_yield_reason).toBe('principal_mail_output_blocked')
    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/system/agent-runtime/session-preview?sessionType=task&limit=100',
      expect.objectContaining({
        cache: 'no-store',
        headers: { Authorization: 'Bearer test-token' },
      })
    )
  })
})


describe('agent runtime trace selection API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getAuthHeaders).mockResolvedValue({ Authorization: 'Bearer test-token' })
    vi.mocked(getApiBaseUrl).mockReturnValue('https://core.example.test')
  })

  it.each([
    [undefined, ''],
    [{ contextBlockId: 'block/one' }, '?contextBlockId=block%2Fone'],
  ])('keeps the full trace URL unless a note is explicitly selected', async (selection, query) => {
    const result = { context_blocks: [{ id: 'block/one', content: 'Complete note' }] }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => result }))
    const response = selection
      ? await getAgentRuntimeTrace('session/one', selection)
      : await getAgentRuntimeTrace('session/one')
    expect(response).toEqual(result)
    expect(fetch).toHaveBeenCalledWith(
      `https://core.example.test/api/system/agent-runtime/trace/session%2Fone${query}`,
      expect.objectContaining({ cache: 'no-store', headers: { Authorization: 'Bearer test-token' } })
    )
  })

  it('propagates a missing note without retrying the full trace', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'Context block not found' }) }))
    await expect(getAgentRuntimeTrace('session', { contextBlockId: 'block' })).rejects.toMatchObject({ status: 404 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
