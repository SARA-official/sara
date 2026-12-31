import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  message: { user_id: 'owner', thread_id: 'thread', source_provider: 'google' },
  retryable: vi.fn(),
  screened: vi.fn(),
  register: vi.fn(),
  process: vi.fn(),
  settings: vi.fn(),
  claim: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  release: vi.fn(),
  verdict: vi.fn(),
}))
vi.mock('../../config/database', () => ({
  getDatabase: () => ({
    selectFrom: () => {
      const q = { selectAll: () => q, where: () => q, executeTakeFirst: async () => mocks.message }
      return q
    },
  }),
}))
vi.mock('../config', () => ({
  createHeartbeatConfig: () => ({ retryScheduleSeconds: [60], maxAttempts: 3 }),
}))
vi.mock('../backoff', () => ({
  calculateBackoff: (attempt: number) => ({
    isPermanentError: attempt > 3,
    nextRetryAt: new Date('2026-10-22T02:00:00Z'),
  }),
}))
vi.mock('../lease', () => ({ releaseGateLease: mocks.release }))
vi.mock('../pipelineRunStore', () => ({
  createPipelineRunStore: () => ({
    claimGate: mocks.claim,
    markSuccess: mocks.success,
    markError: mocks.error,
  }),
}))
vi.mock('../../services/EmailGateLaneAService', () => ({
  emailGateLaneAService: { getSettings: mocks.settings },
}))
vi.mock('../../services/EmailGateProductionService', () => ({
  EMAIL_GATE_LANE_E_RETRY_VERSION: 'email_gate_lane_e_retry.v1',
  emailGateProductionService: {
    hasRetryableLaneEJudgment: mocks.retryable,
    hasPreviouslyScreenedMessage: mocks.screened,
    registerCurrentGateObjects: mocks.register,
    processInboundMessage: mocks.process,
    recordCompletedInboundVerdict: mocks.verdict,
    getProcessingVersion: () => 'email_gate_production.v1',
    getProcessingConfigHash: vi.fn(),
  },
}))
import { executeEmailGate } from './emailGateExecutor'
const job = { data: { tenant_id: 'tenant', message_id: 'message', worker_id: 'worker' } } as any
beforeEach(() => {
  vi.resetAllMocks()
  mocks.retryable.mockResolvedValue(true)
  mocks.screened.mockResolvedValue(true)
  mocks.claim.mockResolvedValue({ claimed: true, run_id: 'retry-run', attempt: 0 })
})
describe('unfinished Gate recovery', () => {
  it('reuses one stable run and completes the existing lease without screening again', async () => {
    expect((await executeEmailGate(job)).success).toBe(true)
    expect(mocks.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        config_hash: 'email_gate_lane_e_retry.v1',
        step_version: 'email_gate_lane_e_retry.v1',
      })
    )
    expect(mocks.register).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'owner', messageId: 'message' })
    expect(mocks.settings).not.toHaveBeenCalled()
    expect(mocks.process).not.toHaveBeenCalled()
    expect(mocks.success).toHaveBeenCalledWith('retry-run', expect.any(Number))
  })
  it('hands off the inbound verdict after the gate lease commits', async () => {
    mocks.release.mockResolvedValue(true)
    expect((await executeEmailGate(job)).success).toBe(true)
    expect(mocks.release).toHaveBeenCalledWith(
      expect.anything(), 'tenant', 'message', 'worker', true, { gate_processed_at: expect.any(Date) }
    )
    expect(mocks.verdict).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'owner', messageId: 'message' })
    expect(mocks.verdict.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.release.mock.invocationCallOrder[0])
  })

  it('persists the existing due time if registration fails', async () => {
    mocks.register.mockRejectedValueOnce(new Error('registration failed'))
    expect((await executeEmailGate(job)).success).toBe(false)
    expect(mocks.error).toHaveBeenCalledWith(
      'retry-run',
      expect.objectContaining({ code: 'EMAIL_GATE_RECOVERY_ERROR' }),
      { next_retry_at: new Date('2026-10-22T02:00:00Z') }
    )
    expect(mocks.release).toHaveBeenCalledWith(
      expect.anything(),
      'tenant',
      'message',
      'worker',
      false,
      expect.objectContaining({ next_retry_at: new Date('2026-10-22T02:00:00Z') })
    )
  })
  it('parks the same exhausted run permanently without registering', async () => {
    mocks.claim.mockResolvedValue({ claimed: true, run_id: 'retry-run', attempt: 3 })
    expect((await executeEmailGate(job)).success).toBe(false)
    expect(mocks.error).toHaveBeenCalledWith(
      'retry-run',
      expect.objectContaining({ code: 'MAX_ATTEMPTS_EXCEEDED' }),
      { is_permanent: true }
    )
    expect(mocks.register).not.toHaveBeenCalled()
  })
  it('keeps ordinary completed history closed', async () => {
    mocks.retryable.mockResolvedValue(false)
    expect((await executeEmailGate(job)).skipped_reason).toBe('already_screened_history')
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
  })
})
