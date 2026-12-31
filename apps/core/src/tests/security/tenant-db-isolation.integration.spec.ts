import { randomUUID } from 'crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { tenantContextProof } from '../../config/tenant-context-pool'
import { env } from '../../config/env'
import {
  cleanupTenant,
  createTestDb,
  scopedFixtureSql,
  scopedFixtureWrite,
} from '../heartbeat/test-fixtures'

interface RuntimeContext {
  tenantId?: string | null
  userId?: string | null
  tenantRole?: string | null
  isPlatformAdmin?: boolean
}

interface SeededTenant {
  tenantId: string
  userId: string
  rows: Record<string, string>
}

interface RowTarget {
  table: string
  key: string
  label: string
}

type AuthEmailConfirmationColumn = 'email_confirmed_at' | 'confirmed_at'

const directTargets: RowTarget[] = [
  { table: 'contact', key: 'id', label: 'contact' },
  { table: 'company', key: 'id', label: 'company' },
  { table: 'task', key: 'id', label: 'task' },
  { table: 'chat_threads', key: 'id', label: 'chat_threads' },
  { table: 'email_thread', key: 'id', label: 'email_thread' },
  { table: 'integration_account', key: 'id', label: 'integration_account' },
  { table: 'sync_run', key: 'id', label: 'sync_run' },
  { table: 'assets', key: 'id', label: 'assets' },
  { table: 'asset_folders', key: 'id', label: 'asset_folders' },
  { table: 'asset_tags', key: 'id', label: 'asset_tags' },
  { table: 'object_ref', key: 'id', label: 'object_ref' },
  { table: 'prepared_object_metadata', key: 'id', label: 'prepared_object_metadata' },
  { table: 'calendar_event', key: 'id', label: 'calendar_event' },
]

const indirectTargets: RowTarget[] = [
  { table: 'chat_messages', key: 'id', label: 'chat_messages' },
  { table: 'thread_participant', key: 'id', label: 'thread_participant' },
  { table: 'sync_item', key: 'id', label: 'sync_item' },
  { table: 'integration_secret', key: 'id', label: 'integration_secret' },
  { table: 'asset_versions', key: 'id', label: 'asset_versions' },
  { table: 'asset_text', key: 'asset_version_id', label: 'asset_text' },
  { table: 'asset_folder_map', key: 'asset_id', label: 'asset_folder_map' },
  { table: 'asset_tag_map', key: 'asset_id', label: 'asset_tag_map' },
  { table: 'calendar_attendee', key: 'id', label: 'calendar_attendee' },
]

const allTargets = [...directTargets, ...indirectTargets]

const tenantA: SeededTenant = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  rows: {},
}
const tenantB: SeededTenant = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  rows: {},
}

const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})

const runtimePool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 4,
})

const fixtureDb = createTestDb()

function q(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error(`Unsafe SQL identifier: ${value}`)
  }
  return `"${value}"`
}

async function resolveAuthEmailConfirmationColumn(
  client: pg.PoolClient
): Promise<AuthEmailConfirmationColumn> {
  const result = await client.query<{ column_name: string }>(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'auth'
      AND table_name = 'users'
      AND column_name IN ('email_confirmed_at', 'confirmed_at')
    ORDER BY CASE column_name
      WHEN 'email_confirmed_at' THEN 0
      WHEN 'confirmed_at' THEN 1
    END
  `)
  const column = result.rows[0]?.column_name
  if (column === 'email_confirmed_at' || column === 'confirmed_at') {
    return column
  }
  throw new Error('auth.users must expose email_confirmed_at or confirmed_at')
}

function testEmail(prefix: string, userId: string): string {
  return `${prefix}-${userId.slice(0, 8)}@tenant-isolation.invalid`
}

function runtimeContext(seed: SeededTenant): RuntimeContext {
  return {
    tenantId: seed.tenantId,
    userId: seed.userId,
    tenantRole: 'user',
    isPlatformAdmin: false,
  }
}

async function setRuntimeContext(client: pg.PoolClient, context: RuntimeContext): Promise<void> {
  await client.query(
    `
      SELECT
        set_config('app.tenant_id', $1, false),
        set_config('app.user_id', $2, false),
        set_config('app.tenant_role', $3, false),
        set_config('app.is_platform_admin', $4, false)
    `,
    [
      context.tenantId?.trim() ?? '',
      context.userId?.trim() ?? '',
      context.tenantRole?.trim() ?? '',
      context.isPlatformAdmin ? 'true' : 'false',
    ]
  )
}

async function withRuntimeContext<T>(
  context: RuntimeContext,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await runtimePool.connect()
  try {
    await setRuntimeContext(client, context)
    return await fn(client)
  } finally {
    client.release()
  }
}

async function cleanupSeededData(): Promise<void> {
  for (const { tenantId, userId, rows } of [tenantA, tenantB]) {
    await scopedFixtureSql(fixtureDb, tenantId, async (client) => {
      // These child deletions invalidate the wiki epoch, which still needs its tenant.
      await client.query('DELETE FROM public.chat_messages WHERE id = $1', [rows.chat_messages])
      await client.query('DELETE FROM public.thread_participant WHERE id = $1', [rows.thread_participant])
      await client.query('DELETE FROM public.user_roles WHERE tenant_id = $1', [tenantId])
      await client.query('DELETE FROM public.user_profiles WHERE user_id = $1', [userId])
      await client.query('DELETE FROM public.user_preferences WHERE user_id = $1', [userId])
    })
    await scopedFixtureWrite(fixtureDb, tenantId, (trx) => cleanupTenant(trx, tenantId))
    await adminPool.query('DELETE FROM auth.users WHERE id = $1', [userId])
  }
}

async function seedTenant(
  seed: SeededTenant,
  label: 'a' | 'b',
  authEmailConfirmationColumn: AuthEmailConfirmationColumn
): Promise<void> {
  const ids = {
    hat: randomUUID(),
    contact: randomUUID(),
    company: randomUUID(),
    task: randomUUID(),
    chatThread: randomUUID(),
    chatMessage: randomUUID(),
    integrationAccount: randomUUID(),
    integrationSecret: randomUUID(),
    syncRun: randomUUID(),
    syncItem: randomUUID(),
    emailThread: randomUUID(),
    threadParticipant: randomUUID(),
    calendarEvent: randomUUID(),
    calendarAttendee: randomUUID(),
    asset: randomUUID(),
    assetVersion: randomUUID(),
    assetFolder: randomUUID(),
    assetTag: randomUUID(),
    objectId: randomUUID(),
    objectRef: randomUUID(),
    preparedObjectMetadata: randomUUID(),
  }

  // The contact projection triggers refuse mailbox rows without a tenant context.
  await scopedFixtureSql(fixtureDb, seed.tenantId, async (client) => {
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      seed.tenantId,
      `tenant-isolation-${label}-${seed.tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO auth.users (
          id, aud, role, email, ${q(authEmailConfirmationColumn)},
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        )
        VALUES ($1, 'authenticated', 'authenticated', $2, now(), '{}'::jsonb, $3::jsonb, now(), now())
      `,
      [
        seed.userId,
        testEmail(label, seed.userId),
        JSON.stringify({
          tenant_id: seed.tenantId,
          full_name: `Tenant Isolation ${label.toUpperCase()}`,
        }),
      ]
    )
    await client.query(
      'INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, $3)',
      [seed.userId, seed.tenantId, 'user']
    )
    await client.query('INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3)', [
      ids.hat,
      seed.tenantId,
      `Tenant Isolation Hat ${label}`,
    ])
    await client.query(
      'INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, $3, $4)',
      [ids.contact, seed.tenantId, 'Tenant', `Person ${label}`]
    )
    await client.query('INSERT INTO public.company (id, tenant_id, name) VALUES ($1, $2, $3)', [
      ids.company,
      seed.tenantId,
      `Tenant Isolation Company ${label}`,
    ])
    await client.query(
      'INSERT INTO public.task (id, tenant_id, hat_id, title) VALUES ($1, $2, $3, $4)',
      [ids.task, seed.tenantId, ids.hat, `Tenant Isolation Task ${label}`]
    )
    await client.query(
      `
        INSERT INTO public.chat_threads (id, tenant_id, owner_user_id, title, visibility)
        VALUES ($1, $2, $3, $4, 'private')
      `,
      [ids.chatThread, seed.tenantId, seed.userId, `Tenant Isolation Chat ${label}`]
    )
    await client.query(
      'INSERT INTO public.chat_messages (id, thread_id, role, content) VALUES ($1, $2, $3, $4)',
      [ids.chatMessage, ids.chatThread, 'user', `Tenant Isolation Message ${label}`]
    )
    await client.query(
      `
        INSERT INTO public.integration_account (
          id, tenant_id, user_id, provider, account_label, provider_account_id,
          enabled_products, capabilities, delta_cursor
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)
      `,
      [
        ids.integrationAccount,
        seed.tenantId,
        seed.userId,
        `Tenant Isolation Account ${label}`,
        `tenant-isolation-${label}-${ids.integrationAccount.slice(0, 8)}`,
      ]
    )
    await client.query(
      `
        INSERT INTO public.integration_secret (
          id, integration_account_id, secret_kind, auth_mechanism, secret_ciphertext, scopes, metadata
        )
        VALUES ($1, $2, 'password', 'plain', $3, ARRAY['mail'], '{}'::jsonb)
      `,
      [ids.integrationSecret, ids.integrationAccount, `ciphertext-${label}`]
    )
    await client.query(
      `
        INSERT INTO public.sync_run (
          id, tenant_id, user_id, integration_account_id, product, mode, status
        )
        VALUES ($1, $2, $3, $4, 'mail', 'full', 'success')
      `,
      [ids.syncRun, seed.tenantId, seed.userId, ids.integrationAccount]
    )
    await client.query(
      'INSERT INTO public.sync_item (id, sync_run_id, entity_type, source_object_id, action) VALUES ($1, $2, $3, $4, $5)',
      [ids.syncItem, ids.syncRun, 'message', `source-${label}`, 'upsert']
    )
    await client.query(
      `
        INSERT INTO public.email_thread (
          id, tenant_id, user_id, source_provider, source_account_id, source_object_id, last_message_at
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, now())
      `,
      [
        ids.emailThread,
        seed.tenantId,
        seed.userId,
        ids.integrationAccount,
        `thread-${label}-${ids.emailThread.slice(0, 8)}`,
      ]
    )
    await client.query(
      'INSERT INTO public.thread_participant (id, thread_id, email_norm, role) VALUES ($1, $2, $3, $4)',
      [ids.threadParticipant, ids.emailThread, `participant-${label}@example.invalid`, 'from']
    )
    await client.query(
      `
        INSERT INTO public.calendar_event (
          id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
          title, start_time, end_time
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, $6, now(), now() + interval '1 hour')
      `,
      [
        ids.calendarEvent,
        seed.tenantId,
        seed.userId,
        ids.integrationAccount,
        `calendar-${label}-${ids.calendarEvent.slice(0, 8)}`,
        `Tenant Isolation Event ${label}`,
      ]
    )
    await client.query(
      'INSERT INTO public.calendar_attendee (id, calendar_event_id, email) VALUES ($1, $2, $3)',
      [ids.calendarAttendee, ids.calendarEvent, `attendee-${label}@example.invalid`]
    )
    await client.query(
      `
        INSERT INTO public.assets (
          id, tenant_id, owner_id, original_filename, mime, status, current_version
        )
        VALUES ($1, $2, $3, $4, 'text/plain', 'ready', 1)
      `,
      [ids.asset, seed.tenantId, seed.userId, `tenant-isolation-${label}.txt`]
    )
    await client.query(
      `
        INSERT INTO public.asset_versions (
          id, asset_id, version_number, storage_bucket, storage_path,
          filename, mime, status, created_by
        )
        VALUES ($1, $2, 1, 'assets', $3, $4, 'text/plain', 'ready', $5)
      `,
      [
        ids.assetVersion,
        ids.asset,
        `tenant/${seed.tenantId}/tenant-isolation/${label}.txt`,
        `tenant-isolation-${label}.txt`,
        seed.userId,
      ]
    )
    await client.query(
      'INSERT INTO public.asset_text (asset_version_id, text_plain, text_source) VALUES ($1, $2, $3)',
      [ids.assetVersion, `Tenant Isolation Asset Text ${label}`, 'txt']
    )
    await client.query(
      `
        INSERT INTO public.asset_folders (id, tenant_id, name, created_by)
        VALUES ($1, $2, $3, $4)
      `,
      [ids.assetFolder, seed.tenantId, `Tenant Isolation Folder ${label}`, seed.userId]
    )
    await client.query(
      `
        INSERT INTO public.asset_tags (id, tenant_id, name)
        VALUES ($1, $2, $3)
      `,
      [ids.assetTag, seed.tenantId, `tenant-isolation-tag-${label}`]
    )
    await client.query(
      'INSERT INTO public.asset_folder_map (asset_id, folder_id) VALUES ($1, $2)',
      [ids.asset, ids.assetFolder]
    )
    await client.query('INSERT INTO public.asset_tag_map (asset_id, tag_id) VALUES ($1, $2)', [
      ids.asset,
      ids.assetTag,
    ])
    await client.query(
      `
        INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash)
        VALUES ($1, $2, 'asset', $3, $4)
      `,
      [ids.objectRef, seed.tenantId, ids.objectId, `hash-${label}-${ids.objectRef.slice(0, 8)}`]
    )
    await client.query(
      `
        INSERT INTO public.prepared_object_metadata (
          id, tenant_id, object_ref_id, object_type, object_id, source_hash
        )
        VALUES ($1, $2, $3, 'asset', $4, $5)
      `,
      [
        ids.preparedObjectMetadata,
        seed.tenantId,
        ids.objectRef,
        ids.objectId,
        `hash-${label}-${ids.objectRef.slice(0, 8)}`,
      ]
    )
  })

  seed.rows = {
    contact: ids.contact,
    company: ids.company,
    task: ids.task,
    chat_threads: ids.chatThread,
    chat_messages: ids.chatMessage,
    email_thread: ids.emailThread,
    thread_participant: ids.threadParticipant,
    sync_run: ids.syncRun,
    sync_item: ids.syncItem,
    integration_account: ids.integrationAccount,
    integration_secret: ids.integrationSecret,
    assets: ids.asset,
    asset_folders: ids.assetFolder,
    asset_tags: ids.assetTag,
    asset_versions: ids.assetVersion,
    asset_text: ids.assetVersion,
    asset_folder_map: ids.asset,
    asset_tag_map: ids.asset,
    object_ref: ids.objectRef,
    prepared_object_metadata: ids.preparedObjectMetadata,
    calendar_event: ids.calendarEvent,
    calendar_attendee: ids.calendarAttendee,
  }
}

async function countVisibleRows(context: RuntimeContext, target: RowTarget, rowId: string) {
  return withRuntimeContext(context, async (client) => {
    const result = await client.query(
      `SELECT count(*)::int AS count FROM public.${q(target.table)} WHERE ${q(target.key)} = $1`,
      [rowId]
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

async function updateById(context: RuntimeContext, target: RowTarget, rowId: string) {
  return withRuntimeContext(context, async (client) => {
    const result = await client.query(
      `UPDATE public.${q(target.table)} SET ${q(target.key)} = ${q(target.key)} WHERE ${q(target.key)} = $1`,
      [rowId]
    )
    return result.rowCount ?? 0
  })
}

async function deleteById(context: RuntimeContext, target: RowTarget, rowId: string) {
  return withRuntimeContext(context, async (client) => {
    const result = await client.query(
      `DELETE FROM public.${q(target.table)} WHERE ${q(target.key)} = $1`,
      [rowId]
    )
    return result.rowCount ?? 0
  })
}

describe('tenant DB isolation', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    await cleanupSeededData()
    const client = await adminPool.connect()
    let authEmailConfirmationColumn: AuthEmailConfirmationColumn
    try {
      authEmailConfirmationColumn = await resolveAuthEmailConfirmationColumn(client)
    } finally {
      client.release()
    }
    await seedTenant(tenantA, 'a', authEmailConfirmationColumn)
    await seedTenant(tenantB, 'b', authEmailConfirmationColumn)
  }, 30_000)

  afterAll(async () => {
    await cleanupSeededData()
    await fixtureDb.destroy()
    await adminPool.end()
    await runtimePool.end()
  }, 30_000)

  it('uses a restricted runtime role that cannot bypass RLS', async () => {
    await withRuntimeContext(runtimeContext(tenantA), async (client) => {
      const result = await client.query<{
        current_user: string
        rolsuper: boolean
        rolbypassrls: boolean
        tenant_id: string
      }>(`
        SELECT
          current_user,
          r.rolsuper,
          r.rolbypassrls,
          current_setting('app.tenant_id', true) AS tenant_id
        FROM pg_roles r
        WHERE r.rolname = current_user
      `)

      expect(result.rows[0]).toMatchObject({
        current_user: 'sara_app',
        rolsuper: false,
        rolbypassrls: false,
        tenant_id: tenantA.tenantId,
      })
    })
  })

  it('shows no seeded tenant rows without DB tenant context', async () => {
    for (const target of allTargets) {
      await expect(countVisibleRows({}, target, tenantA.rows[target.table])).resolves.toBe(0)
      await expect(countVisibleRows({}, target, tenantB.rows[target.table])).resolves.toBe(0)
    }
  })

  it('shows only rows belonging to the active tenant context', async () => {
    for (const target of allTargets) {
      await expect(
        countVisibleRows(runtimeContext(tenantA), target, tenantA.rows[target.table])
      ).resolves.toBe(1)
      await expect(
        countVisibleRows(runtimeContext(tenantA), target, tenantB.rows[target.table])
      ).resolves.toBe(0)
      await expect(
        countVisibleRows(runtimeContext(tenantB), target, tenantA.rows[target.table])
      ).resolves.toBe(0)
      await expect(
        countVisibleRows(runtimeContext(tenantB), target, tenantB.rows[target.table])
      ).resolves.toBe(1)
    }
  })

  it('prevents cross-tenant updates and deletes across direct and indirect tables', async () => {
    for (const target of allTargets) {
      await expect(
        updateById(runtimeContext(tenantA), target, tenantB.rows[target.table])
      ).resolves.toBe(0)
      await expect(
        deleteById(runtimeContext(tenantA), target, tenantB.rows[target.table])
      ).resolves.toBe(0)
      await expect(
        countVisibleRows(runtimeContext(tenantB), target, tenantB.rows[target.table])
      ).resolves.toBe(1)
    }
  })

  it('prevents direct cross-tenant inserts under a mismatched tenant context', async () => {
    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query(
          'INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, $3, $4)',
          [randomUUID(), tenantB.tenantId, 'Blocked', 'Cross Tenant']
        )
      )
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('prevents indirect cross-tenant child inserts under a mismatched tenant context', async () => {
    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query(
          'INSERT INTO public.chat_messages (id, thread_id, role, content) VALUES ($1, $2, $3, $4)',
          [randomUUID(), tenantB.rows.chat_threads, 'user', 'Blocked cross-tenant child insert']
        )
      )
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('allows same-tenant asset map inserts and blocks cross-tenant parents', async () => {
    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query('INSERT INTO public.asset_folder_map (asset_id, folder_id) VALUES ($1, $2)', [
          tenantA.rows.assets,
          tenantA.rows.asset_folders,
        ])
      )
    ).rejects.toMatchObject({ code: '23505' })

    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query('INSERT INTO public.asset_tag_map (asset_id, tag_id) VALUES ($1, $2)', [
          tenantA.rows.assets,
          tenantA.rows.asset_tags,
        ])
      )
    ).rejects.toMatchObject({ code: '23505' })

    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query('INSERT INTO public.asset_folder_map (asset_id, folder_id) VALUES ($1, $2)', [
          tenantA.rows.assets,
          tenantB.rows.asset_folders,
        ])
      )
    ).rejects.toMatchObject({ code: '42501' })

    await expect(
      withRuntimeContext(runtimeContext(tenantA), (client) =>
        client.query('INSERT INTO public.asset_tag_map (asset_id, tag_id) VALUES ($1, $2)', [
          tenantA.rows.assets,
          tenantB.rows.asset_tags,
        ])
      )
    ).rejects.toMatchObject({ code: '42501' })
  })
})

// Keep the key and both tenants local to this transaction. Every observed read uses
// the restricted role, including the compatibility check before key provisioning.
it('binds the signed tenant context to tenant, user, role, key and time window', async () => {
  const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  const secret = randomUUID()
  const own = [randomUUID(), randomUUID(), 'user'] as const
  const foreign = [randomUUID(), randomUUID(), 'user'] as const
  async function visible([tenant, user, role]: readonly string[], proof: string) {
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true),
              set_config('app.tenant_role', $3, true), set_config('app.tenant_proof', $4, true)`,
      [tenant, user, role, proof]
    )
    const result = await client.query(
      'SELECT count(*)::int AS n FROM public.tag WHERE tenant_id = ANY($1::uuid[])',
      [[own[0], foreign[0]]]
    )
    return result.rows[0].n
  }

  await client.connect()
  try {
    await client.query('BEGIN')
    for (const [tenant, user] of [own, foreign]) {
      await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
        tenant,
        `proof-${tenant}`,
      ])
      await client.query(
        `INSERT INTO auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data)
         VALUES ($1, 'authenticated', 'authenticated', $2, '{}', jsonb_build_object('tenant_id', $3::uuid))`,
        [user, `${user}@tenant-isolation.invalid`, tenant]
      )
      await client.query(
        "INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, 'user')",
        [user, tenant]
      )
      await client.query(
        `INSERT INTO public.tag (tenant_id, name) SELECT $1, 'proof-' || i FROM generate_series(1, $2::int) i`,
        [tenant, tenant === own[0] ? 100 : 200]
      )
    }
    await client.query('SET LOCAL ROLE sara_app')
    expect(await visible(own, ''), 'no key provisioned').toBe(100)
    expect(await visible(foreign, ''), 'foreign fixtures exist').toBe(200)
    await client.query('RESET ROLE')
    await client.query('INSERT INTO public.tenant_context_proof_key (secret) VALUES ($1)', [secret])
    await client.query('SET LOCAL ROLE sara_app')
    const privileges = await client.query(`
      SELECT role_name FROM unnest(ARRAY['sara_app', 'authenticated', 'anon']) AS role_name
      WHERE has_table_privilege(role_name, 'public.tenant_context_proof_key',
                                'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_any_column_privilege(role_name, 'public.tenant_context_proof_key',
                                     'SELECT,INSERT,UPDATE,REFERENCES')
         OR has_function_privilege(role_name, 'public.issue_tenant_context_proof(text)', 'EXECUTE')
    `)
    expect(privileges.rows).toEqual([])
    vi.stubEnv('SARA_TENANT_CONTEXT_PROOF_KEY', secret)
    const valid = tenantContextProof(...own)
    const expired = tenantContextProof(...own, Math.floor(Date.now() / 600_000) - 2)
    expect(await visible(own, valid), 'own proof').toBe(100)
    expect(await visible([foreign[0], own[1], own[2]], valid), 'foreign tenant').toBe(0)
    expect(await visible(foreign, valid), 'foreign tenant and user').toBe(0)
    expect(await visible(own, ''), 'missing proof').toBe(0)
    expect(await visible(own, expired), 'expired proof').toBe(0)
    expect(await visible([own[0], own[1], 'admin'], valid), 'changed role').toBe(0)
    vi.stubEnv('SARA_TENANT_CONTEXT_PROOF_KEY', randomUUID())
    expect(await visible(own, tenantContextProof(...own)), 'wrong key').toBe(0)
  } finally {
    vi.unstubAllEnvs()
    await client.query('ROLLBACK')
    await client.end()
  }
})
