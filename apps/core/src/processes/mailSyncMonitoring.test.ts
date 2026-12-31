import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { observeMailSyncSilence } from './mailSyncMonitoring'

const tenant = '00000000-0000-4000-8000-000000000001'
const now = new Date('2026-11-06T10:00:00Z')
describe('per-account mail sync silence', () => {
  it('alerts after 30 minutes without success even when another account succeeds, and measures recovery', async () => {
    let rows = [
      { id: 'paused-scheduler', account_label: 'Postfach A', last_success_at: new Date(now.getTime() - 1_800_001) },
      { id: 'live', account_label: 'Postfach B', last_success_at: now },
      { id: 'boundary', account_label: 'Postfach C', last_success_at: new Date(now.getTime() - 1_799_999) },
    ]
    const f = createRecordingKysely(index => index % 2 === 0 ? rows : [])
    const result = await observeMailSyncSilence(f.db, tenant, now)
    expect(result.findings).toEqual([expect.objectContaining({
      code: 'mail_sync_silence',
      key: `mail_sync_silence:paused-scheduler:${rows[0].last_success_at.toISOString()}`,
      title: 'Mail-Abruf seit 10:29 ohne Erfolg (Konto Postfach A): kein Fehlercode erfasst',
    })])
    expect(result.measuredCodes).toEqual(['mail_sync_silence', 'mail_sync_overdue'])
    const query = f.queries[0]
    expect(query.parameters).toContain(tenant)
    expect(query.sql).toContain('sr.tenant_id=a.tenant_id')
    expect(query.sql).not.toContain('sr.product=')
    expect(query.sql).toContain("sr.status='success'")
    expect(query.sql).toContain('sr.finished_at IS NOT NULL')
    expect(query.sql).toContain('COALESCE(last_success.finished_at,a.created_at)')
    expect(query.sql).toContain("a.status IN ('active','error')")
    expect(query.sql).toContain("a.last_heartbeat_error->>'code' IS DISTINCT FROM")
    expect(query.parameters).toContain('OAUTH_RECONNECT_REQUIRED')
    expect(query.sql).toContain('a.heartbeat_sync_enabled=true')
    expect(query.sql).not.toMatch(/next_sync_at|next_retry_at|processing_lease/)
    rows = rows.map(r => ({ ...r, last_success_at: now }))
    expect(await observeMailSyncSilence(f.db, tenant, now)).toEqual({ findings: [], measuredCodes: ['mail_sync_silence', 'mail_sync_overdue'] })
  })

  it('does not claim recovery when the account read fails', async () => {
    const f = createRecordingKysely(() => { throw new Error('database unavailable') })
    await expect(observeMailSyncSilence(f.db, tenant, now)).rejects.toThrow('database unavailable')
  })
})

it('journals overdue discovery candidates without tenant admission and measures recovery only on complete reads', async () => {
  let overdue = true
  const f = createRecordingKysely(index => index % 2 === 0 ? [] : overdue ? [{ id: 'owner-fixture', account_label: 'TEST Postfach' }] : [])
  const result = await observeMailSyncSilence(f.db, tenant, now)
  expect(result.findings).toEqual([expect.objectContaining({ code: 'mail_sync_overdue', key: 'mail_sync_overdue:owner-fixture' })])
  const q = f.queries[1]
  expect(q.sql).toContain('"tenant_id" =')
  expect(q.parameters).toContain(tenant)
  expect(q.sql).toContain('"heartbeat_sync_enabled" =')
  expect(q.sql).toContain('"processing_lease_until" is null')
  expect(q.sql).toContain('COALESCE(next_retry_at, next_sync_at) <')
  expect(q.parameters).toContainEqual(new Date(now.getTime() - 2 * 60 * 60 * 1000))
  expect(q.sql).not.toMatch(/tenant_id" (?:not )?in/)
  overdue = false
  expect((await observeMailSyncSilence(f.db, tenant, now)).findings).toEqual([])
  const failed = createRecordingKysely(index => { if (index === 1) throw new Error('overdue query failed'); return [] })
  await expect(observeMailSyncSilence(failed.db, tenant, now)).rejects.toThrow('overdue query failed')
})


it('opens at the exact 30-minute boundary, with one line per account and the real stored error code', async () => {
  const f = createRecordingKysely(index => index === 0 ? [{
    id: 'failed', account_label: 'TEST Konto', last_success_at: new Date(now.getTime() - 1_800_000), last_error_code: 'SYNC_ERROR',
  }] : [{ id: 'failed', account_label: 'TEST Konto' }])
  const result = await observeMailSyncSilence(f.db, tenant, now)
  expect(result.findings).toHaveLength(1)
  expect(result.findings[0].title).toBe('Mail-Abruf seit 10:30 ohne Erfolg (Konto TEST Konto): SYNC_ERROR')
})

it('does not open or claim recovery outside Vienna working hours, including summer time', async () => {
  for (const timestamp of ['2026-11-06T06:59:00Z', '2026-11-06T22:00:00Z', '2026-07-06T21:00:00Z']) {
    const night = new Date(timestamp)
    const f = createRecordingKysely(index => index === 0 ? [{
      id: 'stale', account_label: 'TEST Konto', last_success_at: new Date(night.getTime() - 1_800_000),
    }] : [])
    const result = await observeMailSyncSilence(f.db, tenant, night)
    expect(result.findings).toEqual([])
    expect(result.measuredCodes).not.toContain('mail_sync_silence')
  }
})
