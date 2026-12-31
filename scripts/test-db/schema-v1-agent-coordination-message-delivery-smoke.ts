import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const SENDER_A = '11111111-bbbb-4111-8111-111111111111'
const SENDER_B = '22222222-bbbb-4222-8222-222222222222'

function runtimeUrl(adminUrl: string, tenantId: string): string {
  const url = new URL(adminUrl)
  url.searchParams.set(
    'options',
    `-c role=sara_app -c app.tenant_id=${tenantId} -c app.is_platform_admin=false`
  )
  return url.toString()
}

async function insertMessage(
  pool: pg.Pool,
  input: {
    id: string
    tenantId: string
    senderId: string
    recipientId: string
  }
): Promise<void> {
  await pool.query(
    `INSERT INTO public.agent_coordination_message (
       id,
       tenant_id,
       sender_employee_id,
       recipient_employee_id,
       conversation_id,
       kind,
       body,
       idempotency_key,
       idempotency_fingerprint,
       sender_team_config_id,
       sender_team_config_version,
       sender_team_config_hash,
       recipient_team_config_id,
       recipient_team_config_version,
       recipient_team_config_hash
     ) VALUES (
       $1, $2, $3, $4, $1, 'inform', 'Schema V1 delivery smoke',
       $5, $6, $7, 1, 'schema-v1-delivery-smoke', $7, 1, 'schema-v1-delivery-smoke'
     )`,
    [
      input.id,
      input.tenantId,
      input.senderId,
      input.recipientId,
      `schema-v1-delivery-${input.id}`,
      input.id.replaceAll('-', '').padEnd(64, '0').slice(0, 64),
      randomUUID(),
    ]
  )
}

async function expectConstraintViolation(
  pool: pg.Pool,
  statement: string,
  messageId: string
): Promise<void> {
  await assert.rejects(
    pool.query(statement, [messageId]),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === '23514'
  )
}

async function main(): Promise<void> {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)

  const admin = new pg.Pool({ connectionString: target.url, max: 1 })
  const tenantA = new pg.Pool({ connectionString: runtimeUrl(target.url, TENANT_A), max: 1 })
  const tenantB = new pg.Pool({ connectionString: runtimeUrl(target.url, TENANT_B), max: 1 })
  const recipientA = randomUUID()
  const recipientB = randomUUID()
  const messageA = randomUUID()
  const messageB = randomUUID()

  try {
    const catalog = await admin.query<{
      column_name: string
      data_type: string
      is_nullable: string
      default_expression: string | null
    }>(`
      SELECT
        attribute.attname AS column_name,
        pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
        CASE WHEN attribute.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
        pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) AS default_expression
      FROM pg_catalog.pg_attribute AS attribute
      LEFT JOIN pg_catalog.pg_attrdef AS default_record
        ON default_record.adrelid = attribute.attrelid
       AND default_record.adnum = attribute.attnum
      WHERE attribute.attrelid = 'public.agent_coordination_message'::regclass
        AND attribute.attname = ANY (
          ARRAY['attempt', 'next_attempt_at', 'lease_owner', 'lease_until', 'blocked_reason']
        )
        AND NOT attribute.attisdropped
      ORDER BY attribute.attnum
    `)
    // atthasmissing (the fast-default ADD COLUMN path) is not asserted: since the 2026-10-05
    // baseline these columns are created with the table, so it is false on a fresh build and
    // stays true only on clusters that ran the folded migration. Storage detail, same contract.
    assert.deepEqual(catalog.rows, [
      {
        column_name: 'attempt',
        data_type: 'integer',
        is_nullable: 'NO',
        default_expression: '0',
      },
      {
        column_name: 'next_attempt_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        default_expression: 'transaction_timestamp()',
      },
      {
        column_name: 'lease_owner',
        data_type: 'text',
        is_nullable: 'YES',
        default_expression: null,
      },
      {
        column_name: 'lease_until',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        default_expression: null,
      },
      {
        column_name: 'blocked_reason',
        data_type: 'text',
        is_nullable: 'YES',
        default_expression: null,
      },
    ])

    const relation = await admin.query<{
      owner: string
      row_security: boolean
      force_row_security: boolean
      runtime_select: boolean
      runtime_insert: boolean
      runtime_update: boolean
      runtime_delete: boolean
    }>(`
      SELECT
        pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
        relation.relrowsecurity AS row_security,
        relation.relforcerowsecurity AS force_row_security,
        pg_catalog.has_table_privilege(
          'sara_app', 'public.agent_coordination_message', 'SELECT'
        ) AS runtime_select,
        pg_catalog.has_table_privilege(
          'sara_app', 'public.agent_coordination_message', 'INSERT'
        ) AS runtime_insert,
        pg_catalog.has_table_privilege(
          'sara_app', 'public.agent_coordination_message', 'UPDATE'
        ) AS runtime_update,
        pg_catalog.has_table_privilege(
          'sara_app', 'public.agent_coordination_message', 'DELETE'
        ) AS runtime_delete
      FROM pg_catalog.pg_class AS relation
      WHERE relation.oid = 'public.agent_coordination_message'::regclass
    `)
    assert.deepEqual(relation.rows, [
      {
        owner: 'sara_migration_admin',
        row_security: true,
        force_row_security: true,
        runtime_select: true,
        runtime_insert: true,
        runtime_update: true,
        runtime_delete: false,
      },
    ])

    const deliveryShape = await admin.query<{ definition: string }>(`
      SELECT pg_catalog.pg_get_constraintdef(constraint_record.oid) AS definition
      FROM pg_catalog.pg_constraint AS constraint_record
      WHERE constraint_record.conrelid = 'public.agent_coordination_message'::regclass
        AND constraint_record.conname = 'agent_coordination_message_delivery_shape_ck'
    `)
    assert.equal(deliveryShape.rowCount, 1)
    assert.match(deliveryShape.rows[0].definition, /delivery_state = 'pending'::text/u)
    assert.match(deliveryShape.rows[0].definition, /delivery_state = 'delivering'::text/u)
    assert.match(deliveryShape.rows[0].definition, /delivery_state = 'delivered'::text/u)
    assert.match(deliveryShape.rows[0].definition, /delivery_state = 'delivery_blocked'::text/u)

    const indexes = await admin.query<{ index_name: string; definition: string }>(`
      SELECT indexname AS index_name, indexdef AS definition
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'public'
        AND indexname = ANY (
          ARRAY[
            'agent_coordination_message_due_delivery_idx',
            'agent_coordination_message_expired_delivery_lease_idx'
          ]
        )
      ORDER BY indexname
    `)
    assert.equal(indexes.rowCount, 2)
    const due = indexes.rows.find((row) => row.index_name.endsWith('due_delivery_idx'))
    const lease = indexes.rows.find((row) => row.index_name.endsWith('lease_idx'))
    assert.match(
      due?.definition ?? '',
      /\(tenant_id, next_attempt_at, created_at, id\).*delivery_state = 'pending'::text.*next_attempt_at IS NOT NULL/u
    )
    assert.match(
      lease?.definition ?? '',
      /\(tenant_id, lease_until, created_at, id\).*delivery_state = 'delivering'::text.*lease_until IS NOT NULL/u
    )

    await admin.query(
      `INSERT INTO public.agent (
         id, tenant_id, name, display_name, agent_key, role, capabilities, active_projects,
         status, created_by
       ) VALUES
         ($1, $2, 'Delivery Recipient A', 'Delivery Recipient A', $3, 'project', '{}', '[]', 'active', 'system'),
         ($4, $5, 'Delivery Recipient B', 'Delivery Recipient B', $6, 'project', '{}', '[]', 'active', 'system')`,
      [
        recipientA,
        TENANT_A,
        `delivery-recipient-a-${recipientA}`,
        recipientB,
        TENANT_B,
        `delivery-recipient-b-${recipientB}`,
      ]
    )
    await insertMessage(tenantA, {
      id: messageA,
      tenantId: TENANT_A,
      senderId: SENDER_A,
      recipientId: recipientA,
    })
    await insertMessage(tenantB, {
      id: messageB,
      tenantId: TENANT_B,
      senderId: SENDER_B,
      recipientId: recipientB,
    })

    const defaults = await tenantA.query<{
      attempt: number
      next_attempt_at: Date | null
      lease_owner: string | null
      lease_until: Date | null
      blocked_reason: string | null
    }>(
      `SELECT attempt, next_attempt_at, lease_owner, lease_until, blocked_reason
       FROM public.agent_coordination_message
       WHERE id = $1`,
      [messageA]
    )
    assert.equal(defaults.rowCount, 1)
    assert.equal(defaults.rows[0].attempt, 0)
    assert.ok(defaults.rows[0].next_attempt_at instanceof Date)
    assert.equal(defaults.rows[0].lease_owner, null)
    assert.equal(defaults.rows[0].lease_until, null)
    assert.equal(defaults.rows[0].blocked_reason, null)

    assert.equal(
      (
        await tenantA.query('SELECT 1 FROM public.agent_coordination_message WHERE id = $1', [
          messageB,
        ])
      ).rowCount,
      0
    )
    assert.equal(
      (
        await tenantB.query(
          `UPDATE public.agent_coordination_message
           SET attempt = attempt + 1
           WHERE id = $1`,
          [messageA]
        )
      ).rowCount,
      0
    )

    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET lease_owner = 'incomplete-lease'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivering'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET lease_owner = 'pending-with-lease',
           lease_until = transaction_timestamp() + interval '30 seconds'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivered',
           next_attempt_at = NULL,
           lease_owner = 'delivered-with-lease',
           lease_until = transaction_timestamp() + interval '30 seconds'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivery_blocked',
           next_attempt_at = NULL,
           lease_owner = 'blocked-with-lease',
           lease_until = transaction_timestamp() + interval '30 seconds',
           blocked_reason = 'recipient unavailable'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivered'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivery_blocked',
           blocked_reason = 'recipient unavailable'
       WHERE id = $1`,
      messageA
    )
    await expectConstraintViolation(
      tenantA,
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivery_blocked',
           next_attempt_at = NULL
       WHERE id = $1`,
      messageA
    )

    const claimed = await tenantA.query<{ attempt: number; lease_owner: string }>(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivering',
           attempt = attempt + 1,
           lease_owner = 'schema-v1-smoke-worker',
           lease_until = transaction_timestamp() + interval '30 seconds'
       WHERE id = $1
       RETURNING attempt, lease_owner`,
      [messageA]
    )
    assert.deepEqual(claimed.rows, [{ attempt: 1, lease_owner: 'schema-v1-smoke-worker' }])

    await tenantA.query(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivered',
           next_attempt_at = NULL,
           lease_owner = NULL,
           lease_until = NULL
       WHERE id = $1`,
      [messageA]
    )
    const delivered = await tenantA.query<{
      delivery_state: string
      next_attempt_at: Date | null
      lease_owner: string | null
      lease_until: Date | null
    }>(
      `SELECT delivery_state, next_attempt_at, lease_owner, lease_until
       FROM public.agent_coordination_message
       WHERE id = $1`,
      [messageA]
    )
    assert.deepEqual(delivered.rows, [
      {
        delivery_state: 'delivered',
        next_attempt_at: null,
        lease_owner: null,
        lease_until: null,
      },
    ])

    await tenantB.query(
      `UPDATE public.agent_coordination_message
       SET delivery_state = 'delivery_blocked',
           next_attempt_at = NULL,
           blocked_reason = 'recipient unavailable'
       WHERE id = $1`,
      [messageB]
    )
    const blocked = await tenantB.query<{
      delivery_state: string
      next_attempt_at: Date | null
      lease_owner: string | null
      lease_until: Date | null
      blocked_reason: string | null
    }>(
      `SELECT delivery_state, next_attempt_at, lease_owner, lease_until, blocked_reason
       FROM public.agent_coordination_message
       WHERE id = $1`,
      [messageB]
    )
    assert.deepEqual(blocked.rows, [
      {
        delivery_state: 'delivery_blocked',
        next_attempt_at: null,
        lease_owner: null,
        lease_until: null,
        blocked_reason: 'recipient unavailable',
      },
    ])

    process.stdout.write('Schema V1 agent coordination message delivery smoke passed.\n')
  } finally {
    await Promise.allSettled([tenantA.end(), tenantB.end()])
    await admin
      .query('DELETE FROM public.agent_coordination_message WHERE id = ANY ($1::uuid[])', [
        [messageA, messageB],
      ])
      .catch(() => undefined)
    await admin
      .query('DELETE FROM public.agent WHERE id = ANY ($1::uuid[])', [[recipientA, recipientB]])
      .catch(() => undefined)
    await admin.end()
  }
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
