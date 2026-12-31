import { describe, expect, it, vi } from 'vitest'
// Queue-only test: lifecycle/agent strategies are not invoked by enqueueAiEmployeeRun.
vi.mock('../services/ProactiveService', () => ({ ProactiveService: class {} }))
vi.mock('./registry', () => ({}))
vi.mock('./canonical/runtime/loopLifecycle', () => ({}))
import { enqueueAiEmployeeRun } from './agentTrigger'

const messageId = '55555555-5555-4555-8555-555555555555'
const input = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  sessionType: 'mail_routine' as const, sourceType: 'mail_routine' as const,
  sourceEntityType: 'email_message' as const, sourceEntityId: messageId,
  agentId: '22222222-2222-4222-8222-222222222222', versionId: 'canonical', triggerId: messageId,
  reason: 'mail_routine', queueJobId: `mail_routine:${messageId}`,
  routineText: '  Keep this owner instruction unchanged.\n',
  source: 'system' as const, requestedByUserId: '33333333-3333-4333-8333-333333333333', singleAttempt: true,
}

describe('9.7 mail routine queue admission', () => {
  it.each(['waiting', 'active', 'completed', 'failed'])('does not requeue an existing %s mail job', async state => {
    const remove = vi.fn()
    const add = vi.fn()
    const getJob = vi.fn(async () => ({ id: 'existing', getState: async () => state, remove }))
    expect(await enqueueAiEmployeeRun({ ...input, queueOverride: { getJob, add } as any })).toBe('existing')
    expect(remove).not.toHaveBeenCalled()
    expect(add).not.toHaveBeenCalled()
  })

  it('keeps the business key, owner and literal instruction; retains the receipt beyond the fresh-mail window', async () => {
    const add = vi.fn(async (_name, _data, options) => ({ id: options.jobId }))
    const getJob = vi.fn(async () => null)
    await enqueueAiEmployeeRun({ ...input, queueOverride: { getJob, add } as any })
    expect(add).toHaveBeenCalledWith('process-run', expect.objectContaining({
      session_type: 'mail_routine', source_type: 'mail_routine', source_entity_type: 'email_message',
      source_entity_id: messageId, requested_by_user_id: input.requestedByUserId,
      queue_job_id: input.queueJobId, routine_text: input.routineText,
    }), expect.objectContaining({
      jobId: `mail_routine_${messageId}`, attempts: 1,
      removeOnComplete: { age: 172800 }, removeOnFail: { age: 172800 },
    }))
  })
})
