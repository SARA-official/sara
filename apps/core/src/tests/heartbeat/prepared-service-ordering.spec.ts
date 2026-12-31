import { describe, it, expect, vi } from 'vitest'
import { PreparedWorkspaceService } from '../../services/PreparedWorkspaceService'

describe('PreparedWorkspaceService ordering', () => {
  it('orders emails by received_at desc then updated_at desc', async () => {
    const builder: any = {
      selectAll: vi.fn(() => builder),
      where: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      limit: vi.fn(() => builder),
      execute: vi.fn(async () => []),
    }

    const db: any = {
      selectFrom: vi.fn(() => builder),
    }

    const service = new PreparedWorkspaceService(db)
    await service.getLatestPreparedEmails({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      limit: 5,
    })

    expect(builder.orderBy).toHaveBeenNthCalledWith(1, 'received_at', 'desc')
    expect(builder.orderBy).toHaveBeenNthCalledWith(2, 'updated_at', 'desc')
  })

  it('orders schedules by start_at asc then updated_at desc', async () => {
    const builder: any = {
      selectAll: vi.fn(() => builder),
      where: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      limit: vi.fn(() => builder),
      execute: vi.fn(async () => []),
    }

    const db: any = {
      selectFrom: vi.fn(() => builder),
    }

    const service = new PreparedWorkspaceService(db)
    await service.getLatestPreparedSchedules({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      limit: 5,
    })

    expect(builder.orderBy).toHaveBeenNthCalledWith(1, 'start_at', 'asc')
    expect(builder.orderBy).toHaveBeenNthCalledWith(2, 'updated_at', 'desc')
  })

  it('returns deterministic counts and timestamps in combined brief payload', async () => {
    const service = new PreparedWorkspaceService({} as any)
    const receivedAt = new Date('2026-02-18T10:00:00.000Z')
    const startAt = new Date('2026-02-19T09:00:00.000Z')

    vi.spyOn(service, 'getLatestPreparedEmails').mockResolvedValue([
      {
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        email_message_id: 'email-1',
        thread_id: null,
        subject_display: 'Subject',
        snippet: null,
        received_at: receivedAt,
        priority_score: 1,
        priority_reasons: {},
        source_provider: 'google',
        source_account_id: 'acc-1',
        updated_at: receivedAt,
      } as any,
    ])
    vi.spyOn(service, 'getLatestPreparedSchedules').mockResolvedValue([
      {
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        calendar_event_id: 'event-1',
        title_display: 'Event',
        start_at: startAt,
        end_at: null,
        is_all_day: false,
        status: 'confirmed',
        priority_score: 1,
        priority_reasons: {},
        source_provider: 'google',
        source_account_id: 'acc-1',
        updated_at: startAt,
      } as any,
    ])

    const brief = await service.getLatestPreparedBrief({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      limit: 5,
      domains: ['emails', 'schedules'],
    })

    expect(brief.counts).toEqual({ emails: 1, schedules: 1 })
    expect(brief.timestamps.latest_email_received_at).toEqual(receivedAt)
    expect(brief.timestamps.next_schedule_start_at).toEqual(startAt)
  })
})
