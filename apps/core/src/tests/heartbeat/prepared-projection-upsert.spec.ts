import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockDbRef = vi.hoisted(() => ({ current: undefined as any }))
let mockStore: any
const mockFunctions = vi.hoisted(() => ({
  releaseFeedLease: vi.fn(),
  compile: vi.fn(),
  getOrCreateUnassignedHatId: vi.fn(async () => '00000000-0000-4000-8000-000000000099'),
}))

vi.mock('../../config/database', () => ({
  getDatabase: () => mockDbRef.current,
}))

vi.mock('../../heartbeat/config', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    createHeartbeatConfig: () => ({
      retryScheduleSeconds: [0, 30, 120],
      maxAttempts: 5,
    }),
  }
})

vi.mock('../../heartbeat/pipelineRunStore', () => ({
  createPipelineRunStore: () => mockStore,
}))

vi.mock('../../heartbeat/lease', () => ({
  releaseFeedLease: (...args: any[]) => mockFunctions.releaseFeedLease(...args),
}))

vi.mock('../../services/PreparedFeedService', () => ({
  preparedFeedService: {
    compile: mockFunctions.compile,
  },
}))

vi.mock('../../services/hat-context', () => ({
  getOrCreateUnassignedHatId: mockFunctions.getOrCreateUnassignedHatId,
}))

vi.mock('../../services/EmailTriageService', () => ({
  emailTriageService: {
    getEffectiveSettings: vi.fn(async () => ({
      enabled: true,
      ai_step_enabled: true,
      spam_threshold: 85,
      urgent_threshold: 75,
      important_threshold: 70,
      feed_limit: 50,
    })),
    evaluateMessage: vi.fn(async () => ({
      sender_known: true,
      spam_score: 5,
      keyword_score: 35,
      attachment_score: 10,
      urgent_score: 55,
      important_score: 65,
      triage_score: 70,
      route: 'needs_ai',
      reasons: ['deterministic-test'],
    })),
  },
}))

import { executeFeedMaterialize } from '../../heartbeat/executors/feedMaterializeExecutor'

describe('prepared projection upsert', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    const selectBuilder: any = {
      selectAll: vi.fn(() => selectBuilder),
      where: vi.fn(() => selectBuilder),
      executeTakeFirst: vi.fn(async () => ({
        id: '00000000-0000-4000-8000-000000000011',
        tenant_id: '00000000-0000-4000-8000-000000000012',
        user_id: '00000000-0000-4000-8000-000000000013',
        thread_id: null,
        subject: 'Action required today',
        snippet: 'Please prepare notes',
        body_text: 'Body text for triage',
        from_addr: 'sender@example.com',
        flags: null,
        received_at: new Date(),
        sent_at: null,
        source_provider: 'imap',
        source_account_id: '00000000-0000-4000-8000-000000000014',
      })),
    }

    mockDbRef.current = {
      selectFrom: vi.fn(() => selectBuilder),
      selectNoFrom: vi.fn(() => ({
        executeTakeFirst: vi.fn(async () => ({ upserted: true })),
      })),
    }

    mockStore = {
      claimFeedMaterialize: vi.fn(async () => ({
        claimed: true,
        reason: 'new',
        run_id: 'run-1',
        attempt: 0,
      })),
      markSuccess: vi.fn(async () => true),
      markError: vi.fn(async () => true),
    }

    mockFunctions.compile.mockResolvedValue({ items: [] })
    mockFunctions.releaseFeedLease.mockResolvedValue(true)
  })

  it('upserts prepared_email_brief and completes feed release on success', async () => {
    const result = await executeFeedMaterialize({
      data: {
        tenant_id: '00000000-0000-4000-8000-000000000012',
        item_id: '00000000-0000-4000-8000-000000000011',
        worker_id: 'worker-1',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(result.materialized).toBe(true)
    expect(mockDbRef.current.selectNoFrom).toHaveBeenCalledTimes(1)
    expect(mockFunctions.compile).toHaveBeenCalledTimes(1)
    expect(mockFunctions.getOrCreateUnassignedHatId).toHaveBeenCalledTimes(1)
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockFunctions.releaseFeedLease).toHaveBeenCalledWith(
      mockDbRef.current,
      '00000000-0000-4000-8000-000000000012',
      '00000000-0000-4000-8000-000000000011',
      'worker-1',
      true
    )
  })
})
