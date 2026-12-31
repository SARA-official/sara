import { afterEach, describe, expect, it, vi } from 'vitest'
import { evaluateOutboundGateForSender, readOutboundGateSetting, writeOutboundGateSetting } from './OutboundHardGateSettingService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const date = '2026-11-03T21:35:00.000Z'
const setting = (mode = 'own_addresses_only') => ({ mode, updated_by: userId, updated_at: date })
function database() {
  const executeQuery = vi.fn()
  const db: any = { getExecutor: () => ({ transformQuery: (query: unknown) => query,
    compileQuery: (query: unknown) => query, executeQuery }),
    transaction: () => ({ execute: (run: (tx: any) => unknown) => run(db) }) }
  return { db, executeQuery }
}
const original = process.env.OUTBOUND_MAIL_HARD_OFF

describe('dedicated outbound gate setting resolver', () => {
  afterEach(() => { if (original === undefined) delete process.env.OUTBOUND_MAIL_HARD_OFF; else process.env.OUTBOUND_MAIL_HARD_OFF = original })
  it('preserves default normal only on a successful missing-row read and fails closed on read error', async () => {
    const { db, executeQuery } = database()
    executeQuery.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('database unavailable'))
    expect(await readOutboundGateSetting(db, tenantId)).toMatchObject({ mode: 'normal', readable: true, updated_by: null })
    expect(await readOutboundGateSetting(db, tenantId)).toMatchObject({ mode: null, readable: false })
    expect(JSON.stringify(executeQuery.mock.calls[0])).toContain(tenantId)
  })
  it('reads the mode freshly for each evaluation and scopes own addresses by tenant, user, provider and active status', async () => {
    const { db, executeQuery } = database()
    executeQuery.mockResolvedValueOnce({ rows: [setting()] })
      .mockResolvedValueOnce({ rows: [{ account_email: 'sara.test_user@gmail.com' }] })
      .mockResolvedValueOnce({ rows: [setting('off')] })
    const input = { tenantId, userId, recipients: { to: ['sara.test_user+test123@gmail.com'] } }
    expect(await evaluateOutboundGateForSender(db, input)).toEqual({ allowed: true })
    expect(await evaluateOutboundGateForSender(db, input)).toMatchObject({ allowed: false, reason_code: 'mode_off' })
    expect(executeQuery).toHaveBeenCalledTimes(3)
    const scoped = JSON.stringify(executeQuery.mock.calls[1])
    for (const value of [tenantId, userId, "status = 'active'", "provider IN ('google', 'microsoft', 'imap')"])
      expect(scoped).toContain(value)
  })
  it.each(['read-error', 'null-email', 'empty-accounts'])('does not admit an own recipient with %s', async kind => {
    const { db, executeQuery } = database()
    executeQuery.mockResolvedValueOnce({ rows: [setting()] })
    if (kind === 'read-error') executeQuery.mockRejectedValueOnce(new Error('accounts unavailable'))
    else executeQuery.mockResolvedValueOnce({ rows: kind === 'null-email' ? [{ account_email: null }] : [] })
    expect(await evaluateOutboundGateForSender(db, { tenantId, userId, recipients: { to: ['sara.test_user@gmail.com'] } })).toMatchObject({ allowed: false })
  })
  it('host hard-off wins over normal even while setting storage is unavailable', async () => {
    const { db, executeQuery } = database()
    process.env.OUTBOUND_MAIL_HARD_OFF = 'true'
    executeQuery.mockRejectedValueOnce(new Error('database unavailable'))
    expect(await evaluateOutboundGateForSender(db, { tenantId, userId, recipients: { to: ['sara.test_user@gmail.com'] } })).toMatchObject({ allowed: false, reason_code: 'hard_off' })
  })
  it('changes the dedicated row and records old/new/verified actor in the same transaction', async () => {
    const { db, executeQuery } = database()
    const transaction = vi.spyOn(db, 'transaction')
    executeQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [setting('normal')] })
      .mockResolvedValueOnce({ rows: [setting('off')] }).mockResolvedValueOnce({ rows: [] })
    expect(await writeOutboundGateSetting(db, { tenantId, userId, mode: 'off' })).toEqual({
      mode: 'off', hard_off: false, readable: true, updated_by: userId, updated_at: date,
    })
    expect(transaction).toHaveBeenCalledOnce()
    expect(executeQuery).toHaveBeenCalledTimes(4)
    const queries = executeQuery.mock.calls.map(call => JSON.stringify(call))
    expect(queries[1]).toContain('FOR UPDATE')
    expect(queries[3]).toContain('outbound_hard_gate_setting_audit')
    expect(queries[3]).toContain('normal')
    expect(queries[3]).toContain('off')
    expect(queries.every(query => query.includes(tenantId))).toBe(true)
    expect(queries[3]).toContain(userId)
  })
})
