import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../heartbeat/executors/emailSpamExecutor', () => ({
  executeEmailSpamScan: vi.fn(),
}))

vi.mock('./EmailGateLaneAService', () => ({
  emailGateLaneAService: {
    getSettings: vi.fn(),
    persistQualification: vi.fn(),
  },
}))

vi.mock('./EmailGateLaneBService', () => ({
  emailGateLaneBService: {
    getSettings: vi.fn(),
    persistSemantic: vi.fn(),
  },
}))

vi.mock('./EmailGateLaneDService', () => ({
  emailGateLaneDService: {
    getSettings: vi.fn(),
    persistDecision: vi.fn(),
  },
}))

vi.mock('./prepared-metadata', () => ({
  preparedObjectRegistrationService: {
    registerEmailGateObjectsFromDecision: vi.fn(),
  },
}))

import { executeEmailSpamScan } from '../heartbeat/executors/emailSpamExecutor'
import { emailGateLaneAService } from './EmailGateLaneAService'
import { emailGateLaneBService } from './EmailGateLaneBService'
import { emailGateLaneDService } from './EmailGateLaneDService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { EmailGateProductionService } from './EmailGateProductionService'
import { preparedObjectRegistrationService } from './prepared-metadata'

const TENANT_ID = 'tenant-1'
const USER_ID = 'user-1'
const MESSAGE_ID = 'message-1'
const WORKER_ID = 'worker-1'

interface MessageRow {
  id: string
  tenant_id: string
  user_id: string
  direction: 'inbound' | 'outbound' | null
  deleted_at: Date | null
  spam_state: string | null
}

function messageRow(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: MESSAGE_ID,
    tenant_id: TENANT_ID,
    user_id: USER_ID,
    direction: 'inbound',
    deleted_at: null,
    spam_state: 'done',
    ...overrides,
  }
}

class MessageQuery {
  constructor(private readonly rows: MessageRow[]) {}

  selectAll(): this {
    return this
  }

  where(): this {
    return this
  }

  async executeTakeFirst(): Promise<MessageRow | undefined> {
    return this.rows.shift()
  }
}

function createDb(rows: MessageRow[]) {
  const selectFrom = vi.fn((table: string) => {
    if (table !== 'email_message') {
      throw new Error(`Unexpected table in focused production-service test: ${table}`)
    }
    return new MessageQuery(rows)
  })

  return {
    db: { selectFrom } as unknown as Kysely<Database>,
    selectFrom,
  }
}

beforeEach(() => {
  vi.resetAllMocks()

  vi.mocked(executeEmailSpamScan).mockResolvedValue({ success: true } as never)

  vi.mocked(emailGateLaneAService.getSettings).mockResolvedValue({} as never)
  vi.mocked(emailGateLaneAService.persistQualification).mockResolvedValue({
    gate_decision: 'keep_normal',
  } as never)

  vi.mocked(emailGateLaneBService.getSettings).mockResolvedValue({} as never)
  vi.mocked(emailGateLaneBService.persistSemantic).mockResolvedValue({
    semantic_status: 'complete',
  } as never)

  vi.mocked(emailGateLaneDService.getSettings).mockResolvedValue({} as never)
  vi.mocked(emailGateLaneDService.persistDecision).mockResolvedValue({
    decision_status: 'complete',
    decision_trace_json: null,
  } as never)

  vi.mocked(
    preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
  ).mockResolvedValue(undefined as never)
})

describe('EmailGateProductionService spam prerequisite', () => {
  it('fails closed when the inline spam scan leaves the refreshed message in error', async () => {
    const { db, selectFrom } = createDb([
      messageRow({ spam_state: 'pending' }),
      messageRow({ spam_state: 'error' }),
    ])
    const onStage = vi.fn()

    const result = await new EmailGateProductionService(db).processInboundMessage({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      workerId: WORKER_ID,
      onStage,
    })

    expect(result).toMatchObject({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      message_id: MESSAGE_ID,
      spam_state: 'error',
      lane_a_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      skipped_reason: 'spam_not_done',
    })
    expect(selectFrom).toHaveBeenCalledTimes(2)
    expect(executeEmailSpamScan).toHaveBeenCalledWith({
      data: {
        tenant_id: TENANT_ID,
        message_id: MESSAGE_ID,
        worker_id: WORKER_ID,
      },
    })
    expect(onStage.mock.calls).toEqual([['spam', 'running spam-check']])
    expect(emailGateLaneAService.getSettings).not.toHaveBeenCalled()
    expect(emailGateLaneAService.persistQualification).not.toHaveBeenCalled()
    expect(emailGateLaneBService.persistSemantic).not.toHaveBeenCalled()
    expect(emailGateLaneDService.persistDecision).not.toHaveBeenCalled()
    expect(
      preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
    ).not.toHaveBeenCalled()
  })

  it('progresses through Lane A/B/D and registration after the refreshed spam state is done', async () => {
    const { db, selectFrom } = createDb([
      messageRow({ spam_state: 'pending' }),
      messageRow({ spam_state: 'done' }),
    ])
    const onStage = vi.fn()

    const result = await new EmailGateProductionService(db).processInboundMessage({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      workerId: WORKER_ID,
      onStage,
    })

    expect(result).toMatchObject({
      spam_state: 'done',
      lane_a_decision: 'keep_normal',
      lane_b_status: 'complete',
      lane_d_status: 'complete',
      skipped_reason: null,
    })
    expect(selectFrom).toHaveBeenCalledTimes(2)
    expect(emailGateLaneAService.persistQualification).toHaveBeenCalledTimes(1)
    expect(emailGateLaneBService.persistSemantic).toHaveBeenCalledTimes(1)
    expect(emailGateLaneDService.persistDecision).toHaveBeenCalledTimes(1)
    expect(
      preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
    ).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      laneADecision: 'keep_normal',
      laneD: expect.objectContaining({ decision_status: 'complete' }),
    })
    expect(onStage.mock.calls).toEqual([
      ['spam', 'running spam-check'],
      ['lane_a', 'persisting lane a'],
      ['lane_b', 'persisting lane b'],
      ['lane_d', 'persisting lane d'],
    ])
  })
})

describe('EmailGateProductionService preserved routing semantics', () => {
  it('still registers non-keep decisions without invoking Lane B or Lane D', async () => {
    vi.mocked(emailGateLaneAService.persistQualification).mockResolvedValue({
      gate_decision: 'drop',
    } as never)
    const { db } = createDb([messageRow()])

    const result = await new EmailGateProductionService(db).processInboundMessage({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      workerId: WORKER_ID,
    })

    expect(executeEmailSpamScan).not.toHaveBeenCalled()
    expect(emailGateLaneAService.persistQualification).toHaveBeenCalledTimes(1)
    expect(emailGateLaneBService.persistSemantic).not.toHaveBeenCalled()
    expect(emailGateLaneDService.persistDecision).not.toHaveBeenCalled()
    expect(
      preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
    ).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      laneADecision: 'drop',
      laneD: null,
    })
    expect(result).toMatchObject({
      lane_a_decision: 'drop',
      lane_b_status: null,
      lane_d_status: null,
      skipped_reason: 'lane_a_drop',
    })
  })

  it.each([
    {
      name: 'deleted',
      row: messageRow({ deleted_at: new Date('2026-08-23T00:00:00.000Z') }),
      skippedReason: 'deleted_message',
    },
    {
      name: 'outbound',
      row: messageRow({ direction: 'outbound' }),
      skippedReason: 'non_inbound_message',
    },
  ])(
    'still skips a $name message before spam or downstream work',
    async ({ row, skippedReason }) => {
      const { db, selectFrom } = createDb([row])

      const result = await new EmailGateProductionService(db).processInboundMessage({
        tenantId: TENANT_ID,
        messageId: MESSAGE_ID,
        workerId: WORKER_ID,
      })

      expect(result).toMatchObject({
        spam_state: 'done',
        lane_a_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        skipped_reason: skippedReason,
      })
      expect(selectFrom).toHaveBeenCalledTimes(1)
      expect(executeEmailSpamScan).not.toHaveBeenCalled()
      expect(emailGateLaneAService.persistQualification).not.toHaveBeenCalled()
      expect(
        preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
      ).not.toHaveBeenCalled()
    }
  )
})

describe('Reuse of completed gate preparation', () => {
  it.each([
    { tenantId: 'other-tenant', userId: USER_ID },
    { tenantId: TENANT_ID, userId: 'other-user' },
  ])('rejects mismatched registration authority before reading gate evidence: %j', async actor => {
    const { db, selectFrom } = createDb([])
    const service = new EmailGateProductionService(db)
    await expect(runWithDatabaseTenantContext(actor, () => service.registerCurrentGateObjects({
      tenantId: TENANT_ID,
      userId: USER_ID,
      messageId: MESSAGE_ID,
    }))).rejects.toThrow('EMAIL_GATE_ACTOR_MISMATCH')
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('registers the stored A/D decisions without rerunning screening', async () => {
    const stored: Record<string, unknown> = {
      email_qualification: { gate_decision: 'keep_low' },
      email_lane_d_result: { decision_status: 'complete', importance_band: 'low' },
    }
    const db = {
      selectFrom: vi.fn((table: string) => {
        const q = {
          selectAll: () => q,
          where: () => q,
          orderBy: () => q,
          limit: () => q,
          executeTakeFirst: async () => stored[table],
        }
        return q
      }),
    } as unknown as Kysely<Database>
    await new EmailGateProductionService(db).registerCurrentGateObjects({
      tenantId: TENANT_ID,
      userId: USER_ID,
      messageId: MESSAGE_ID,
    })
    expect(emailGateLaneAService.persistQualification).not.toHaveBeenCalled()
    expect(emailGateLaneBService.persistSemantic).not.toHaveBeenCalled()
    expect(emailGateLaneDService.persistDecision).not.toHaveBeenCalled()
    expect(
      preparedObjectRegistrationService.registerEmailGateObjectsFromDecision
    ).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      messageId: MESSAGE_ID,
      laneADecision: 'keep_low',
      laneD: stored.email_lane_d_result,
      ownerUserId: USER_ID,
    })
  })
})
