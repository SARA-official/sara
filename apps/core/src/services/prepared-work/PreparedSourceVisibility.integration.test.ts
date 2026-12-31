import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  preparedObjectMailboxAccessPredicate,
  type PreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'
import {
  preparedNativeTextQuery,
  preparedSourceAuthorizationQuery,
  withPreparedSourceStatementTimeout,
} from './PreparedSourceVisibility'

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const integration = databaseUrl ? describe.sequential : describe.skip
const tenantId = randomUUID(),
  foreignTenantId = randomUUID(),
  userId = randomUUID(),
  foreignUserId = randomUUID()
const fixtureSchema = `prepared_visibility_176d_${randomUUID().replaceAll('-', '')}`
const sourceHash = 'ab'.repeat(32)
const access: PreparedObjectMailboxAccess = {
  use: 'processing',
  tenantId,
  mailboxOwnerUserId: userId,
  hasActiveMailbox: true,
}
interface Reference {
  id: string
  objectType: string
  sourceHash: string
  auth: boolean
  native: boolean
  label: string
  assetVersionId?: string
}

/** Exact old builders from 9ac390dc60. Only execution becomes compilation for fixture-schema routing. */
function oldAuthorization(
  db: Kysely<Database>,
  input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
    access: PreparedObjectMailboxAccess
  }
) {
  return db
    .selectFrom('object_ref as ref')
    .select('ref.id')
    .where('ref.tenant_id', '=', input.tenantId)
    .where('ref.id', '=', input.objectRefId)
    .where('ref.source_hash', '=', input.sourceHash)
    .where('ref.deleted_at', 'is', null)
    .where('ref.no_ai_usage', '=', false)
    .where(
      sql<boolean>`(
      ref.object_type <> 'email_message' OR EXISTS (
        SELECT 1 FROM email_message message
        WHERE message.tenant_id = ref.tenant_id AND message.id = ref.object_id::uuid
          AND ${emailMessageCorrespondencePredicate('message')}
      )
    )`
    )
    .where(
      sql<boolean>`(
      ref.object_type <> 'asset' OR EXISTS (
        SELECT 1 FROM assets asset
        WHERE asset.tenant_id = ref.tenant_id AND asset.id = ref.object_id::uuid
          AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = FALSE
      )
    )`
    )
    .where(
      sql<boolean>`(
      ref.object_type <> 'asset_version' OR EXISTS (
        SELECT 1 FROM asset_versions version
        JOIN assets asset ON asset.id = version.asset_id AND asset.tenant_id = ref.tenant_id
        WHERE version.id = ref.object_id::uuid
          AND version.deleted_at IS NULL AND version.status <> 'deleted'
          AND version.version_number = asset.current_version
          AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = FALSE
      )
    )`
    )
    .where(
      sql<boolean>`(
      ref.object_type <> 'email_attachment' OR EXISTS (
        SELECT 1 FROM email_attachment attachment
        JOIN email_message message ON message.id = attachment.email_message_id
          AND message.tenant_id = attachment.tenant_id
        WHERE attachment.tenant_id = ref.tenant_id AND attachment.id = ref.object_id::uuid
          AND attachment.deleted_at IS NULL AND ${emailMessageCorrespondencePredicate('message')}
      )
    )`
    )
    .where(
      preparedObjectMailboxAccessPredicate(
        {
          tenantId: 'ref.tenant_id',
          objectType: 'ref.object_type',
          objectId: 'ref.object_id',
          objectRefId: 'ref.id',
          sourceProvider: 'ref.source_provider',
        },
        input.access
      )
    )
    .compile()
}

function oldNative(
  db: Kysely<Database>,
  input: { tenantId: string; objectRefId: string; assetVersionId?: string }
) {
  const { tenantId, objectRefId, assetVersionId } = input
  return db
    .selectFrom('object_ref as ref')
    .select('ref.id')
    .where('ref.tenant_id', '=', tenantId)
    .where('ref.id', '=', objectRefId)
    .where('ref.deleted_at', 'is', null)
    .where('ref.no_ai_usage', '=', false)
    .where(
      sql<boolean>`(
        (ref.object_type = 'email_message' AND EXISTS (
          SELECT 1 FROM email_message message WHERE message.tenant_id = ref.tenant_id
          AND message.id = ref.object_id::uuid AND ${emailMessageCorrespondencePredicate('message')}
          AND NULLIF(BTRIM(COALESCE(NULLIF(BTRIM(message.body_clean_text), ''), message.body_text)), '') IS NOT NULL
        )) OR (ref.object_type = 'chat_message' AND EXISTS (
          SELECT 1 FROM chat_messages message JOIN chat_threads thread ON thread.id = message.thread_id
          WHERE thread.tenant_id = ref.tenant_id AND message.id = ref.object_id::uuid
            AND message.role IN ('user', 'assistant') AND message.ai_context_enabled IS NOT FALSE
            AND message.deleted_at IS NULL
            AND message.superseded_by_message_id IS NULL
            AND NULLIF(BTRIM(message.content), '') IS NOT NULL
        )) OR (ref.object_type = 'asset' AND EXISTS (
          SELECT 1 FROM assets asset JOIN asset_versions version
            ON version.asset_id = asset.id
              AND version.version_number = asset.current_version
          JOIN asset_text text ON text.asset_version_id = version.id
          WHERE asset.tenant_id = ref.tenant_id AND asset.id = ref.object_id::uuid
            AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = FALSE
            AND version.deleted_at IS NULL AND version.status <> 'deleted' AND NULLIF(BTRIM(text.text_plain), '') IS NOT NULL
            ${assetVersionId ? sql`AND version.id = ${assetVersionId}::uuid` : sql``}
        ))
      )`
    )
    .compile()
}

integration('1.76-D prepared-source eligibility and bounded connections', () => {
  let admin: pg.Pool, pool: pg.Pool, db: Kysely<Database>
  const references: Reference[] = []
  const tables = [
    'object_ref',
    'email_message',
    'email_thread',
    'email_attachment',
    'assets',
    'asset_versions',
    'asset_text',
    'asset_sources',
    'artifact_output',
    'integration_account',
    'tenant_settings',
    'user_profiles',
    'chat_threads',
    'chat_messages',
    'user_settings',
    'uconnector_record',
    'uconnector_connection',
    'uconnector_resource_activation',
    'contact_source_link',
    'contact_merge_redirect',
    'marker',
  ]

  function inFixture(statement: string) {
    return tables.reduce(
      (value, table) =>
        value
          .replace(new RegExp(`\\bpublic\\.${table}\\b`, 'gu'), `"${fixtureSchema}"."${table}"`)
          .replaceAll(`"public"."${table}"`, `"${fixtureSchema}"."${table}"`),
      statement
    )
  }
  async function execute(statement: string, parameters: unknown[] = []) {
    return admin.query(inFixture(statement), parameters)
  }
  async function reference(
    objectType: string,
    objectId: string,
    label: string,
    auth: boolean,
    native: boolean,
    overrides: {
      deleted?: boolean
      noAi?: boolean
      tenantId?: string
      provider?: string | null
      hash?: string
    } = {}
  ) {
    const id = randomUUID()
    await execute(`INSERT INTO public.object_ref VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
      id,
      overrides.tenantId ?? tenantId,
      objectId,
      objectType,
      overrides.hash ?? sourceHash,
      overrides.deleted ? new Date() : null,
      overrides.noAi ?? false,
      overrides.provider ?? null,
    ])
    const ref: Reference = { id, objectType, sourceHash, auth, native, label }
    references.push(ref)
    return ref
  }
  async function mailbox(owner = userId, status = 'active') {
    const id = randomUUID()
    await execute(
      `INSERT INTO public.integration_account (id,tenant_id,user_id,status) VALUES ($1,$2,$3,$4)`,
      [id, tenantId, owner, status]
    )
    return id
  }
  async function mail(
    label: string,
    options: {
      owner?: string
      accountStatus?: string
      deleted?: boolean
      superseded?: boolean
      text?: string
      clean?: string | null
      noAi?: boolean
      refDeleted?: boolean
      hash?: string
      kind?: string
      providerState?: string
      tenantId?: string
    } = {}
  ) {
    const id = randomUUID(),
      owner = options.owner ?? userId
    const account = await mailbox(owner, options.accountStatus)
    const threadId = randomUUID()
    await execute(`INSERT INTO public.email_thread VALUES ($1,$2,$3,$4)`, [
      threadId,
      tenantId,
      owner,
      account,
    ])
    await execute(
      `INSERT INTO public.email_message
      (id,tenant_id,user_id,source_account_id,thread_id,deleted_at,superseded_by_message_id,body_text,body_clean_text,message_kind,provider_state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        options.tenantId ?? tenantId,
        owner,
        account,
        threadId,
        options.deleted ? new Date() : null,
        options.superseded ? randomUUID() : null,
        options.text ?? 'A stored email body',
        options.clean ?? null,
        options.kind ?? 'received',
        options.providerState ?? 'active',
      ]
    )
    const auth =
      !options.deleted &&
      !options.superseded &&
      !options.noAi &&
      !options.refDeleted &&
      !options.hash &&
      owner === userId &&
      (options.accountStatus ?? 'active') === 'active' &&
      !['draft', 'sara_draft'].includes(options.kind ?? '') &&
      options.providerState !== 'deleted' &&
      !options.tenantId
    const native =
      !options.deleted &&
      !options.superseded &&
      !options.noAi &&
      !options.refDeleted &&
      Boolean(
        (
          options.clean?.trim() ||
          options.text ||
          (options.text === '' ? '' : 'A stored email body')
        ).trim()
      ) &&
      !['draft', 'sara_draft'].includes(options.kind ?? '') &&
      options.providerState !== 'deleted' &&
      !options.tenantId
    const ref = await reference('email_message', id, label, auth, native, {
      noAi: options.noAi,
      deleted: options.refDeleted,
      hash: options.hash,
      tenantId: options.tenantId,
    })
    return { ref, id, threadId, owner, account }
  }
  async function chat(
    label: string,
    options: {
      deleted?: boolean
      superseded?: boolean
      text?: string
      enabled?: boolean | null
      role?: string
      privateBinding?: boolean
    } = {}
  ) {
    const id = randomUUID(),
      threadId = randomUUID()
    await execute(`INSERT INTO public.chat_threads VALUES ($1,$2,$3,'private',$4)`, [
      threadId,
      tenantId,
      userId,
      randomUUID(),
    ])
    await execute(`INSERT INTO public.chat_messages VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      id,
      threadId,
      options.role ?? 'user',
      options.enabled === undefined ? true : options.enabled,
      options.deleted ? new Date() : null,
      options.superseded ? randomUUID() : null,
      options.text ?? 'Stored chat text',
    ])
    if (options.privateBinding)
      await execute(`INSERT INTO public.user_settings VALUES ($1,$2,'sara.proactive',$3::jsonb)`, [
        tenantId,
        foreignUserId,
        JSON.stringify({ thread_id: threadId }),
      ])
    await reference(
      'chat_message',
      id,
      label,
      !options.privateBinding,
      !options.deleted &&
        !options.superseded &&
        options.enabled !== false &&
        (options.role ?? 'user') !== 'tool' &&
        Boolean((options.text ?? 'Stored chat text').trim())
    )
  }
  async function asset(
    label: string,
    options: {
      noAi?: boolean
      deleted?: boolean
      versionDeleted?: boolean
      text?: string
      rendered?: boolean
      foreignOwner?: boolean
      mailOwner?: string
    } = {}
  ) {
    const id = randomUUID(),
      version = randomUUID()
    await execute(`INSERT INTO public.assets VALUES ($1,$2,$3,$4,'active',$5,1)`, [
      id,
      tenantId,
      options.foreignOwner ? foreignUserId : userId,
      options.deleted ? new Date() : null,
      options.noAi ?? false,
    ])
    await execute(`INSERT INTO public.asset_versions VALUES ($1,$2,1,$3,'active',$4::jsonb)`, [
      version,
      id,
      options.versionDeleted ? new Date() : null,
      JSON.stringify(options.rendered ? { source: 'artifact_render_worker' } : {}),
    ])
    await execute(`INSERT INTO public.asset_text VALUES ($1,$2)`, [
      version,
      options.text ?? 'Stored asset text',
    ])
    if (options.rendered)
      await execute(
        `INSERT INTO public.asset_sources VALUES ($1,'sara','artifact_render:fixture:png:slide-page-1',NULL,NULL)`,
        [id]
      )
    if (options.mailOwner) {
      const parent = await mail(`${label}:parent`, { owner: options.mailOwner })
      await execute(
        `INSERT INTO public.asset_sources VALUES ($1,'mail','fixture','email_message',$2)`,
        [id, parent.id]
      )
    }
    const auth =
      !options.deleted &&
      !options.noAi &&
      !options.rendered &&
      (!options.mailOwner || options.mailOwner === userId)
    const native =
      !options.deleted &&
      !options.noAi &&
      !options.versionDeleted &&
      Boolean((options.text ?? 'Stored asset text').trim())
    const ref = await reference('asset', id, label, auth, native)
    ref.assetVersionId = version
    await reference(
      'asset_version',
      version,
      `${label}:version`,
      auth && !options.versionDeleted,
      false
    )
    const staleVersion = randomUUID()
    await execute(`INSERT INTO public.asset_versions VALUES ($1,$2,0,NULL,'active','{}')`, [
      staleVersion,
      id,
    ])
    await reference('asset_version', staleVersion, `${label}:old-version`, false, false)
    return ref
  }
  async function attachment(
    label: string,
    options: { deleted?: boolean; owner?: string; parentSuperseded?: boolean } = {}
  ) {
    const parent = await mail(`${label}:parent`, {
      owner: options.owner,
      superseded: options.parentSuperseded,
    })
    const id = randomUUID()
    await execute(`INSERT INTO public.email_attachment VALUES ($1,$2,$3,$4,$5,$6,NULL)`, [
      id,
      tenantId,
      parent.id,
      parent.owner,
      parent.account,
      options.deleted ? new Date() : null,
    ])
    await reference(
      'email_attachment',
      id,
      label,
      !options.deleted && !options.parentSuperseded && (options.owner ?? userId) === userId,
      false
    )
  }
  async function connector(
    label: string,
    options: { inactive?: boolean; foreignOwner?: boolean; deletedRemote?: boolean } = {}
  ) {
    const id = randomUUID(),
      refId = randomUUID(),
      connection = randomUUID(),
      activation = randomUUID(),
      account = randomUUID()
    await execute(
      `INSERT INTO public.integration_account (id,tenant_id,user_id,status,scope_type,connector_key)
      VALUES ($1,$2,$3,$4,$5,'legacy.uconnector')`,
      [
        account,
        tenantId,
        options.foreignOwner ? foreignUserId : null,
        options.inactive ? 'revoked' : 'active',
        options.foreignOwner ? 'user' : 'tenant',
      ]
    )
    await execute(`INSERT INTO public.uconnector_connection VALUES ($1,$2,$3,'connected')`, [
      connection,
      tenantId,
      account,
    ])
    await execute(
      `INSERT INTO public.uconnector_resource_activation VALUES ($1,$2,$3,'records','active')`,
      [activation, tenantId, connection]
    )
    await execute(
      `INSERT INTO public.object_ref VALUES ($1,$2,$3,'uconnector_record',$4,NULL,FALSE,'uconnector')`,
      [refId, tenantId, id, sourceHash]
    )
    await execute(`INSERT INTO public.uconnector_record VALUES ($1,$2,$3,$4,'records',$5,$6)`, [
      id,
      tenantId,
      connection,
      activation,
      options.deletedRemote ? new Date() : null,
      refId,
    ])
    references.push({
      id: refId,
      objectType: 'uconnector_record',
      sourceHash,
      auth: !options.inactive && !options.foreignOwner && !options.deletedRemote,
      native: false,
      label,
    })
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    await admin.query(`CREATE SCHEMA "${fixtureSchema}"`)
    await execute(`
      CREATE TABLE public.object_ref (id uuid PRIMARY KEY,tenant_id uuid,object_id uuid,object_type text,source_hash text,deleted_at timestamptz,no_ai_usage boolean,source_provider text,privacy_flags jsonb DEFAULT '{}');
      CREATE TABLE public.email_message (id uuid PRIMARY KEY,tenant_id uuid,user_id uuid,source_account_id uuid,thread_id uuid,deleted_at timestamptz,superseded_by_message_id uuid,
        body_text text,body_clean_text text,message_kind text,provider_state text,direction text DEFAULT 'inbound',flags jsonb DEFAULT '{}',raw jsonb DEFAULT '{}',folder_role text,source_provider public.provider_enum DEFAULT 'google');
      CREATE TABLE public.email_thread (id uuid PRIMARY KEY,tenant_id uuid,user_id uuid,source_account_id uuid);
      CREATE TABLE public.email_attachment (id uuid PRIMARY KEY,tenant_id uuid,email_message_id uuid,user_id uuid,source_account_id uuid,deleted_at timestamptz,asset_id uuid);
      CREATE TABLE public.integration_account (id uuid PRIMARY KEY,tenant_id uuid,user_id uuid,status text,deleted_at timestamptz,scope_type text,provider text,connector_key text,connector_definition_revision_id uuid,capabilities jsonb DEFAULT '{}');
      CREATE TABLE public.tenant_settings (tenant_id uuid,key text,value jsonb);
      CREATE TABLE public.user_profiles (tenant_id uuid,user_id uuid);
      CREATE TABLE public.assets (id uuid PRIMARY KEY,tenant_id uuid,owner_id uuid,deleted_at timestamptz,status text,no_ai_usage boolean,current_version int);
      CREATE TABLE public.asset_versions (id uuid PRIMARY KEY,asset_id uuid,version_number int,deleted_at timestamptz,status text,metadata jsonb);
      CREATE TABLE public.asset_text (asset_version_id uuid,text_plain text);
      CREATE TABLE public.asset_sources (asset_id uuid,source_provider text,source_object_id text,source_parent_type text,source_parent_id uuid);
      CREATE TABLE public.artifact_output (asset_version_id uuid,role text);
      CREATE TABLE public.chat_threads (id uuid PRIMARY KEY,tenant_id uuid,owner_user_id uuid,visibility text,assigned_agent_id uuid,category text);
      CREATE TABLE public.chat_messages (id uuid PRIMARY KEY,thread_id uuid,role text,ai_context_enabled boolean,deleted_at timestamptz,superseded_by_message_id uuid,content text);
      CREATE TABLE public.user_settings (tenant_id uuid,user_id uuid,key text,value jsonb);
      CREATE TABLE public.uconnector_connection (id uuid PRIMARY KEY,tenant_id uuid,canonical_account_id uuid,status text);
      CREATE TABLE public.uconnector_resource_activation (id uuid PRIMARY KEY,tenant_id uuid,connection_id uuid,resource_key text,status text);
      CREATE TABLE public.uconnector_record (id uuid PRIMARY KEY,tenant_id uuid,connection_id uuid,activation_id uuid,resource_key text,deleted_remote_at timestamptz,object_ref_id uuid);
      CREATE TABLE public.contact_source_link (tenant_id uuid,person_id uuid,uconnector_record_id uuid,unlinked_at timestamptz);
      CREATE TABLE public.contact_merge_redirect (tenant_id uuid,source_id uuid,target_id uuid);
      CREATE TABLE public.marker (value text);
    `)
    await execute(`INSERT INTO public.user_profiles VALUES ($1,$2),($1,$3)`, [
      tenantId,
      userId,
      foreignUserId,
    ])
    await mail('current own email')
    await mail('deleted email', { deleted: true })
    await mail('superseded email', { superseded: true })
    await mail('no-ai email ref', { noAi: true })
    await mail('deleted email ref', { refDeleted: true })
    await mail('changed source hash', { hash: 'cd'.repeat(32) })
    await mail('foreign mailbox', { owner: foreignUserId })
    await mail('revoked mailbox', { accountStatus: 'revoked' })
    await mail('empty native email', { text: '   ' })
    await mail('blank clean text falls back to body', { clean: '  ', text: 'Fallback text' })
    await mail('draft email', { kind: 'draft' })
    await mail('provider-deleted email', { providerState: 'deleted' })
    await mail('foreign tenant source', { tenantId: foreignTenantId })
    await chat('current chat')
    await chat('deleted chat', { deleted: true })
    await chat('superseded chat', { superseded: true })
    await chat('empty chat', { text: '  ' })
    await chat('disabled chat', { enabled: false })
    await chat('legacy enabled chat', { enabled: null })
    await chat('tool role chat', { role: 'tool' })
    await chat('private proactive binding', { privateBinding: true })
    await asset('current asset')
    await asset('deleted asset', { deleted: true })
    await asset('no-ai asset', { noAi: true })
    await asset('deleted current version', { versionDeleted: true })
    await asset('empty asset text', { text: '  ' })
    await asset('rendered slide backing', { rendered: true })
    await asset('foreign mail attachment asset', { mailOwner: foreignUserId })
    await attachment('current attachment')
    await attachment('deleted attachment', { deleted: true })
    await attachment('foreign attachment', { owner: foreignUserId })
    await attachment('superseded parent attachment', { parentSuperseded: true })
    await connector('active tenant connector')
    await connector('revoked connector account', { inactive: true })
    await connector('foreign private connector', { foreignOwner: true })
    await connector('remote-deleted connector', { deletedRemote: true })
    await reference('note', randomUUID(), 'ordinary source remains eligible', true, false)
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    const adapter = {
      connect: async () => {
        const client = await pool.connect()
        await client.query(`SET search_path TO "${fixtureSchema}",public,pg_catalog`)
        return {
          query: (statement: string, parameters: unknown[]) =>
            client.query(inFixture(statement), parameters),
          release: () => client.release(),
        }
      },
      end: () => pool.end(),
    }
    db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: adapter as unknown as pg.Pool }),
    })
  })

  afterAll(async () => {
    if (db) await db.destroy()
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${fixtureSchema}" CASCADE`)
      await admin.end()
    }
  })

  async function rows(compiled: CompiledQuery) {
    return (await db.executeQuery(compiled)).rows
  }
  it('matches both original selects for every source family and denied fixture without weakening authority', async () => {
    const totals = new Map<string, number>()
    for (const ref of references) {
      totals.set(ref.objectType, (totals.get(ref.objectType) ?? 0) + 1)
      await runWithDatabaseTenantContext(
        { tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
        async () => {
          const input = {
            tenantId,
            objectRefId: ref.id,
            sourceHash: ref.sourceHash,
            objectType: ref.objectType,
            access,
          }
          const current = await rows(preparedSourceAuthorizationQuery(db, input).compile())
          expect(current, `${ref.label}: authorization equals original`).toEqual(
            await rows(oldAuthorization(db, input))
          )
          expect(current.length > 0, `${ref.label}: authorization allow/deny`).toBe(ref.auth)
          const nativeInput = { tenantId, objectRefId: ref.id }
          const native = await rows(preparedNativeTextQuery(db, nativeInput).compile())
          expect(native, `${ref.label}: native text equals original`).toEqual(
            await rows(oldNative(db, nativeInput))
          )
          expect(native.length > 0, `${ref.label}: native text allow/deny`).toBe(ref.native)
          if (ref.assetVersionId) {
            for (const assetVersionId of [ref.assetVersionId, randomUUID()]) {
              const versionInput = { ...nativeInput, assetVersionId }
              expect(
                await rows(preparedNativeTextQuery(db, versionInput).compile()),
                `${ref.label}: exact current asset version`
              ).toEqual(await rows(oldNative(db, versionInput)))
            }
          }
        }
      )
    }
    expect([...totals.keys()].sort()).toEqual([
      'asset',
      'asset_version',
      'chat_message',
      'email_attachment',
      'email_message',
      'note',
      'uconnector_record',
    ])
    const readable = references.find((ref) => ref.label === 'current own email')!
    const input = {
      tenantId: foreignTenantId,
      objectRefId: readable.id,
      sourceHash,
      objectType: readable.objectType,
      access,
    }
    expect(await rows(preparedSourceAuthorizationQuery(db, input).compile())).toEqual([])
    expect(await rows(preparedNativeTextQuery(db, input).compile())).toEqual([])
  })

  it.each([1, 2, 3])(
    'cancels one slow statement after five seconds, denies it once and returns the pool slot (%i)',
    async () => {
      const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      let calls = 0
      const prior = (
        await sql<{
          timeout: string
        }>`SELECT current_setting('statement_timeout') AS timeout`.execute(db)
      ).rows[0].timeout
      const started = performance.now()
      try {
        const result = await withPreparedSourceStatementTimeout(
          db,
          { tenantId, objectRefId: randomUUID(), check: 'native_text' },
          async (scoped) => {
            calls += 1
            return sql`SELECT pg_sleep(10)`.execute(scoped)
          }
        )
        expect(result).toBeNull()
        expect(calls).toBe(1)
        expect(performance.now() - started).toBeGreaterThanOrEqual(4_900)
        expect(performance.now() - started).toBeLessThan(8_000)
        expect(log).toHaveBeenCalledOnce()
        expect(log).toHaveBeenCalledWith(
          '[prepared-work] Source visibility check denied',
          expect.objectContaining({
            code: 'PREPARED_SOURCE_VISIBILITY_TIMEOUT',
            database_code: '57014',
            check: 'native_text',
          })
        )
        expect((await sql<{ free: number }>`SELECT 1 AS free`.execute(db)).rows).toEqual([
          { free: 1 },
        ])
        expect(
          (
            await sql<{
              timeout: string
            }>`SELECT current_setting('statement_timeout') AS timeout`.execute(db)
          ).rows[0].timeout
        ).toBe(prior)
      } finally {
        log.mockRestore()
      }
    }
  )

  it('rolls back only the bounded read inside a caller transaction and restores its prior timeout', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '17s'`.execute(trx)
        await sql`INSERT INTO marker VALUES ('outer write survives')`.execute(trx)
        expect(
          await withPreparedSourceStatementTimeout(
            trx,
            { tenantId, objectRefId: randomUUID(), check: 'source_current' },
            (scoped) => sql`SELECT pg_sleep(10)`.execute(scoped)
          )
        ).toBeNull()
        expect(
          (
            await sql<{
              timeout: string
            }>`SELECT current_setting('statement_timeout') AS timeout`.execute(trx)
          ).rows[0].timeout
        ).toBe('17s')
        expect((await sql<{ value: string }>`SELECT value FROM marker`.execute(trx)).rows).toEqual([
          { value: 'outer write survives' },
        ])
        expect((await sql<{ free: number }>`SELECT 1 AS free`.execute(trx)).rows).toEqual([
          { free: 1 },
        ])
        expect(
          await withPreparedSourceStatementTimeout(
            trx,
            { tenantId, objectRefId: randomUUID(), check: 'native_text' },
            async (scoped) =>
              (await sql<{ answer: number }>`SELECT 42 AS answer`.execute(scoped)).rows[0].answer
          )
        ).toBe(42)
        expect(
          (
            await sql<{
              timeout: string
            }>`SELECT current_setting('statement_timeout') AS timeout`.execute(trx)
          ).rows[0].timeout
        ).toBe('17s')
      })
      expect(log).toHaveBeenCalledOnce()
    } finally {
      log.mockRestore()
    }
  })
})
