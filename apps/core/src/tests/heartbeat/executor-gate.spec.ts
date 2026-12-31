import type { Job } from 'bullmq'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmailGateJobData } from '../../heartbeat/executors/emailGateExecutor'

vi.mock('../../config/database', () => ({
  getDatabase: vi.fn(),
}))

vi.mock('../../heartbeat/config', () => ({
  createHeartbeatConfig: vi.fn(),
}))

vi.mock('../../heartbeat/backoff', () => ({
  calculateBackoff: vi.fn(),
}))

vi.mock('../../heartbeat/lease', () => ({
  releaseGateLease: vi.fn(),
}))

vi.mock('../../heartbeat/pipelineRunStore', () => ({
  createPipelineRunStore: vi.fn(),
}))

vi.mock('../../services/EmailGateLaneAService', () => ({
  emailGateLaneAService: {
    getSettings: vi.fn(),
  },
}))

vi.mock('../../services/EmailGateProductionService', () => ({
  emailGateProductionService: {
    getProcessingConfigHash: vi.fn(),
    getProcessingVersion: vi.fn(),
    processInboundMessage: vi.fn(),
  },
}))

import { calculateBackoff } from '../../heartbeat/backoff'
import { createHeartbeatConfig } from '../../heartbeat/config'
import { executeEmailGate } from '../../heartbeat/executors/emailGateExecutor'
import { releaseGateLease } from '../../heartbeat/lease'
import { createPipelineRunStore } from '../../heartbeat/pipelineRunStore'
import { getDatabase } from '../../config/database'
import { emailGateLaneAService } from '../../services/EmailGateLaneAService'
import { emailGateProductionService } from '../../services/EmailGateProductionService'

const TENANT_ID = 'tenant-1'
const USER_ID = 'user-1'
const MESSAGE_ID = 'message-1'
const WORKER_ID = 'worker-1'
const RUN_ID = 'run-1'
const NEXT_RETRY_AT = new Date('2026-08-23T20:00:00.000Z')

function createDb() {
  const query = {
    selectAll: vi.fn(),
    where: vi.fn(),
    executeTakeFirst: vi.fn(async () => ({
      id: MESSAGE_ID,
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      thread_id: 'thread-1',
      source_provider: 'google',
    })),
  }
  query.selectAll.mockReturnValue(query)
  query.where.mockReturnValue(query)

  return {
    selectFrom: vi.fn(() => query),
  }
}

function createStore() {
  return {
    claimGate: vi.fn(async () => ({
      claimed: true,
      run_id: RUN_ID,
      attempt: 0,
    })),
    markSuccess: vi.fn(async () => undefined),
    markError: vi.fn(async () => undefined),
  }
}

function createJob(): Job<EmailGateJobData> {
  return {
    data: {
      tenant_id: TENANT_ID,
      message_id: MESSAGE_ID,
      worker_id: WORKER_ID,
    },
  } as Job<EmailGateJobData>
}

beforeEach(() => {
  vi.resetAllMocks()

  vi.mocked(createHeartbeatConfig).mockReturnValue({
    retryScheduleSeconds: [0, 120, 300, 900],
    maxAttempts: 5,
  } as never)
  vi.mocked(calculateBackoff).mockReturnValue({
    isPermanentError: false,
    nextRetryAt: NEXT_RETRY_AT,
  } as never)
  vi.mocked(releaseGateLease).mockResolvedValue(undefined as never)

  vi.mocked(emailGateLaneAService.getSettings).mockResolvedValue({} as never)
  vi.mocked(emailGateProductionService.getProcessingConfigHash).mockResolvedValue('config-hash')
  vi.mocked(emailGateProductionService.getProcessingVersion).mockReturnValue(
    'email_gate_production.v1'
  )
})

describe('executeEmailGate spam prerequisite handling', () => {
  it('marks spam_not_done as retryable error and releases the lease unsuccessfully', async () => {
    const db = createDb()
    const store = createStore()
    vi.mocked(getDatabase).mockReturnValue(db as never)
    vi.mocked(createPipelineRunStore).mockReturnValue(store as never)
    vi.mocked(emailGateProductionService.processInboundMessage).mockResolvedValue({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      message_id: MESSAGE_ID,
      spam_state: 'error',
      lane_a_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      skipped_reason: 'spam_not_done',
      duration_ms: 7,
    })

    const result = await executeEmailGate(createJob())

    const message = 'Spam prerequisite is not complete (spam_state=error)'
    expect(store.markSuccess).not.toHaveBeenCalled()
    expect(store.markError).toHaveBeenCalledWith(
      RUN_ID,
      {
        code: 'EMAIL_GATE_SPAM_NOT_DONE',
        message,
      },
      { next_retry_at: NEXT_RETRY_AT }
    )
    expect(releaseGateLease).toHaveBeenCalledWith(db, TENANT_ID, MESSAGE_ID, WORKER_ID, false, {
      next_retry_at: NEXT_RETRY_AT,
      error: {
        code: 'EMAIL_GATE_SPAM_NOT_DONE',
        message,
      },
    })
    expect(result).toMatchObject({
      success: false,
      gate_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      error: message,
    })
  })

  it('preserves the successful release path for a completed spam prerequisite', async () => {
    const db = createDb()
    const store = createStore()
    vi.mocked(getDatabase).mockReturnValue(db as never)
    vi.mocked(createPipelineRunStore).mockReturnValue(store as never)
    vi.mocked(emailGateProductionService.processInboundMessage).mockResolvedValue({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      message_id: MESSAGE_ID,
      spam_state: 'done',
      lane_a_decision: 'keep_normal',
      lane_b_status: 'complete',
      lane_d_status: 'complete',
      skipped_reason: null,
      duration_ms: 7,
    })

    const result = await executeEmailGate(createJob())

    expect(store.markError).not.toHaveBeenCalled()
    expect(store.markSuccess).toHaveBeenCalledWith(RUN_ID, expect.any(Number))
    expect(releaseGateLease).toHaveBeenCalledWith(db, TENANT_ID, MESSAGE_ID, WORKER_ID, true, {
      gate_processed_at: expect.any(Date),
    })
    expect(result).toMatchObject({
      success: true,
      gate_decision: 'keep_normal',
      lane_b_status: 'complete',
      lane_d_status: 'complete',
    })
  })
})
