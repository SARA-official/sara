import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getActionApprovalPredictionJobId,
  getProposalReviewPredictionJobId,
} from './runtimeQueueNames'
import {
  enqueueActionApprovalPrediction,
  type EnqueueActionApprovalPredictionInput,
  enqueueProposalReviewPrediction,
  type EnqueueProposalReviewPredictionInput,
} from './index'

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  getJob: vi.fn(),
  getJobLogs: vi.fn(),
  on: vi.fn(),
  buildCommit: 'c'.repeat(40),
  runtimeEnvironment: 'demo' as string,
}))

vi.mock('bullmq', () => ({
  Queue: class {
    add = mocks.add
    getJob = mocks.getJob
    getJobLogs = mocks.getJobLogs
    on = mocks.on

    constructor(readonly name: string) {}
  },
}))

vi.mock('../config/redis', () => ({ getBullMQRedisConnection: () => ({}) }))
vi.mock('../config/runtimeEnvironment', () => ({
  getCapturedProductionWorkerCutoverEnabled: () => false,
  getCapturedRuntimeEnvironment: () => mocks.runtimeEnvironment,
}))
vi.mock('../services/RuntimeInstanceHeartbeatService', () => ({
  getRuntimeBuildMetadata: () => ({ build_commit: mocks.buildCommit }),
}))

const input: EnqueueProposalReviewPredictionInput = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  proposalId: 'proposal-1',
  expectedRevision: '2026-10-07 18:45:09.802612+00',
  expectedSourceHash: 'a'.repeat(64),
}

const approvalInput: EnqueueActionApprovalPredictionInput = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  actionLogId: 'action-1',
  expectedRevision: '2026-10-07 18:45:09.802612+00',
  expectedSourceHash: 'e'.repeat(64),
}

const ingressReleaseSha = 'b'.repeat(40)
const oldWorkerReleaseSha = 'd'.repeat(40)
const legacyMissingItemStack = [
  "TypeError: Cannot read properties of undefined (reading 'trim')",
  '    at ReviewCenterPredictionService.capture (/runtime/apps/core/src/services/review-center/ReviewCenterPredictionService.ts:232:29)',
  '    at captureReviewCenterPrediction (/runtime/apps/core/src/services/review-center/ReviewCenterPredictionService.ts:455:17)',
  '    at /runtime/apps/core/src/workers/index.ts:1132:17',
].join('\n')

function makeLegacyProvenanceLog(workerReleaseSha = oldWorkerReleaseSha): string {
  return `runtime_provenance ingress_environment=demo ingress_release_sha=${ingressReleaseSha} worker_environment=demo worker_release_sha=${workerReleaseSha} compatibility_mode=disabled`
}

function makeFailedJob(overrides: Record<string, unknown> = {}) {
  const state = { value: 'failed' }
  const retrySuccesses = { count: 0 }
  const data = {
    source_kind: 'ai_proposal',
    tenant_id: input.tenantId,
    user_id: input.userId,
    proposal_id: input.proposalId,
    expected_revision: input.expectedRevision,
    expected_source_hash: input.expectedSourceHash,
    runtime_environment: 'demo',
    ingress_release_sha: ingressReleaseSha,
  }
  const job = {
    id: getProposalReviewPredictionJobId(input),
    name: 'review_center_prediction.capture',
    data,
    opts: { attempts: 1 },
    attemptsMade: 1,
    failedReason: "Cannot read properties of undefined (reading 'trim')",
    stacktrace: [legacyMissingItemStack],
    getState: vi.fn(async () => state.value),
    retry: vi.fn(async () => {
      if (state.value !== 'failed') throw new Error('Job is not in the failed state')
      state.value = 'waiting'
      retrySuccesses.count += 1
    }),
    state,
    retrySuccesses,
    ...overrides,
  }
  return job
}

describe('enqueueProposalReviewPrediction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.add.mockResolvedValue(undefined)
    mocks.getJob.mockResolvedValue(null)
    mocks.getJobLogs.mockResolvedValue({ logs: [], count: 0 })
    mocks.runtimeEnvironment = 'demo'
  })

  it('adds the canonical proposal snapshot when the deterministic job does not exist', async () => {
    await enqueueProposalReviewPrediction(input)

    expect(mocks.add).toHaveBeenCalledTimes(1)
    expect(mocks.add).toHaveBeenCalledWith(
      'review_center_prediction.capture',
      {
        source_kind: 'ai_proposal',
        tenant_id: input.tenantId,
        user_id: input.userId,
        proposal_id: input.proposalId,
        expected_revision: input.expectedRevision,
        expected_source_hash: input.expectedSourceHash,
        runtime_environment: 'demo',
        ingress_release_sha: mocks.buildCommit,
      },
      { jobId: getProposalReviewPredictionJobId(input), attempts: 1 }
    )
  })

  it('adds an action approval snapshot to the same runtime queue with a family-specific job identity', async () => {
    await enqueueActionApprovalPrediction(approvalInput)

    expect(mocks.add).toHaveBeenCalledOnce()
    expect(mocks.add).toHaveBeenCalledWith(
      'review_center_prediction.capture',
      {
        source_kind: 'action_approval',
        tenant_id: approvalInput.tenantId,
        user_id: approvalInput.userId,
        action_log_id: approvalInput.actionLogId,
        expected_revision: approvalInput.expectedRevision,
        expected_source_hash: approvalInput.expectedSourceHash,
        runtime_environment: 'demo',
        ingress_release_sha: mocks.buildCommit,
      },
      { jobId: getActionApprovalPredictionJobId(approvalInput), attempts: 1 }
    )
    expect(getActionApprovalPredictionJobId(approvalInput)).not.toBe(
      getProposalReviewPredictionJobId({
        tenantId: approvalInput.tenantId,
        userId: approvalInput.userId,
        proposalId: approvalInput.actionLogId,
        expectedSourceHash: approvalInput.expectedSourceHash,
      })
    )
  })

  it('atomically retries the exact pre-provider old-worker failure in place', async () => {
    const job = makeFailedJob()
    mocks.getJob.mockResolvedValue(job)
    mocks.getJobLogs.mockResolvedValue({ logs: [makeLegacyProvenanceLog()], count: 1 })

    await enqueueProposalReviewPrediction(input)

    expect(job.retry).toHaveBeenCalledOnce()
    expect(job.retry).toHaveBeenCalledWith('failed')
    expect(mocks.getJobLogs).toHaveBeenCalledWith(
      getProposalReviewPredictionJobId(input),
      0,
      7,
      false
    )
    expect(mocks.add).not.toHaveBeenCalled()
  })

  it('does not retry a trim TypeError from any other call site', async () => {
    const job = makeFailedJob({
      stacktrace: [
        "TypeError: Cannot read properties of undefined (reading 'trim')\n    at unrelatedCapture (/runtime/apps/core/src/services/OtherService.ts:232:29)\n    at captureReviewCenterPrediction (/runtime/apps/core/src/services/review-center/ReviewCenterPredictionService.ts:455:17)\n    at /runtime/apps/core/src/workers/index.ts:1132:17",
      ],
    })
    mocks.getJob.mockResolvedValue(job)
    mocks.getJobLogs.mockResolvedValue({ logs: [makeLegacyProvenanceLog()], count: 1 })

    await enqueueProposalReviewPrediction(input)

    expect(job.retry).not.toHaveBeenCalled()
    expect(mocks.add).not.toHaveBeenCalled()
  })

  it('does not retry when the recorded worker provenance or captured input is not exact', async () => {
    const cases = [
      { job: makeFailedJob(), logs: [makeLegacyProvenanceLog(ingressReleaseSha)], count: 1 },
      { job: makeFailedJob(), logs: [], count: 0 },
      {
        job: makeFailedJob(),
        logs: Array.from({ length: 8 }, () => makeLegacyProvenanceLog()),
        count: 9,
      },
      makeFailedJob({ data: { ...makeFailedJob().data, expected_revision: 'different-revision' } }),
      makeFailedJob({ data: { ...makeFailedJob().data, expected_source_hash: 'f'.repeat(64) } }),
      makeFailedJob({ data: { ...makeFailedJob().data, runtime_environment: 'dev' } }),
      makeFailedJob({ attemptsMade: 2 }),
      makeFailedJob({ opts: { attempts: 2 } }),
      makeFailedJob({ getState: vi.fn(async () => 'completed') }),
      makeFailedJob({ stacktrace: [] }),
      makeFailedJob({ failedReason: "Cannot read properties of null (reading 'trim')" }),
      makeFailedJob({ data: { ...makeFailedJob().data, review_item_id: undefined } }),
    ]

    for (const candidate of cases) {
      const job = 'job' in candidate ? candidate.job : candidate
      mocks.getJob.mockResolvedValue(job)
      mocks.getJobLogs.mockResolvedValue(
        'job' in candidate
          ? { logs: candidate.logs, count: candidate.count }
          : { logs: [makeLegacyProvenanceLog()], count: 1 }
      )

      await enqueueProposalReviewPrediction(input)

      expect(job.retry).not.toHaveBeenCalled()
      expect(mocks.add).not.toHaveBeenCalled()
      mocks.getJob.mockClear()
      mocks.getJobLogs.mockClear()
    }
  })

  it('lets concurrent opens race through BullMQ retry without removing or re-adding the job', async () => {
    const job = makeFailedJob()
    mocks.getJob.mockResolvedValue(job)
    mocks.getJobLogs.mockResolvedValue({ logs: [makeLegacyProvenanceLog()], count: 1 })

    await Promise.all([
      enqueueProposalReviewPrediction(input),
      enqueueProposalReviewPrediction(input),
    ])

    expect(job.state.value).toBe('waiting')
    expect(job.retrySuccesses.count).toBe(1)
    expect(job.retry).toHaveBeenCalled()
    expect(mocks.add).not.toHaveBeenCalled()
  })
})
