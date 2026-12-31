import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

const {
  listApprovals,
  buildActionApprovalPredictionCapture,
  enqueueActionApprovalPrediction,
  approveAction,
  rejectAction,
  ids,
  capture,
} = vi.hoisted(() => {
  const ids = {
    user: '11111111-1111-4111-8111-111111111111',
    tenant: '22222222-2222-4222-8222-222222222222',
    approval: '33333333-3333-4333-8333-333333333333',
  }
  const capture = {
    tenantId: ids.tenant,
    userId: ids.user,
    actionLogId: ids.approval,
    expectedRevision: '2026-10-07 23:54:00.123456+00',
    expectedSourceHash: 'a'.repeat(64),
  }

  return {
    ids,
    capture,
    listApprovals: vi.fn(async () => [] as Array<Record<string, unknown>>),
    approveAction: vi.fn(async () => ({ execution_status: 'success' })),
    rejectAction: vi.fn(async () => undefined),
    buildActionApprovalPredictionCapture: vi.fn(() => capture),
    enqueueActionApprovalPrediction: vi.fn(async () => undefined),
  }
})

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers.authorization !== 'Bearer valid-session') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.user = {
      id: ids.user,
      tenant_id: ids.tenant,
      email: 'approver@example.test',
    }
  },
}))
vi.mock('../../services/ActionApprovalService', () => ({
  actionApprovalService: { listApprovals, approveAction, rejectAction },
}))
vi.mock('../../services/DecisionObservationService', () => ({
  buildActionApprovalPredictionCapture,
}))
vi.mock('../../queues', () => ({ enqueueActionApprovalPrediction }))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../services/AutonomyRuntimeService', () => ({ autonomyRuntimeService: {} }))
vi.mock('../../services/PreparedFeedService', () => ({ preparedFeedService: {} }))
vi.mock('../../services/AutonomyLoopService', () => ({ autonomyLoopService: {} }))

import { autonomyRuntimeRoutes } from '../autonomy-runtime'

beforeEach(() => {
  vi.clearAllMocks()
  listApprovals.mockResolvedValue([])
  approveAction.mockResolvedValue({ execution_status: 'success' })
  rejectAction.mockResolvedValue(undefined)
})

describe('autonomy-runtime approvals route separation', () => {
  it('requires authentication and passes the authenticated tenant to the ID-qualified read', async () => {
    const app = Fastify()
    await app.register(autonomyRuntimeRoutes)
    const approvalId = ids.approval
    try {
      const unauthenticated = await app.inject({
        method: 'GET',
        url: `/api/approvals?approval_id=${approvalId}`,
      })
      expect(unauthenticated.statusCode).toBe(401)
      expect(listApprovals).not.toHaveBeenCalled()
      expect(enqueueActionApprovalPrediction).not.toHaveBeenCalled()

      const authenticated = await app.inject({
        method: 'GET',
        url: `/api/approvals?approval_id=${approvalId}&status=pending&tenant_id=44444444-4444-4444-8444-444444444444`,
        headers: { authorization: 'Bearer valid-session' },
      })
      expect(authenticated.statusCode).toBe(200)
      expect(authenticated.json()).toEqual({ approvals: [] })
      expect(listApprovals).toHaveBeenCalledOnce()
      expect(listApprovals).toHaveBeenCalledWith({
        tenantId: ids.tenant,
        actionLogId: approvalId,
        hatId: undefined,
        status: 'pending',
        limit: undefined,
      })
      expect(buildActionApprovalPredictionCapture).not.toHaveBeenCalled()
      expect(enqueueActionApprovalPrediction).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('binds one prediction enqueue to the authenticated viewer on an exact pending-item GET', async () => {
    const app = Fastify()
    await app.register(autonomyRuntimeRoutes)
    const action = {
      id: ids.approval,
      status: 'pending',
      approval_revision_token: capture.expectedRevision,
      approval_source_hash: capture.expectedSourceHash,
    }

    try {
      const broadList = await app.inject({
        method: 'GET',
        url: '/api/approvals',
        headers: { authorization: 'Bearer valid-session' },
      })
      expect(broadList.statusCode).toBe(200)
      expect(buildActionApprovalPredictionCapture).not.toHaveBeenCalled()
      expect(enqueueActionApprovalPrediction).not.toHaveBeenCalled()
      listApprovals.mockResolvedValue([action])

      const response = await app.inject({
        method: 'GET',
        url: `/api/approvals?approval_id=${ids.approval}&status=pending&tenant_id=44444444-4444-4444-8444-444444444444&user_id=55555555-5555-4555-8555-555555555555`,
        headers: { authorization: 'Bearer valid-session' },
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ approvals: [action] })
      expect(listApprovals).toHaveBeenCalledTimes(2)
      expect(listApprovals).toHaveBeenNthCalledWith(2, {
        tenantId: ids.tenant,
        actionLogId: ids.approval,
        hatId: undefined,
        status: 'pending',
        limit: undefined,
      })
      expect(buildActionApprovalPredictionCapture).toHaveBeenCalledOnce()
      expect(buildActionApprovalPredictionCapture).toHaveBeenCalledWith({
        tenantId: ids.tenant,
        userId: ids.user,
        action,
      })
      expect(enqueueActionApprovalPrediction).toHaveBeenCalledOnce()
      expect(enqueueActionApprovalPrediction).toHaveBeenCalledWith(capture)
    } finally {
      await app.close()
    }
  })

  it('binds both owner choices to the exact displayed revision and source hash', async () => {
    const app = Fastify()
    await app.register(autonomyRuntimeRoutes)
    const actionLogId = ids.approval
    try {
      const approve = await app.inject({
        method: 'POST',
        url: `/api/approvals/${actionLogId}/approve`,
        headers: { authorization: 'Bearer valid-session' },
        payload: {
          approval_revision_token: capture.expectedRevision,
          approval_source_hash: capture.expectedSourceHash,
          execution_mode: 'record_only',
        },
      })
      const reject = await app.inject({
        method: 'POST',
        url: `/api/approvals/${actionLogId}/reject`,
        headers: { authorization: 'Bearer valid-session' },
        payload: {
          approval_revision_token: capture.expectedRevision,
          approval_source_hash: capture.expectedSourceHash,
        },
      })

      expect(approve.statusCode).toBe(200)
      expect(reject.statusCode).toBe(200)
      expect(approveAction).toHaveBeenCalledWith({
        tenantId: ids.tenant,
        userId: ids.user,
        actionLogId,
        expectedRevision: capture.expectedRevision,
        expectedSourceHash: capture.expectedSourceHash,
        modifiedPayload: undefined,
        comment: undefined,
        executionMode: 'record_only',
      })
      expect(rejectAction).toHaveBeenCalledWith({
        tenantId: ids.tenant,
        userId: ids.user,
        actionLogId,
        expectedRevision: capture.expectedRevision,
        expectedSourceHash: capture.expectedSourceHash,
        comment: undefined,
      })
    } finally {
      await app.close()
    }
  })

  it('routes approvals through ActionApprovalService, not AutonomyLoopService', async () => {
    const filePath = path.resolve(process.cwd(), 'src/routes/autonomy-runtime.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain(
      "import { actionApprovalService } from '../services/ActionApprovalService'"
    )
    expect(source).toContain('actionApprovalService.approveAction')
    expect(source).toContain('actionApprovalService.rejectAction')
    expect(source).toContain('actionApprovalService.listApprovals')
    expect(source).toContain('actionLogId: query.approval_id')
    expect(source).toContain('approval_id: z.string().uuid().optional()')
    expect(source).toContain(
      "execution_mode: z.enum(['execute_now', 'resume_only', 'record_only']).optional()"
    )
    expect(source).toContain('executionMode: body.execution_mode')

    expect(source).not.toContain('autonomyLoopService.approveAction')
    expect(source).not.toContain('autonomyLoopService.rejectAction')
    expect(source).not.toContain('autonomyLoopService.listApprovals')
  })
})
