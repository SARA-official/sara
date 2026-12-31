import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

/**
 * DB-backed claim and double-send guard for the outbound drain (W11-A2-T02, compose acceptance
 * step 5). Runs only under the integration runner against the governed Schema V1 test database:
 *   pnpm --filter @sara/core test:integration -- src/services/outbound
 * The cancel case needs migration M2, which that database is built with.
 */
const holder = vi.hoisted(() => ({ db: null as Kysely<Database> | null }))
vi.mock('../../../config/database', () => ({
  // Module singletons call getDatabase() at import, before beforeAll creates the pool.
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          if (!holder.db) throw new Error('test database not initialised')
          const value = (holder.db as any)[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: {} }))

import {
  cleanupTenant,
  createTestDb,
  ensureTenant,
  id,
} from '../../../tests/heartbeat/test-fixtures'
import { OutboundSendService } from '../../OutboundSendService'
import { readOutboundGateSetting, writeOutboundGateSetting } from '../delivery/OutboundHardGateSettingService'
import { OutboundDeliveryCommands } from '../delivery/OutboundDeliveryCommands'
import { runWithHumanOutboundControl } from '../delivery/HumanSendApproval'
import {
  inspectOutboundDeliverySchema,
  resetOutboundDeliverySchemaCache,
} from '../schema/outboundDeliverySchema'

let db: Kysely<Database>
let tenantId: string
let userId: string
let accountId: string

async function queuedSend(subject: string): Promise<string> {
  const draftId = id()
  await sql`
    INSERT INTO public.outbound_draft (id, tenant_id, user_id, version, state, subject, body_text,
      to_addrs, source_account_id)
    VALUES (${draftId}::uuid, ${tenantId}::uuid, ${userId}::uuid, 2, 'queued', ${subject}, 'Body',
      '[{"email":"to@example.com"}]'::jsonb, ${accountId}::uuid)
  `.execute(db)
  const sendId = id()
  await sql`
    INSERT INTO public.outbound_send (id, tenant_id, user_id, source_account_id, provider, from_addr,
      to_addrs, subject, body_text, send_status, draft_id, draft_version, request_id)
    VALUES (${sendId}::uuid, ${tenantId}::uuid, ${userId}::uuid, ${accountId}::uuid, 'google',
      '{"email":"me@example.com"}'::jsonb, '[{"email":"to@example.com"}]'::jsonb, ${subject},
      'Body', 'queued', ${draftId}::uuid, 1, ${id()}::uuid)
  `.execute(db)
  return sendId
}

async function sendRow(sendId: string) {
  const result = await sql<{ send_status: string; retry_count: number }>`
    SELECT send_status::text AS send_status, retry_count FROM public.outbound_send
    WHERE id = ${sendId}::uuid
  `.execute(db)
  return result.rows[0]
}

describe('outbound claim against a real database', () => {
  beforeAll(() => {
    db = createTestDb()
    holder.db = db
  })
  afterAll(async () => {
    await db.destroy()
  })
  beforeEach(async () => {
    tenantId = id()
    userId = id()
    accountId = id()
    resetOutboundDeliverySchemaCache()
    await ensureTenant(db, tenantId)
    await db.transaction().execute(async tx => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
        set_config('app.user_id', ${userId}, true)`.execute(tx)
      await sql`
      INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_label,
        provider_account_id, status, enabled_products, capabilities, delta_cursor, account_email)
      VALUES (${accountId}::uuid, ${tenantId}::uuid, ${userId}::uuid, 'google', 'Outbound test',
        ${`acct-${accountId.slice(0, 8)}`}, 'active', '{"mail":true}'::jsonb, '{}'::jsonb,
        '{}'::jsonb, 'me@example.com')
      `.execute(tx)
    })
  })
  afterEach(async () => {
    await sql`DELETE FROM public.outbound_send_attempt WHERE send_id IN (
      SELECT id FROM public.outbound_send WHERE tenant_id = ${tenantId}::uuid)`.execute(db)
    await sql`DELETE FROM public.outbound_draft_request WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.outbound_send WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.outbound_draft WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await db.transaction().execute(async tx => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
        set_config('app.user_id', ${userId}, true)`.execute(tx)
      await cleanupTenant(tx, tenantId)
    })
  })

  it('lets two concurrent workers deliver each queued send exactly once', async () => {
    const sends = await Promise.all(
      Array.from({ length: 6 }, (_, index) => queuedSend(`Message ${index}`))
    )
    const delivered: string[] = []
    const worker = () => {
      const service = new OutboundSendService()
      vi.spyOn(service as any, 'deliverOutbound').mockImplementation(async (row: any) => {
        delivered.push(row.id)
        await new Promise((resolve) => setTimeout(resolve, 50))
        return {
          provider_reference: `ref-${row.id}`,
          provider_result: { accepted: true, provider: 'google' },
        }
      })
      return service.processQueued({ tenant_id: tenantId, user_id: userId, limit: 10 })
    }
    const [first, second] = await Promise.all([worker(), worker()])
    expect(first.processed + second.processed).toBe(6)
    expect(first.failed + second.failed).toBe(0)
    expect([...delivered].sort()).toEqual([...sends].sort())
    for (const sendId of sends) {
      expect(await sendRow(sendId)).toEqual({ send_status: 'sent', retry_count: 1 })
    }
    const attempts = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM public.outbound_send_attempt
      WHERE send_id = ANY(${sends}::uuid[]) AND outcome = 'accepted'
    `.execute(db)
    expect(Number(attempts.rows[0]!.count)).toBe(6)
  })

  it('blocks the real drain without a provider call, restores the same draft and never retries', async () => {
    const otherTenant = id()
    await ensureTenant(db, otherTenant)
    try {
      expect(await readOutboundGateSetting(db, tenantId)).toMatchObject({ mode: 'normal', readable: true })
      await writeOutboundGateSetting(db, { tenantId, userId, mode: 'off' })
      expect(await readOutboundGateSetting(db, otherTenant)).toMatchObject({ mode: 'normal' })
      const audit = await sql<{ old_mode: string; new_mode: string; changed_by: string }>`
        SELECT old_mode, new_mode, changed_by FROM public.outbound_hard_gate_setting_audit
        WHERE tenant_id = ${tenantId}::uuid
      `.execute(db)
      expect(audit.rows).toEqual([{ old_mode: 'normal', new_mode: 'off', changed_by: userId }])
      const sendId = await queuedSend('TEST hard gate')
      const service = new OutboundSendService()
      const google = vi.spyOn(service as any, 'sendViaGoogle')
      expect(await service.processQueued({ tenant_id: tenantId, user_id: userId })).toEqual({ processed: 0, failed: 1 })
      expect(google).not.toHaveBeenCalled()
      const state = await sql<{ send_status: string; retry_eligible: boolean; next_retry_at: string | null;
        state: string; version: number; blocked_reason: string; subject: string; reason_code: string; outcome: string }>`
        SELECT s.send_status::text, s.retry_eligible, s.next_retry_at,
          d.state, d.version, d.blocked_reason, d.subject, a.reason_code, a.outcome
        FROM public.outbound_send s JOIN public.outbound_draft d ON d.id = s.draft_id
        JOIN public.outbound_send_attempt a ON a.send_id = s.id
        WHERE s.id = ${sendId}::uuid
      `.execute(db)
      expect(state.rows).toEqual([expect.objectContaining({ send_status: 'blocked', retry_eligible: false,
        next_retry_at: null, state: 'draft', version: 3, subject: 'TEST hard gate',
        reason_code: 'mode_off', outcome: 'not_accepted', blocked_reason: expect.stringContaining('Gesperrt') })])
      expect(await service.processQueued({ tenant_id: tenantId, user_id: userId })).toEqual({ processed: 0, failed: 0 })
      expect(google).not.toHaveBeenCalled()
    } finally { await cleanupTenant(db, otherTenant) }
  })

  it('enforces setting/audit RLS under the actual app role without cross-tenant access', async () => {
    const otherTenant = id()
    await ensureTenant(db, otherTenant)
    await writeOutboundGateSetting(db, { tenantId, userId, mode: 'own_addresses_only' })
    await writeOutboundGateSetting(db, { tenantId: otherTenant, userId, mode: 'off' })
    try {
      await db.transaction().execute(async tx => {
        await sql`SET LOCAL ROLE sara_app`.execute(tx)
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
          set_config('app.user_id', ${userId}, true), set_config('app.is_platform_admin', 'false', true)`.execute(tx)
        const settings = await sql<{ tenant_id: string }>`SELECT tenant_id FROM public.outbound_hard_gate_setting`.execute(tx)
        const audit = await sql<{ tenant_id: string }>`SELECT tenant_id FROM public.outbound_hard_gate_setting_audit`.execute(tx)
        expect(settings.rows).toEqual([{ tenant_id: tenantId }])
        expect(audit.rows).toEqual([{ tenant_id: tenantId }])
        const hidden = await sql`UPDATE public.outbound_hard_gate_setting SET mode = 'normal'
          WHERE tenant_id = ${otherTenant}::uuid RETURNING tenant_id`.execute(tx)
        expect(hidden.rows).toEqual([])
      })
      await expect(db.transaction().execute(async tx => {
        await sql`SET LOCAL ROLE sara_app`.execute(tx)
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
          set_config('app.is_platform_admin', 'false', true)`.execute(tx)
        await sql`INSERT INTO public.outbound_hard_gate_setting_audit
          (tenant_id, old_mode, new_mode, changed_by)
          VALUES (${otherTenant}::uuid, 'off', 'normal', ${userId}::uuid)`.execute(tx)
      })).rejects.toMatchObject({ code: '42501' })
    } finally { await cleanupTenant(db, otherTenant) }
  })

  it('moves an expired lease to delivery_unknown and never claims it again', async () => {
    const sendId = await queuedSend('Stuck')
    await sql`
      UPDATE public.outbound_send
      SET send_status = 'sending', lease_owner = 'dead-worker', retry_count = 1,
          lease_until = now() - interval '1 minute', attempt_id = ${'a'.repeat(64)}
      WHERE id = ${sendId}::uuid
    `.execute(db)
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound')
    expect(await service.processQueued({ tenant_id: tenantId, user_id: userId })).toEqual({
      processed: 0,
      failed: 0,
    })
    expect(deliver).not.toHaveBeenCalled()
    expect((await sendRow(sendId))?.send_status).toBe('delivery_unknown')
  })

  it('does not dispatch a cancelled send when the S19 due job wakes its actor', async () => {
    const sendId = await queuedSend('TEST 8.39 due job cancelled')
    const commands = new OutboundDeliveryCommands(db)
    await runWithHumanOutboundControl({ tenantId, userId, sendId, action: 'cancel' },
      () => commands.cancel({ tenantId, userId }, sendId))
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound')
    // Same entry point and scope as the outbound_send_due Learner job, after the hold.
    expect(await service.processQueued({ tenant_id: tenantId, user_id: userId, limit: 1 }))
      .toEqual({ processed: 0, failed: 0 })
    expect(deliver).not.toHaveBeenCalled()
    const result = await sql<{ send_status: string; sent_at: Date | null }>`
      SELECT send_status, sent_at FROM public.outbound_send WHERE id = ${sendId}::uuid
    `.execute(db)
    expect(result.rows[0]).toMatchObject({ send_status: 'cancelled', sent_at: null })
  })

  it('cancels a queued send before the claim, and refuses once a worker holds it', async () => {
    // The integration database is built from database/migrations, so M2 must be present here.
    expect(await inspectOutboundDeliverySchema(db)).toMatchObject({ ready: true, missing: [] })
    const actor = { tenantId, userId }
    const commands = new OutboundDeliveryCommands(db)
    const cancelled = await queuedSend('Cancel me')
    expect((await commands.cancel(actor, cancelled)).state).toBe('cancelled')
    const claimedSend = await queuedSend('Too late')
    await sql`
      UPDATE public.outbound_send SET send_status = 'sending', lease_owner = 'w',
        lease_until = now() + interval '2 minutes', retry_count = 1
      WHERE id = ${claimedSend}::uuid
    `.execute(db)
    await expect(commands.cancel(actor, claimedSend)).rejects.toMatchObject({
      code: 'SEND_NOT_CANCELLABLE',
    })
    const service = new OutboundSendService()
    const deliver = vi.spyOn(service as any, 'deliverOutbound')
    await service.processQueued({ tenant_id: tenantId, user_id: userId })
    expect(deliver).not.toHaveBeenCalled()
    expect((await sendRow(cancelled))?.send_status).toBe('cancelled')
  })
})
