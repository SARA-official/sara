import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { NotificationService } from './NotificationService'

const input = { tenantId: 'tenant-a', userId: 'user-a', runId: 'planner-a',
  sourceRunId: 'source-a', threadId: 'thread-a' }

function fixture(origin?: 'acceptance' | 'lane_test', missingSource = false) {
  let exists = false
  let store: ReturnType<typeof createRecordingKysely>
  store = createRecordingKysely(index => {
    const { sql } = store.queries[index]
    if (sql.includes('from "agent_session_run"')) return missingSource ? [] : [{ tool_scope_snapshot_json: { origin } }]
    if (sql.includes('from "user_profiles"')) return [{ id: 'profile-a' }]
    if (sql.startsWith('update "user_notification"')) return exists ? [{}] : []
    if (sql.startsWith('insert into "user_notification"')) exists = true
    return []
  })
  return store
}

function inserted(store: ReturnType<typeof fixture>, key: string) {
  const query = store.queries.find(q => q.sql.startsWith('insert into "user_notification"'))!
  const columns = query.sql.match(/\(([^)]+)\) values/)![1].split(',').map(s => s.trim().replaceAll('"', ''))
  return query.parameters[columns.indexOf(key)]
}

describe('WorkPlanner intervention notification origin and deduplication', () => {
  it.each([undefined, 'acceptance'] as const)('keeps one scoped message with origin %s', async origin => {
    const store = fixture(origin), service = new NotificationService(store.db)
    await service.notifyWorkPlannerNeedsAttention(input)
    await service.notifyWorkPlannerNeedsAttention(input)
    expect(store.queries.filter(q => q.sql.startsWith('insert into "user_notification"'))).toHaveLength(1)
    expect(inserted(store, 'tenant_id')).toBe(input.tenantId)
    expect(inserted(store, 'user_id')).toBe(input.userId)
    expect(inserted(store, 'dedupe_key')).toBe('workplanner.handoff.needs_attention:planner-a')
    expect(inserted(store, 'href')).toBe('/chat?conversation=thread-a')
    if (origin === 'acceptance') {
      expect(inserted(store, 'metadata')).toMatchObject({ origin: 'acceptance' })
      expect(inserted(store, 'toast_shown_at')).toBeInstanceOf(Date)
    } else expect(inserted(store, 'toast_shown_at')).toBeNull()
    const update = store.queries.find(q => q.sql.startsWith('update "user_notification"'))!
    expect(update.sql).not.toContain('"dismissed_at" =')
    expect(update.sql).not.toContain('"resolved_at" =')
    expect(store.queries[0].parameters).toEqual(expect.arrayContaining(['tenant-a', 'source-a']))
  })

  it('suppresses lane_test completely', async () => {
    const store = fixture('lane_test')
    await new NotificationService(store.db).notifyWorkPlannerNeedsAttention(input)
    expect(store.queries.some(q => /^(insert|update)/.test(q.sql))).toBe(false)
  })

  it('does not treat an unreadable explicit source run as an owner run', async () => {
    const store = fixture(undefined, true)
    await expect(new NotificationService(store.db).notifyWorkPlannerNeedsAttention(input))
      .rejects.toThrow('NOTIFICATION_SOURCE_RUN_UNAVAILABLE')
    expect(store.queries).toHaveLength(1)
  })
})
