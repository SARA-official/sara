import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TaskContextService, type TaskContextBundle } from './TaskContextService'
import {
  loadTaskArtifactRefPresentation,
  type TaskArtifactRefPresentation,
} from './taskArtifactBridge'
import type { TaskResult } from './TaskService'

vi.mock('./taskArtifactBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./taskArtifactBridge')>()),
  loadTaskArtifactRefPresentation: vi.fn(),
}))

const mockedLoad = vi.mocked(loadTaskArtifactRefPresentation)

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const TASK_ID = '20000000-0000-4000-8000-000000000001'
const PROFILE_ID = '30000000-0000-4000-8000-000000000001'
const AUTH_ID = '40000000-0000-4000-8000-000000000001'
const ARTIFACT_REF = 'art_abcdefghjkmnpqrstuvwxyz23'
const REVISION_ID = '20000000-0000-4000-8000-000000000001'

function resultRow(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    id: '50000000-0000-4000-8000-000000000001',
    task_id: TASK_ID,
    subtask_id: null,
    tenant_id: TENANT_ID,
    result_type: 'artifact_ref',
    title: 'Supplier comparison chart',
    content: null,
    content_json: {
      schema: 'task-artifact-ref.v1',
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
      required_outputs: ['svg'],
    },
    metadata_json: {},
    status: 'final',
    created_by_user_profile_id: PROFILE_ID,
    created_by_agent_id: null,
    agent_session_id: null,
    agent_session_run_id: null,
    agent_session_step_id: null,
    created_at: '2026-09-28T10:00:00.000Z',
    updated_at: '2026-09-28T10:00:00.000Z',
    ...overrides,
  }
}

function bundleFor(latestResult: TaskResult | null): TaskContextBundle {
  return {
    task: {
      id: TASK_ID,
      title: 'Compare suppliers',
      created_by_user_profile_id: PROFILE_ID,
      assignee_user_profile_id: null,
      assigned_agent_id: 'agent-1',
      created_by_agent_id: null,
    },
    protocol: {
      protocol: 'execution',
      source: 'fallback',
      reason: 'fixture',
      confidence: 0.4,
      required_context_sources: [],
      recommended_completion_rule: 'fixture',
      recommended_next_tools: [],
    },
    sources: { latest_result: latestResult },
    context_gaps: [],
    artifact_ref_view: null,
  } as unknown as TaskContextBundle
}

/** The bridge's profile→auth lookup, reduced to the one row the service reads. */
const fakeDb = {
  selectFrom: () => ({
    select: () => ({
      where: () => ({
        where: () => ({
          executeTakeFirst: async () => ({ user_id: AUTH_ID }),
        }),
      }),
    }),
  }),
}

const available: TaskArtifactRefPresentation = {
  availability: 'available',
  artifact_ref: ARTIFACT_REF,
  revision_ref: REVISION_ID,
  title: 'Supplier comparison',
  artifact_type: 'chart',
  revision_number: '2',
  outputs: [{ format: 'svg', role: 'default', state: 'ready' }],
}

function service(): TaskContextService {
  const instance = new TaskContextService(
    fakeDb as unknown as ConstructorParameters<typeof TaskContextService>[0]
  )
  return instance
}

describe('PPW-301 validateTaskResult artifact_ref branch (fake resolver)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockedLoad.mockReset()
  })

  it('accepts an artifact_ref result whose reference resolves for the task owner', async () => {
    const instance = service()
    const bundle = bundleFor(resultRow())
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundle)
    mockedLoad.mockResolvedValue(available)

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation).toMatchObject({
      is_valid: true,
      can_finalize: true,
      missing_result_fields: [],
      artifact_ref_view: {
        availability: 'available',
        title: 'Supplier comparison',
        revision_number: '2',
      },
    })
    const [row, ctx] = mockedLoad.mock.calls[0] ?? []
    expect(row?.result_type).toBe('artifact_ref')
    // Owner authority: the creator profile is mapped to its auth user id — never the agent id.
    expect(ctx).toMatchObject({ tenant_id: TENANT_ID, owner_user_id: AUTH_ID })
    expect(ctx?.agent_id).toBe('agent-1')
  })

  it('blocks artifact_ref finalization until its required pinned output is ready', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundleFor(resultRow()))
    mockedLoad.mockResolvedValue({
      ...available,
      outputs: [{ format: 'svg', role: 'default', state: 'pending' }],
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation).toMatchObject({
      is_valid: false,
      can_finalize: false,
      missing_result_fields: ['required artifact outputs'],
      reasons: ['Required artifact outputs are not ready.'],
    })
  })
  it('does not finalize a presentation artifact_ref until both PDF and PPTX are ready', async () => {
    const instance = service()
    const presentationResult = resultRow({
      title: 'Quarterly deck',
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_ID,
        required_outputs: ['pdf'],
      },
    })
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundleFor(presentationResult))
    mockedLoad.mockResolvedValue({
      ...available,
      artifact_type: 'presentation',
      outputs: [
        { format: 'pdf', role: 'default', state: 'ready' },
        { format: 'pptx', role: 'default', state: 'pending' },
      ],
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation).toMatchObject({
      is_valid: false,
      can_finalize: false,
      missing_result_fields: ['required artifact outputs'],
      reasons: ['Required artifact outputs are not ready.'],
    })
  })
  it('accepts a presentation artifact_ref when both required exports are ready', async () => {
    const instance = service()
    const presentationResult = resultRow({
      title: 'Quarterly deck',
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_ID,
        required_outputs: [],
      },
    })
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundleFor(presentationResult))
    mockedLoad.mockResolvedValue({
      ...available,
      artifact_type: 'presentation',
      outputs: [
        { format: 'pdf', role: 'default', state: 'ready' },
        { format: 'pptx', role: 'default', state: 'ready' },
      ],
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation).toMatchObject({
      is_valid: true,
      can_finalize: true,
      missing_result_fields: [],
    })
  })

  it('does not treat a retired required output as ready', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundleFor(resultRow()))
    mockedLoad.mockResolvedValue({
      ...available,
      outputs: [{ format: 'svg', role: 'default', state: 'retired' }],
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation).toMatchObject({
      is_valid: false,
      can_finalize: false,
      missing_result_fields: ['required artifact outputs'],
      reasons: ['Required artifact outputs are not ready.'],
    })
  })

  it('blocks finalize on the unavailable marker without naming a reason', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(bundleFor(resultRow()))
    mockedLoad.mockResolvedValue({
      availability: 'unavailable',
      artifact_ref: ARTIFACT_REF,
      revision_ref: REVISION_ID,
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation?.is_valid).toBe(false)
    expect(validation?.can_finalize).toBe(false)
    expect(validation?.missing_result_fields).toEqual(['artifact reference'])
    expect(validation?.reasons).toEqual([
      'Result references an artifact revision that is not readable with this task owner context.',
    ])
    expect(validation?.artifact_ref_view).toMatchObject({ availability: 'unavailable' })
  })

  it('demands the complete v1 payload when content_json is malformed', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(
      bundleFor(
        resultRow({ content_json: { schema: 'task-artifact-ref.v1', artifact_ref: ARTIFACT_REF } })
      )
    )
    mockedLoad.mockResolvedValue({
      availability: 'invalid_payload',
      artifact_ref: null,
      revision_ref: null,
    })

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation?.missing_result_fields).toEqual(['artifact reference'])
    expect(validation?.reasons[0]).toContain('complete artifact reference')
  })

  it('keeps every existing result_type predicate untouched (no regression, no resolver call)', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(
      bundleFor(resultRow({ result_type: 'markdown', content: 'Findings: two suppliers quoted.' }))
    )

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(mockedLoad).not.toHaveBeenCalled()
    expect(validation).toMatchObject({ is_valid: true, artifact_ref_view: null })
    expect(validation?.missing_result_fields).toEqual([])
  })

  it('still demands the final status for an artifact_ref result drafted early', async () => {
    const instance = service()
    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue(
      bundleFor(resultRow({ status: 'draft' }))
    )
    mockedLoad.mockResolvedValue(available)

    const validation = await instance.validateTaskResult(TENANT_ID, TASK_ID)

    expect(validation?.missing_result_fields).toEqual(['final status'])
    expect(validation?.is_valid).toBe(false)
    // The reference itself proved readable: only the status is missing.
    expect(validation?.artifact_ref_view).toMatchObject({ availability: 'available' })
  })

  it('uses the injected Task reader for protocol and close-readiness Task reads', async () => {
    const tasks = {
      getTaskForTenant: vi.fn().mockResolvedValue({
        id: TASK_ID,
        tenant_id: TENANT_ID,
        assigned_agent_id: null,
        created_by_agent_id: null,
      }),
      listSubtasks: vi.fn().mockResolvedValue([
        { id: 'open-subtask', status: 'pending' },
        { id: 'closed-subtask', status: 'completed' },
      ]),
    }
    const instance = new TaskContextService(
      fakeDb as unknown as ConstructorParameters<typeof TaskContextService>[0],
      tasks as unknown as ConstructorParameters<typeof TaskContextService>[1]
    )

    await expect(instance.getTaskProtocol(TENANT_ID, TASK_ID)).resolves.toBeNull()
    expect(tasks.getTaskForTenant).toHaveBeenCalledWith(TASK_ID, TENANT_ID)

    vi.spyOn(instance, 'getTaskContextBundle').mockResolvedValue({
      ...bundleFor(null),
      close_readiness: { can_finalize: false, reasons: ['fixture blocker'] },
    })
    const readiness = await instance.getTaskCloseReadiness(TENANT_ID, TASK_ID)

    expect(tasks.listSubtasks).toHaveBeenCalledWith(TASK_ID, TENANT_ID)
    expect(readiness).toMatchObject({ open_subtask_count: 1, can_finalize: false })
  })
})
