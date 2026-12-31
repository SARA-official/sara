import { randomUUID } from 'node:crypto'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * P16 employee mailbox: the APPLIED Schema V1 shape, not the design draft.
 *
 * This suite used to execute `docs/agent0826/draft-sql/DRAFT_agent_employee_mailbox.sql` on top
 * of Schema V1 and then assert the draft's own constraints. The draft is superseded by the real
 * chain — `database/migrations/V20260918060000__mailbox_send_path_foundation.sql` creates the
 * table and `V20260925001000__agent_coordination_message_delivery.sql` (migration train 5) adds
 * the durable delivery state — so the suite now reads what `pnpm test-db run --mode schema-v1`
 * actually installed. Applying the draft would recreate the relation this suite is meant to prove
 * exists (TD-041, scripts/validation/baselines/draft-schema-appliers.json).
 *
 * The invariants the draft suite protected are kept where the real chain carries them: closed
 * kind/reply/delivery-state shapes enforced by PostgreSQL, bounded recovery indexes, and forced
 * tenant isolation for `sara_app`. The draft's deparse-stability assertion is deliberately not
 * carried over: the real chain uses plain `CHECK (col IN (...))` predicates by design (see the
 * header of the send-path migration).
 */

const pool = new pg.Pool({
  connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 1,
})

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  senderA: randomUUID(),
  recipientA: randomUUID(),
  senderB: randomUUID(),
  recipientB: randomUUID(),
  hatA: randomUUID(),
  hatB: randomUUID(),
  actionA: randomUUID(),
  actionB: randomUUID(),
  messageA: randomUUID(),
  messageB: randomUUID(),
  teamConfigA: randomUUID(),
  teamConfigB: randomUUID(),
  runtimeUser: randomUUID(),
}

let client: pg.PoolClient

function rootMessageInsert(): string {
  return `
    INSERT INTO public.agent_coordination_message (
      id, tenant_id, sender_employee_id, recipient_employee_id,
      conversation_id, kind, subject, body, priority,
      idempotency_key, idempotency_fingerprint,
      sender_team_config_id, sender_team_config_version, sender_team_config_hash,
      recipient_team_config_id, recipient_team_config_version, recipient_team_config_hash,
      action_log_id
    ) VALUES (
      $1, $2, $3, $4,
      $1, $5, 'Mailbox rehearsal', 'Ref-backed message body', 'normal',
      $6, $7,
      $8, 1, 'team-config-v1',
      $8, 1, 'team-config-v1',
      $9
    )
  `
}

async function expectSqlError(input: {
  savepoint: string
  statement: string
  parameters: unknown[]
  code: string
}): Promise<void> {
  await client.query(`SAVEPOINT ${input.savepoint}`)
  await expect(client.query(input.statement, input.parameters)).rejects.toMatchObject({
    code: input.code,
  })
  await client.query(`ROLLBACK TO SAVEPOINT ${input.savepoint}`)
}

async function setSaraTenant(tenantId: string): Promise<void> {
  await client.query('SET ROLE sara_app')
  await client.query(
    `
      SELECT
        set_config('app.tenant_id', $1, false),
        set_config('app.user_id', $2, false),
        set_config('app.tenant_role', 'admin', false),
        set_config('app.is_platform_admin', 'false', false)
    `,
    [tenantId, ids.runtimeUser]
  )
}

describe('P16 employee mailbox applied Schema V1 contract', () => {
  beforeAll(async () => {
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.tenant (id, name) VALUES ($1, 'mailbox-a'), ($2, 'mailbox-b')`,
      [ids.tenantA, ids.tenantB]
    )
    await client.query(
      `INSERT INTO public.hats (id, tenant_id, name) VALUES
         ($1, $2, 'Mailbox A'),
         ($3, $4, 'Mailbox B')`,
      [ids.hatA, ids.tenantA, ids.hatB, ids.tenantB]
    )
    await client.query(
      `INSERT INTO public.agent (
         id, tenant_id, name, display_name, agent_key, role, capabilities, active_projects,
         status, created_by
       ) VALUES
         ($1, $2, 'Sender A', 'Sender A', $3, 'project', '{}'::jsonb, '[]'::jsonb, 'active', 'system'),
         ($4, $2, 'Recipient A', 'Recipient A', $5, 'project', '{}'::jsonb, '[]'::jsonb, 'active', 'system'),
         ($6, $7, 'Sender B', 'Sender B', $8, 'project', '{}'::jsonb, '[]'::jsonb, 'active', 'system'),
         ($9, $7, 'Recipient B', 'Recipient B', $10, 'project', '{}'::jsonb, '[]'::jsonb, 'active', 'system')`,
      [
        ids.senderA,
        ids.tenantA,
        `mailbox-sender-a-${ids.senderA.slice(0, 8)}`,
        ids.recipientA,
        `mailbox-recipient-a-${ids.recipientA.slice(0, 8)}`,
        ids.senderB,
        ids.tenantB,
        `mailbox-sender-b-${ids.senderB.slice(0, 8)}`,
        ids.recipientB,
        `mailbox-recipient-b-${ids.recipientB.slice(0, 8)}`,
      ]
    )
    await client.query(
      `INSERT INTO public.action_log (
         id, tenant_id, hat_id, agent_id, trace_id, source, actor_type, actor_id,
         idempotency_key, intent_json, status
       ) VALUES
         ($1, $2, $3, $4, $5, 'agent', 'agent', $4, 'mailbox-action-a', '{}'::jsonb, 'success'),
         ($6, $7, $8, $9, $10, 'agent', 'agent', $9, 'mailbox-action-b', '{}'::jsonb, 'success')`,
      [
        ids.actionA,
        ids.tenantA,
        ids.hatA,
        ids.senderA,
        randomUUID(),
        ids.actionB,
        ids.tenantB,
        ids.hatB,
        ids.senderB,
        randomUUID(),
      ]
    )
    await client.query(rootMessageInsert(), [
      ids.messageA,
      ids.tenantA,
      ids.senderA,
      ids.recipientA,
      'question',
      'message-a',
      'a'.repeat(64),
      ids.teamConfigA,
      ids.actionA,
    ])
    await client.query(rootMessageInsert(), [
      ids.messageB,
      ids.tenantB,
      ids.senderB,
      ids.recipientB,
      'question',
      'message-b',
      'b'.repeat(64),
      ids.teamConfigB,
      ids.actionB,
    ])
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('RESET ROLE')
      await client.query('ROLLBACK')
      client.release()
    }
    await pool.end()
  }, 30_000)

  it('carries the send-path columns and the train-5 delivery columns', async () => {
    const columns = await client.query<{
      column_name: string
      data_type: string
      is_nullable: 'YES' | 'NO'
      column_default: string | null
    }>(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agent_coordination_message'
    `)
    const byName = new Map(columns.rows.map((column) => [column.column_name, column]))

    for (const name of [
      'id',
      'tenant_id',
      'sender_employee_id',
      'recipient_employee_id',
      'recipient_session_id',
      'conversation_id',
      'reply_to_message_id',
      'related_object_type',
      'related_object_id',
      'kind',
      'subject',
      'body',
      'expects_reply',
      'priority',
      'evidence_refs_json',
      'artifact_refs_json',
      'idempotency_key',
      'idempotency_fingerprint',
      'sender_team_config_id',
      'sender_team_config_version',
      'sender_team_config_hash',
      'recipient_team_config_id',
      'recipient_team_config_version',
      'recipient_team_config_hash',
      'action_log_id',
      'delivery_state',
      'interaction_state',
      'created_at',
      'attempt',
      'next_attempt_at',
      'lease_owner',
      'lease_until',
      'blocked_reason',
    ]) {
      expect(byName.has(name), `column ${name}`).toBe(true)
    }

    expect(byName.get('attempt')).toMatchObject({
      data_type: 'integer',
      is_nullable: 'NO',
      column_default: '0',
    })
    expect(byName.get('next_attempt_at')).toMatchObject({
      data_type: 'timestamp with time zone',
      is_nullable: 'YES',
    })
    expect(byName.get('next_attempt_at')?.column_default).toContain('transaction_timestamp()')
    expect(byName.get('lease_owner')).toMatchObject({ data_type: 'text', is_nullable: 'YES' })
    expect(byName.get('lease_until')).toMatchObject({
      data_type: 'timestamp with time zone',
      is_nullable: 'YES',
    })
    expect(byName.get('blocked_reason')).toMatchObject({ data_type: 'text', is_nullable: 'YES' })
    expect(byName.get('delivery_state')).toMatchObject({ data_type: 'text', is_nullable: 'NO' })
    expect(byName.get('delivery_state')?.column_default).toContain("'pending'")

    const fresh = await client.query<{
      delivery_state: string
      interaction_state: string
      attempt: number
      due: boolean
    }>(
      `SELECT delivery_state, interaction_state, attempt, next_attempt_at IS NOT NULL AS due
       FROM public.agent_coordination_message WHERE id = $1`,
      [ids.messageA]
    )
    expect(fresh.rows).toEqual([
      { delivery_state: 'pending', interaction_state: 'open', attempt: 0, due: true },
    ])
  })

  it('names every closed-shape CHECK and bounds recovery scans with partial indexes', async () => {
    const constraints = await client.query<{ conname: string }>(`
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.agent_coordination_message'::regclass
        AND contype = 'c'
    `)
    const names = constraints.rows.map(({ conname }) => conname)
    expect(names).toEqual(
      expect.arrayContaining([
        'agent_coordination_message_related_ref_pair_ck',
        'agent_coordination_message_related_object_type_ck',
        'agent_coordination_message_reply_shape_ck',
        'agent_coordination_message_distinct_participants_ck',
        'agent_coordination_message_attempt_nonnegative_ck',
        'agent_coordination_message_lease_pair_ck',
        'agent_coordination_message_lease_owner_bounded_ck',
        'agent_coordination_message_blocked_reason_bounded_ck',
        'agent_coordination_message_delivery_shape_ck',
      ])
    )

    const indexes = await client.query<{ indexname: string; definition: string }>(`
      SELECT indexname, indexdef AS definition
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'agent_coordination_message_due_delivery_idx',
          'agent_coordination_message_expired_delivery_lease_idx'
        )
      ORDER BY indexname
    `)
    expect(indexes.rows).toHaveLength(2)
    const due = indexes.rows.find(({ indexname }) => indexname.endsWith('due_delivery_idx'))
    const reclaim = indexes.rows.find(({ indexname }) => indexname.endsWith('lease_idx'))
    expect(due?.definition).toContain('(tenant_id, next_attempt_at, created_at, id)')
    expect(due?.definition).toContain("delivery_state = 'pending'::text")
    expect(due?.definition).toContain('next_attempt_at IS NOT NULL')
    expect(due?.definition).not.toContain('delivery_blocked')
    expect(reclaim?.definition).toContain('(tenant_id, lease_until, created_at, id)')
    expect(reclaim?.definition).toContain("delivery_state = 'delivering'::text")
    expect(reclaim?.definition).toContain('lease_until IS NOT NULL')
  })

  it('enforces reply and full delivery state shapes in PostgreSQL', async () => {
    const base = [
      randomUUID(),
      ids.tenantA,
      ids.senderA,
      ids.recipientA,
      'not-a-kind',
      'invalid-kind',
      'c'.repeat(64),
      ids.teamConfigA,
      ids.actionA,
    ]
    await expectSqlError({
      savepoint: 'invalid_kind',
      statement: rootMessageInsert(),
      parameters: base,
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'reply_without_parent',
      statement: rootMessageInsert(),
      parameters: [...base.slice(0, 4), 'reply', 'reply-without-parent', ...base.slice(6)],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'pending_without_due_time',
      statement: `UPDATE public.agent_coordination_message SET next_attempt_at = NULL WHERE id = $1`,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'negative_attempt',
      statement: `UPDATE public.agent_coordination_message SET attempt = -1 WHERE id = $1`,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'blocked_still_due',
      statement: `
        UPDATE public.agent_coordination_message
        SET delivery_state = 'delivery_blocked', blocked_reason = 'recipient unavailable'
        WHERE id = $1
      `,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'blocked_without_reason',
      statement: `
        UPDATE public.agent_coordination_message
        SET delivery_state = 'delivery_blocked', next_attempt_at = NULL
        WHERE id = $1
      `,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'delivered_still_due',
      statement: `UPDATE public.agent_coordination_message SET delivery_state = 'delivered' WHERE id = $1`,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'delivering_without_lease',
      statement: `UPDATE public.agent_coordination_message SET delivery_state = 'delivering' WHERE id = $1`,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'delivering_with_blank_lease_owner',
      statement: `
        UPDATE public.agent_coordination_message
        SET delivery_state = 'delivering',
            lease_owner = '   ',
            lease_until = transaction_timestamp() + interval '30 seconds'
        WHERE id = $1
      `,
      parameters: [ids.messageA],
      code: '23514',
    })
    await expectSqlError({
      savepoint: 'lease_owner_without_expiry',
      statement: `
        UPDATE public.agent_coordination_message
        SET delivery_state = 'delivering', lease_owner = 'mailbox-worker'
        WHERE id = $1
      `,
      parameters: [ids.messageA],
      code: '23514',
    })

    await client.query(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivering',
           attempt = attempt + 1,
           lease_owner = 'mailbox-worker',
           lease_until = transaction_timestamp() + interval '30 seconds'
       WHERE id = $1`,
      [ids.messageA]
    )
    await client.query(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivered',
           next_attempt_at = NULL,
           lease_owner = NULL,
           lease_until = NULL
       WHERE id = $1`,
      [ids.messageA]
    )
    const delivered = await client.query<{ delivery_state: string; attempt: number }>(
      `SELECT delivery_state, attempt FROM public.agent_coordination_message WHERE id = $1`,
      [ids.messageA]
    )
    expect(delivered.rows).toEqual([{ delivery_state: 'delivered', attempt: 1 }])

    await client.query(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivery_blocked',
           next_attempt_at = NULL,
           blocked_reason = 'recipient unavailable'
       WHERE id = $1`,
      [ids.messageB]
    )
  })

  it('forces tenant row-level security on both mailbox tables', async () => {
    const tables = await client.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      owner: string
    }>(`
      SELECT relname, relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
      FROM pg_class
      WHERE oid IN (
        'public.agent_coordination_message'::regclass,
        'public.agent_coordination_message_reply_wait'::regclass
      )
      ORDER BY relname
    `)
    expect(tables.rows).toEqual([
      {
        relname: 'agent_coordination_message',
        relrowsecurity: true,
        relforcerowsecurity: true,
        owner: 'sara_migration_admin',
      },
      {
        relname: 'agent_coordination_message_reply_wait',
        relrowsecurity: true,
        relforcerowsecurity: true,
        owner: 'sara_migration_admin',
      },
    ])

    const policies = await client.query<{
      tablename: string
      policyname: string
      cmd: string
      roles: string[]
    }>(`
      SELECT tablename::text, policyname::text, cmd, roles::text[] AS roles
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('agent_coordination_message', 'agent_coordination_message_reply_wait')
      ORDER BY tablename, policyname
    `)
    expect(policies.rows).toEqual([
      {
        tablename: 'agent_coordination_message',
        policyname: 'sara_app_tenant_isolation',
        cmd: 'ALL',
        roles: ['sara_app'],
      },
      {
        tablename: 'agent_coordination_message_reply_wait',
        policyname: 'sara_app_tenant_isolation',
        cmd: 'ALL',
        roles: ['sara_app'],
      },
    ])
  })

  it('allows same-tenant rows and hides/rejects cross-tenant rows as sara_app', async () => {
    await setSaraTenant(ids.tenantA)
    const visible = await client.query<{ id: string }>(
      `SELECT id::text
       FROM public.agent_coordination_message
       WHERE id = $1 OR id = $2
       ORDER BY id`,
      [ids.messageA, ids.messageB]
    )
    expect(visible.rows).toEqual([{ id: ids.messageA }])

    const sameTenantMessageId = randomUUID()
    await client.query(rootMessageInsert(), [
      sameTenantMessageId,
      ids.tenantA,
      ids.senderA,
      ids.recipientA,
      'inform',
      'message-a-runtime',
      'd'.repeat(64),
      ids.teamConfigA,
      ids.actionA,
    ])
    expect(
      (
        await client.query<{ id: string }>(
          'SELECT id::text FROM public.agent_coordination_message WHERE id = $1',
          [sameTenantMessageId]
        )
      ).rows
    ).toEqual([{ id: sameTenantMessageId }])

    const crossTenantUpdate = await client.query(
      `UPDATE public.agent_coordination_message SET interaction_state = 'closed' WHERE id = $1`,
      [ids.messageB]
    )
    expect(crossTenantUpdate.rowCount).toBe(0)

    await expectSqlError({
      savepoint: 'cross_tenant_insert',
      statement: rootMessageInsert(),
      parameters: [
        randomUUID(),
        ids.tenantB,
        ids.senderB,
        ids.recipientB,
        'inform',
        'message-b-runtime',
        'e'.repeat(64),
        ids.teamConfigB,
        ids.actionB,
      ],
      code: '42501',
    })
    await client.query('RESET ROLE')
  })
})
