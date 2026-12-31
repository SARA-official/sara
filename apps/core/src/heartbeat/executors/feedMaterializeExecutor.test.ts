import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const mocks = vi.hoisted(() => ({
  hatContext: undefined as unknown,
  compile: vi.fn(),
  success: vi.fn(),
}))
const message = {
  id: 'm1', tenant_id: 't1', user_id: 'owner', thread_id: 'th', subject: 's', snippet: null,
  body_text: null, from_addr: null, flags: {}, received_at: new Date(), source_provider: 'google',
  source_account_id: null, kind: 'email',
}
vi.mock('../../config/database', () => ({
  getDatabase: () => {
    const q: any = {
      selectAll: () => q, where: () => q, executeTakeFirst: async () => message,
      selectNoFrom: () => q,
    }
    q.selectFrom = () => q
    return q
  },
}))
vi.mock('../config', () => ({ createHeartbeatConfig: () => ({ retryScheduleSeconds: [60], maxAttempts: 3 }) }))
vi.mock('../backoff', () => ({ calculateBackoff: () => ({ isPermanentError: false, nextRetryAt: new Date() }) }))
vi.mock('../lease', () => ({ releaseFeedLease: vi.fn(), clearUnstartedEmailLaneLease: vi.fn() }))
vi.mock('../pipelineRunStore', () => ({
  createPipelineRunStore: () => ({
    claimFeedMaterialize: async () => ({ claimed: true, run_id: 'r1', attempt: 0 }),
    markSuccess: mocks.success,
    markError: vi.fn(),
  }),
}))
vi.mock('../../services/MailIdentityService', () => ({
  isEmailMessageCorrespondence: () => true,
  emailMessageCorrespondencePredicate: () => true,
}))
vi.mock('../../services/EmailTriageService', () => ({
  emailTriageService: {
    getEffectiveSettings: async () => ({ ai_step_enabled: false, feed_limit: 20 }),
    evaluateMessage: async () => ({ route: 'inbox', triage_score: 1, reasons: [] }),
  },
}))
vi.mock('../../services/PreparedFeedService', () => ({ preparedFeedService: { compile: mocks.compile } }))
vi.mock('../../services/hat-context', () => ({
  getOrCreateUnassignedHatId: async () => {
    mocks.hatContext = getDatabaseTenantContext()
    return 'hat1'
  },
}))

import { executeFeedMaterialize } from './feedMaterializeExecutor'

describe('executeFeedMaterialize tenant context', () => {
  beforeEach(() => {
    mocks.hatContext = undefined
    mocks.compile.mockReset()
  })

  it('resolves the Unassigned hat under a worker context that carries the message owner', async () => {
    const result = await executeFeedMaterialize({
      data: { tenant_id: 't1', message_id: 'm1', worker_id: 'w1' },
    } as any)

    expect(result.success).toBe(true)
    // RLS exposes the tenant row only to a context with a user of that tenant (sara_app_tenant_select).
    expect(mocks.hatContext).toMatchObject({
      tenantId: 't1', userId: 'owner', tenantRole: 'worker', isPlatformAdmin: false,
    })
    expect(mocks.compile).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', hatId: 'hat1' }))
  })
})
