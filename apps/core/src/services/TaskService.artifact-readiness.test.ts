import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Transaction } from 'kysely'

import type { Database } from '../config/database'
import type { ArtifactInstanceView } from '../artifacts/ports'
import type { RequestActorContext } from './logging/types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_OWNER_ID = '44444444-4444-4444-8444-444444444444'
const AGENT_ID = '99999999-9999-4999-8999-999999999999'
const ARTIFACT_REF = 'art_aaaaaaaaaaaaaaaaaaaaaa'
const PINNED_REVISION_ID = '88888888-8888-4888-8888-888888888888'

const state = vi.hoisted(() => ({
  injectedDb: null as unknown,
  resolveCalls: [] as Array<{
    artifactRef: string
    tenantId: string
    ownerUserId: string | null
    revisionRef?: string
  }>,
}))

vi.mock('../artifacts/service', () => ({
  CanonicalArtifactService: class {
    constructor(db: unknown) {
      state.injectedDb = db
    }

    async resolve(
      artifactRef: string,
      ctx: { tenant_id: string; owner_user_id: string | null },
      revisionRef?: string
    ) {
      state.resolveCalls.push({
        artifactRef,
        tenantId: ctx.tenant_id,
        ownerUserId: ctx.owner_user_id,
        revisionRef,
      })
      return artifactView(revisionRef ?? PINNED_REVISION_ID)
    }
  },
  canonicalArtifactService: { resolve: vi.fn() },
}))

vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn() },
}))
vi.mock('./logging/TelemetryService', () => ({
  telemetryService: { logConflict: vi.fn(async () => undefined) },
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))
vi.mock('./TaskRealtimeService', () => ({ publishTaskRealtimeEvent: vi.fn() }))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => undefined) }),
}))
vi.mock('./prepared-metadata', () => ({
  PreparedObjectRegistrationService: class {
    async registerAIProposalById() {
      return { ok: true }
    }
  },
  preparedObjectRegistrationService: { registerTask: vi.fn(async () => undefined) },
}))
vi.mock('./BoardMembershipService', () => ({
  boardMembershipService: { syncTaskMemberships: vi.fn(async () => undefined) },
}))

import { TaskService, type TaskArtifactCompletionContext } from './TaskService'
import {
  parseTaskArtifactRefCompletionPayload,
  parseTaskArtifactRefPayload,
  requiredTaskArtifactOutputFormats,
} from './taskArtifactBridge'

function artifactView(revisionId: string): ArtifactInstanceView {
  return {
    id: 'artifact-instance-id',
    public_id: ARTIFACT_REF,
    artifact_type: 'chart',
    title: 'Artifact',
    summary: null,
    current_revision: {
      id: revisionId,
      public_id: revisionId,
      revision_number: '2',
      source_kind: 'chart.v1',
      source_schema_version: 1,
      source_json: {},
      outputs: [
        {
          id: 'output-svg',
          format: 'svg',
          role: 'default',
          state: 'ready',
          asset_version_id: null,
          byte_sha256: null,
          mime: null,
          size_bytes: null,
        },
      ],
    },
  }
}

function completionContext(
  override: Partial<TaskArtifactCompletionContext> = {}
): TaskArtifactCompletionContext {
  return { tenantId: TENANT_ID, ownerUserId: OWNER_ID, ...override }
}

describe('TaskService artifact_ref completion readiness', () => {
  beforeEach(() => {
    state.injectedDb = null
    state.resolveCalls = []
  })

  it('keeps read normalization but rejects malformed completion declarations', () => {
    const payload = {
      schema: 'task-artifact-ref.v1',
      artifact_ref: ARTIFACT_REF,
      revision_ref: PINNED_REVISION_ID,
      required_outputs: [' SVG ', 42, 'pdf'],
    }

    expect(parseTaskArtifactRefPayload(payload)?.required_outputs).toEqual(['svg', 'pdf'])
    expect(parseTaskArtifactRefCompletionPayload(payload)).toBeNull()
    expect(
      parseTaskArtifactRefCompletionPayload({ ...payload, required_outputs: [' SVG ', 'pdf'] })
        ?.required_outputs
    ).toEqual(['svg', 'pdf'])
  })

  it('requires declared outputs and only the established presentation formats', () => {
    expect(requiredTaskArtifactOutputFormats(['svg'], 'chart')).toEqual(['svg'])
    expect(requiredTaskArtifactOutputFormats(['svg'], 'presentation')).toEqual([
      'svg',
      'pdf',
      'pptx',
    ])
  })

  it('derives authority from the current actor, not another identity or an unbound agent', () => {
    const service = new TaskService()
    const deriveContext = (
      service as unknown as {
        taskArtifactCompletionContext: (
          tenantId: string,
          actorContext?: RequestActorContext
        ) => TaskArtifactCompletionContext
      }
    ).taskArtifactCompletionContext.bind(service)

    expect(
      deriveContext(TENANT_ID, {
        traceId: 'trace',
        actorType: 'user',
        actorId: OWNER_ID,
        principalUserId: OTHER_OWNER_ID,
        source: 'test',
        tenantId: TENANT_ID,
      }).ownerUserId
    ).toBe(OWNER_ID)
    expect(
      deriveContext(TENANT_ID, {
        traceId: 'trace',
        actorType: 'ai_employee',
        actorId: AGENT_ID,
        principalUserId: null,
        source: 'test',
        tenantId: TENANT_ID,
      })
    ).toMatchObject({ ownerUserId: null, agentId: AGENT_ID })
  })

  it('resolves through the caller transaction and current owner context, and refuses missing authority', async () => {
    const service = new TaskService()
    const trx = {} as Transaction<Database>
    const candidate = {
      result_type: 'artifact_ref',
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: PINNED_REVISION_ID,
        required_outputs: ['svg'],
      },
    }

    await service.assertArtifactResultReadyForCompletion(
      trx,
      candidate,
      completionContext({ agentId: 'server-bound-agent' })
    )

    expect(state.injectedDb).toBe(trx)
    expect(state.resolveCalls).toEqual([
      {
        artifactRef: ARTIFACT_REF,
        tenantId: TENANT_ID,
        ownerUserId: OWNER_ID,
        revisionRef: PINNED_REVISION_ID,
      },
    ])

    await expect(
      service.assertArtifactResultReadyForCompletion(
        trx,
        candidate,
        completionContext({ ownerUserId: null })
      )
    ).rejects.toMatchObject({ code: 'OWNER_CONTEXT_REQUIRED' })
    expect(state.resolveCalls).toHaveLength(1)
  })

  it('reports only safe missing output formats for owned readiness failures', async () => {
    const service = new TaskService()
    const trx = {} as Transaction<Database>
    const candidate = {
      result_type: 'artifact_ref',
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: PINNED_REVISION_ID,
        required_outputs: ['svg', 'png'],
      },
    }

    await expect(
      service.assertArtifactResultReadyForCompletion(trx, candidate, completionContext())
    ).rejects.toMatchObject({
      code: 'TASK_ARTIFACT_NOT_READY',
      params: { missing_formats: 'PNG' },
    })

    const malformed = {
      ...candidate,
      content_json: {
        ...candidate.content_json,
        required_outputs: ['not-a-format'],
      },
    }
    await expect(
      service.assertArtifactResultReadyForCompletion(trx, malformed, completionContext())
    ).rejects.toMatchObject({
      code: 'TASK_ARTIFACT_NOT_READY',
      params: { missing_formats: 'unknown' },
    })
    expect(state.resolveCalls).toHaveLength(1)
    expect(state.resolveCalls[0]).toMatchObject({
      ownerUserId: OWNER_ID,
      revisionRef: PINNED_REVISION_ID,
    })
    expect(state.resolveCalls[0]).not.toHaveProperty('content_json')
  })
})
