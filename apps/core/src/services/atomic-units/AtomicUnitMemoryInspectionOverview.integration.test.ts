import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  AtomicUnitMemoryInspectionService,
  MEMORY_INSPECTION_OBJECT_TYPES,
  type MemoryInspectionObjectType,
} from './AtomicUnitMemoryInspectionService'

// These tests inject the read port; constructing the production runtime would load
// unrelated renderer/provider dependencies from the borrowed node_modules tree.
vi.mock('./AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => { throw new Error('not used in inspection service tests') },
}))

const databaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const integration = databaseUrl ? describe.sequential : describe.skip
const tenantId = randomUUID()
const otherTenantId = randomUUID()
const userId = randomUUID()
const otherUserId = randomUUID()
const workspace = 'tenant'
const fixtureSchema = `memory_176_${randomUUID().replaceAll('-', '')}`

/**
 * The pre-1.76 relation, copied from 0c1271aa8d. Only the FROM relation is replaced;
 * SELECT, DISTINCT counts, WHERE, every visibility subquery and all bindings come
 * from the actual production statement. The small fixture is deliberately the
 * only place where this quadratic relation is executed.
 */
function oldRelation(statement: string): string {
  const relation = /FROM hu au\s+JOIN subjects subject ON subject\.unit_id = au\.id\s+JOIN public\.object_ref o ON o\.tenant_id = au\.tenant_id AND o\.id = subject\.object_ref_id/u
  if (!relation.test(statement)) return statement
  const actor = /personal_subject\.object_id <> (\$\d+)::uuid/u.exec(statement)?.[1]
  if (!actor) throw new Error('Missing actor binding in inspection statement')
  return statement.replace(relation, `FROM public.atomic_unit au
    JOIN public.atomic_unit_head head
      ON head.tenant_id = au.tenant_id AND head.workspace_key = au.workspace_key
      AND head.current_unit_id = au.id AND head.exposure_state = 'active'
    JOIN public.object_ref o
      ON o.tenant_id = au.tenant_id AND (o.id = au.subject_object_ref_id OR EXISTS (
        SELECT 1 FROM public.atomic_unit_object_link object_link
        WHERE object_link.tenant_id = au.tenant_id AND object_link.workspace_key = au.workspace_key
          AND object_link.unit_id = au.id AND object_link.object_ref_id = o.id
          AND object_link.role IN ('about', 'author')
          AND NOT EXISTS (SELECT 1 FROM public.object_ref personal_subject
            WHERE personal_subject.tenant_id = au.tenant_id AND personal_subject.id = au.subject_object_ref_id
              AND personal_subject.object_type = 'user' AND personal_subject.object_id <> ${actor}::uuid)
      ))`)
}

interface Harness {
  db: Kysely<Database>
  pool: pg.Pool
  statements: string[]
  computations: number
  sleep: boolean
  timeouts: Array<{ statement_timeout: string; lock_timeout: string }>
}

function harness(useOldRelation = false): Harness {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  const state = { pool, statements: [], computations: 0, sleep: false, timeouts: [] } as unknown as Harness
  const adapter = {
    connect: async () => {
      const client = await pool.connect()
      return {
        query: async (statement: string, parameters: unknown[]) => {
          state.statements.push(statement)
          if (statement.includes('SELECT o.object_type,')) {
            state.computations += 1
            if (state.sleep) {
              const settings = await client.query(`SELECT current_setting('statement_timeout') AS statement_timeout,
                current_setting('lock_timeout') AS lock_timeout`)
              state.timeouts.push(settings.rows[0])
              await client.query('SELECT pg_sleep(10)')
            }
          }
          const actual = (useOldRelation ? oldRelation(statement) : statement)
            .replace(/\bpublic\./gu, `"${fixtureSchema}".`)
          return client.query(actual, parameters)
        },
        release: () => client.release(),
      }
    },
    end: () => pool.end(),
  }
  state.db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: adapter as unknown as pg.Pool }) })
  return state
}

function service(db: Kysely<Database>) {
  return new AtomicUnitMemoryInspectionService({
    db,
    contextRead: { execute: async () => ({ context: undefined }) },
  })
}

integration('1.76 memory overview query equality and bounded pool use', () => {
  let admin: pg.Pool
  let current: Harness
  let previous: Harness
  const allowedObjectIds = new Map<MemoryInspectionObjectType, Set<string>>()
  let companyRef: string
  let contactRef: string
  let sequence = 0

  async function execute(statement: string, parameters: unknown[] = []) {
    return admin.query(statement.replace(/\bpublic\./gu, `"${fixtureSchema}".`), parameters)
  }

  async function object(type: string, options: {
    tenant?: string; objectId?: string; noAi?: boolean; scope?: string; deleted?: boolean
  } = {}) {
    const id = randomUUID()
    const objectId = options.objectId ?? randomUUID()
    await execute(`INSERT INTO public.object_ref
      (id, tenant_id, object_id, object_type, no_ai_usage, visibility_scope, deleted_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, options.tenant ?? tenantId, objectId, type,
      options.noAi ?? false, options.scope ?? 'tenant', options.deleted ? new Date() : null])
    return { id, objectId }
  }

  async function unit(subjectRef: string, options: { tenant?: string; state?: string } = {}) {
    const id = randomUUID()
    sequence += 1
    await execute(`INSERT INTO public.atomic_unit
      (id, tenant_id, workspace_key, subject_object_ref_id, observed_at, label_key)
      VALUES ($1,$2,$3,$4,$5,$6)`, [id, options.tenant ?? tenantId, workspace, subjectRef,
      new Date(Date.UTC(2026, 10, 1, 0, sequence)), `fixture.${sequence}`])
    await execute(`INSERT INTO public.atomic_unit_head VALUES ($1,$2,$3,$4)`,
      [options.tenant ?? tenantId, workspace, id, options.state ?? 'active'])
    return id
  }

  async function link(unitId: string, ref: string, role = 'about', linkWorkspace = workspace) {
    await execute(`INSERT INTO public.atomic_unit_object_link VALUES ($1,$2,$3,$4,$5)`,
      [tenantId, linkWorkspace, unitId, ref, role])
  }

  async function contact(eligible: boolean, source?: 'tenant' | 'private' | 'unlinked' | 'no-ai') {
    const ref = await object('contact')
    await execute(`INSERT INTO public.contact VALUES ($1,$2,'Fixture','Contact')`, [ref.objectId, tenantId])
    if (source) {
      const account = randomUUID(), connection = randomUUID(), activation = randomUUID(), record = randomUUID()
      const sourceRef = await object('uconnector_record', { noAi: source === 'no-ai' })
      await execute(`INSERT INTO public.integration_account
        VALUES ($1,$2,$3,'active',NULL,$4,NULL,'legacy.uconnector',NULL)`,
      [account, tenantId, source === 'private' ? otherUserId : null, source === 'private' ? 'user' : 'tenant'])
      await execute(`INSERT INTO public.uconnector_connection VALUES ($1,$2,$3,'connected')`,
        [connection, tenantId, account])
      await execute(`INSERT INTO public.uconnector_resource_activation VALUES ($1,$2,$3,'contacts','active')`,
        [activation, tenantId, connection])
      await execute(`INSERT INTO public.uconnector_record VALUES ($1,$2,$3,$4,'contacts',NULL,$5)`,
        [record, tenantId, connection, activation, sourceRef.id])
      await execute(`INSERT INTO public.contact_source_link VALUES ($1,$2,$3,$4)`,
        [tenantId, ref.objectId, record, source === 'unlinked' ? new Date() : null])
    }
    await unit(ref.id)
    if (eligible) allowedObjectIds.get('contact')!.add(ref.objectId)
    return ref
  }

  async function chat(eligible: boolean, owner: string, visibility: string) {
    const ref = await object('chat_thread')
    await execute(`INSERT INTO public.chat_threads VALUES ($1,$2,$3,$4,'Fixture chat')`,
      [ref.objectId, tenantId, owner, visibility])
    await unit(ref.id)
    if (eligible) allowedObjectIds.get('chat_thread')!.add(ref.objectId)
  }

  async function mail(eligible: boolean, owner: string, status: string, mismatchOwner = false) {
    const ref = await object('email_thread')
    const account = randomUUID()
    await execute(`INSERT INTO public.integration_account VALUES ($1,$2,$3,$4,NULL,'user','mail','mail',NULL)`,
      [account, tenantId, owner, status])
    await execute(`INSERT INTO public.email_thread VALUES ($1,$2,$3,$4,'Fixture mail',NULL)`,
      [ref.objectId, tenantId, mismatchOwner ? otherUserId : owner, account])
    await unit(ref.id)
    if (eligible) allowedObjectIds.get('email_thread')!.add(ref.objectId)
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    await admin.query(`CREATE SCHEMA "${fixtureSchema}"`)
    await execute(`
      CREATE TABLE public.object_ref (id uuid, tenant_id uuid, object_id uuid, object_type text,
        no_ai_usage boolean, visibility_scope text, deleted_at timestamptz);
      CREATE TABLE public.atomic_unit (id uuid, tenant_id uuid, workspace_key text,
        subject_object_ref_id uuid, observed_at timestamptz, label_key text);
      CREATE TABLE public.atomic_unit_head (tenant_id uuid, workspace_key text, current_unit_id uuid, exposure_state text);
      CREATE TABLE public.atomic_unit_derivation_source (tenant_id uuid, workspace_key text, unit_id uuid, source_object_ref_id uuid);
      CREATE TABLE public.atomic_unit_evidence (tenant_id uuid, workspace_key text, unit_id uuid, evidence_object_ref_id uuid);
      CREATE TABLE public.chat_messages (id uuid, thread_id uuid, ai_context_enabled boolean DEFAULT true,
        deleted_at timestamptz);
      CREATE TABLE public.chat_turn (id uuid, tenant_id uuid, thread_id uuid);
      CREATE TABLE public.agent_session_run (id uuid, tenant_id uuid, chat_turn_id uuid);
      CREATE TABLE public.memory_inspection_overview_cache (tenant_id uuid, user_id uuid, object_types jsonb,
        computed_at timestamptz, PRIMARY KEY (tenant_id, user_id));
      CREATE TABLE public.memory_inspection_overview_dirty (tenant_id uuid, user_id uuid);
      CREATE TABLE public.memory_inspection_object_cache (tenant_id uuid, user_id uuid, object_type text, objects jsonb,
        total int, computed_at timestamptz, PRIMARY KEY (tenant_id, user_id, object_type));
      CREATE TABLE public.memory_inspection_object_dirty (tenant_id uuid, user_id uuid, object_type text);
      CREATE TABLE public.atomic_unit_object_link (tenant_id uuid, workspace_key text, unit_id uuid, object_ref_id uuid, role text);
      CREATE TABLE public.contact (id uuid, tenant_id uuid, first_name text, last_name text);
      CREATE TABLE public.company (id uuid, tenant_id uuid, name text);
      CREATE TABLE public.initiative (id uuid, tenant_id uuid, name text);
      CREATE TABLE public.chat_threads (id uuid, tenant_id uuid, owner_user_id uuid, visibility text, title text, updated_at timestamptz DEFAULT clock_timestamp());
      CREATE TABLE public.email_thread (id uuid, tenant_id uuid, user_id uuid, source_account_id uuid,
        subject_norm text, subject_canonical text);
      CREATE TABLE public.integration_account (id uuid, tenant_id uuid, user_id uuid, status text,
        deleted_at timestamptz, scope_type text, provider text, connector_key text, connector_definition_revision_id uuid, capabilities jsonb);
      CREATE TABLE public.tenant_settings (tenant_id uuid, key text, value jsonb);
      CREATE TABLE public.user_profiles (tenant_id uuid, user_id uuid);
      CREATE TABLE public.contact_merge_redirect (tenant_id uuid, source_id uuid, target_id uuid);
      CREATE TABLE public.contact_source_link (tenant_id uuid, person_id uuid, uconnector_record_id uuid, unlinked_at timestamptz);
      CREATE TABLE public.uconnector_connection (id uuid, tenant_id uuid, canonical_account_id uuid, status text);
      CREATE TABLE public.uconnector_resource_activation (id uuid, tenant_id uuid, connection_id uuid, resource_key text, status text);
      CREATE TABLE public.uconnector_record (id uuid, tenant_id uuid, connection_id uuid, activation_id uuid,
        resource_key text, deleted_remote_at timestamptz, object_ref_id uuid);
    `)
    for (const type of MEMORY_INSPECTION_OBJECT_TYPES) allowedObjectIds.set(type, new Set())
    const own = await object('user', { objectId: userId })
    allowedObjectIds.get('user')!.add(userId)
    const ownUnit = await unit(own.id)
    const tenant = await object('tenant', { objectId: tenantId })
    allowedObjectIds.get('tenant')!.add(tenantId)
    await unit(tenant.id)
    for (const type of ['company', 'initiative'] as const) {
      const ref = await object(type)
      allowedObjectIds.get(type)!.add(ref.objectId)
      await execute(`INSERT INTO public.${type} VALUES ($1,$2,'Fixture')`, [ref.objectId, tenantId])
      const unitId = await unit(ref.id)
      if (type === 'company') {
        companyRef = ref.id
        // Duplicate direct+linked and two link roles must still count once.
        await link(unitId, ref.id)
        await link(unitId, ref.id, 'author')
        const second = await object('company', { scope: 'scope' })
        allowedObjectIds.get(type)!.add(second.objectId)
        await execute(`INSERT INTO public.company VALUES ($1,$2,'Linked company')`, [second.objectId, tenantId])
        await link(unitId, second.id)
        await link(ownUnit, ref.id)
      }
    }
    contactRef = (await contact(true)).id
    await contact(true, 'tenant')
    await contact(false, 'private')
    await contact(false, 'unlinked')
    await contact(false, 'no-ai')
    await chat(true, userId, 'private')
    await chat(false, otherUserId, 'private')
    await chat(false, userId, 'tenant')
    await mail(true, userId, 'active')
    await mail(false, userId, 'paused')
    await mail(false, userId, 'active', true)
    const grantOwner = randomUUID()
    await execute(`INSERT INTO public.user_profiles VALUES ($1,$2),($1,$3)`, [tenantId, userId, grantOwner])
    await execute(`INSERT INTO public.tenant_settings VALUES ($1,'mailbox_read_grants',$2::jsonb)`,
      [tenantId, JSON.stringify({ owners: { [grantOwner]: [userId] } })])
    await mail(true, grantOwner, 'active')
    await mail(false, otherUserId, 'active')
    await mail(false, grantOwner, 'paused')
    for (const options of [{ noAi: true }, { deleted: true }, { scope: 'private' }]) {
      await unit((await object('company', options)).id)
    }
    const personal = await object('user', { objectId: otherUserId })
    const personalUnit = await unit(personal.id)
    await link(personalUnit, companyRef)
    await unit((await object('tenant', { objectId: otherTenantId })).id)
    await unit((await object('company', { tenant: otherTenantId })).id, { tenant: otherTenantId })
    await unit(companyRef, { state: 'inactive' })
    await unit(companyRef, { state: 'contested' })
    const parked = await unit((await object('note')).id)
    await link(parked, companyRef)
    await link(parked, contactRef, 'author')
    const wrongRole = await unit((await object('note')).id)
    await link(wrongRole, companyRef, 'evidence')
    await link(wrongRole, companyRef, 'about', 'different-workspace')
    current = harness()
    previous = harness(true)
  })

  afterAll(async () => {
    if (current) await current.db.destroy()
    if (previous) await previous.db.destroy()
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${fixtureSchema}" CASCADE`)
      await admin.end()
    }
  })

  it('matches the old relation for all seven overview rows and both object-list statements', async () => {
    const actual = await service(current.db).overview({ tenantId, userId })
    const old = await service(previous.db).overview({ tenantId, userId })
    expect(actual).toEqual(old)
    expect(actual).toHaveLength(7)
    for (const type of MEMORY_INSPECTION_OBJECT_TYPES) {
      const input = { tenantId, userId, objectType: type, limit: 100, offset: 0 }
      const page = await service(current.db).listObjects(input)
      expect(page).toEqual(await service(previous.db).listObjects(input))
      expect(new Set(page.objects.map(row => row.object_id))).toEqual(allowedObjectIds.get(type))
      expect(page.total).toBe(allowedObjectIds.get(type)!.size)
      expect(actual.find(row => row.object_type === type)?.object_count).toBe(page.total)
      const next = await service(current.db).listObjects({ ...input, limit: 1, offset: 1 })
      expect(next).toEqual(await service(previous.db).listObjects({ ...input, limit: 1, offset: 1 }))
    }
  })

  it('keeps chat-derived metadata private through direct subjects, links, opening, cached pages and revocation', async () => {
    const inspection = service(current.db)
    const page = { tenantId, userId, objectType: 'company' as const, limit: 100, offset: 0 }
    const contactPage = { ...page, objectType: 'contact' as const }
    const company = await object('company')
    const thread = await object('chat_thread', { scope: 'scope' })
    const message = await object('chat_message', { scope: 'scope' })
    await execute(`INSERT INTO public.company VALUES ($1,$2,'Fixture')`, [company.objectId, tenantId])
    await execute(`INSERT INTO public.chat_threads VALUES ($1,$2,$3,'private','Fixture')`, [thread.objectId, tenantId, otherUserId])
    await execute('INSERT INTO public.chat_messages VALUES ($1,$2)', [message.objectId, thread.objectId])
    const baseline = await inspection.overview(page)
    const contactBefore = (await inspection.listObjects(contactPage)).objects.find(row => row.object_ref_id === contactRef)!
    const derived = await unit(company.id)
    const evidenced = await unit(company.id)
    await link(derived, contactRef)
    await link(evidenced, contactRef)
    await execute('INSERT INTO public.atomic_unit_derivation_source VALUES ($1,$2,$3,$4)',
      [tenantId, workspace, derived, message.id])
    await execute('INSERT INTO public.atomic_unit_evidence VALUES ($1,$2,$3,$4)',
      [tenantId, workspace, evidenced, thread.id])
    const count = async (reader: string) => {
      const companyRows = await inspection.listObjects({ ...page, userId: reader })
      const contactRows = await inspection.listObjects({ ...contactPage, userId: reader })
      return [companyRows.objects.find(row => row.object_ref_id === company.id)?.unit_count ?? 0,
        contactRows.objects.find(row => row.object_ref_id === contactRef)!.unit_count - contactBefore.unit_count]
    }
    expect(await count(otherUserId)).toEqual([2, 2])
    expect(await count(userId)).toEqual([0, 0])
    expect(await inspection.overview(page)).toEqual(baseline)
    await execute("UPDATE public.chat_threads SET visibility='tenant' WHERE id=$1", [thread.objectId])
    expect(await count(userId)).toEqual([2, 2])
    const refresh = inspection as unknown as {
      runOverview: (input: typeof page, persist: boolean) => Promise<unknown>
      runObjects: (input: typeof page) => Promise<unknown>
    }
    await refresh.runOverview(page, true)
    await refresh.runObjects(page)
    const saved = await inspection.cachedObjects(page)
    expect(saved.objects.find(row => row.object_ref_id === company.id)?.unit_count).toBe(2)
    expect(JSON.stringify(saved)).not.toContain('_chat_threads')
    expect(JSON.stringify(saved)).not.toContain('_chat_refs')
    const overview = await inspection.cachedOverview(page)
    expect(overview.stale).toBe(false)
    expect(JSON.stringify(overview)).not.toContain('_chat_threads')
    expect(JSON.stringify(overview)).not.toContain('_chat_refs')
    await execute("UPDATE public.chat_threads SET visibility='private' WHERE id=$1", [thread.objectId])
    const reader = service(current.db)
    // Keep the stale read observable without racing a background replacement of the saved data.
    Object.assign(reader, { runObjects: async () => [], runOverview: async () => [] })
    for (const legacy of [false, true]) {
      if (legacy) {
        await execute("UPDATE public.memory_inspection_object_cache SET objects = objects #- '{0,_chat_threads}' #- '{0,_chat_refs}'")
        await execute("UPDATE public.memory_inspection_overview_cache SET object_types = object_types #- '{0,_chat_threads}' #- '{0,_chat_refs}'")
      }
      expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, objects: [], stale: true, computed_at: null })
      const stale = await reader.cachedOverview(page)
      expect(stale.stale).toBe(true)
      expect(stale.object_types.every(row => row.unit_count === 0)).toBe(true)
    }
    expect(await count(userId)).toEqual([0, 0])
    expect(await inspection.overview(page)).toEqual(baseline)
  })

  it('refreshes an empty cache on opening and removes hidden and deleted chat sources immediately', async () => {
    const inspection = service(current.db)
    const page = { tenantId: otherTenantId, userId, objectType: 'initiative' as const, limit: 10, offset: 0 }
    const target = await object('initiative', { tenant: otherTenantId })
    const thread = await object('chat_thread', { tenant: otherTenantId, scope: 'scope' })
    const message = await object('chat_message', { tenant: otherTenantId, scope: 'scope' })
    await execute(`INSERT INTO public.initiative VALUES ($1,$2,'Fixture')`, [target.objectId, otherTenantId])
    await execute(`INSERT INTO public.chat_threads VALUES ($1,$2,$3,'private','Fixture')`,
      [thread.objectId, otherTenantId, otherUserId])
    await execute('INSERT INTO public.chat_messages VALUES ($1,$2)', [message.objectId, thread.objectId])
    const derived = await unit(target.id, { tenant: otherTenantId })
    await execute('INSERT INTO public.atomic_unit_derivation_source VALUES ($1,$2,$3,$4)',
      [otherTenantId, workspace, derived, message.id])
    const refresh = inspection as unknown as { runObjects: (input: typeof page) => Promise<unknown> }
    const reader = service(current.db)
    const reload = vi.fn(async () => [])
    Object.assign(reader, { runObjects: reload })
    await refresh.runObjects(page)
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: false })
    expect(reload).not.toHaveBeenCalled()
    await execute("UPDATE public.chat_threads SET visibility='tenant', updated_at=clock_timestamp() WHERE id=$1", [thread.objectId])
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: true })
    expect(reload).toHaveBeenCalledOnce()
    await refresh.runObjects(page)
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 1, stale: false })
    const refs = await execute(`SELECT objects->0->'_chat_refs' AS refs FROM public.memory_inspection_object_cache
      WHERE tenant_id=$1 AND user_id=$2 AND object_type='initiative'`, [otherTenantId, userId])
    expect(refs.rows[0].refs).toEqual([message.id])
    await execute('UPDATE public.chat_messages SET ai_context_enabled=false WHERE id=$1', [message.objectId])
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: true })
    expect((await inspection.listObjects(page)).total).toBe(0)
    await execute('UPDATE public.chat_messages SET ai_context_enabled=true, deleted_at=now() WHERE id=$1', [message.objectId])
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: true })
    expect((await inspection.listObjects(page)).total).toBe(0)
    await execute('UPDATE public.chat_messages SET deleted_at=NULL WHERE id=$1', [message.objectId])
    await execute('UPDATE public.object_ref SET no_ai_usage=true WHERE id=$1', [message.id])
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: true })
    expect((await inspection.listObjects(page)).total).toBe(0)
    await execute('UPDATE public.object_ref SET no_ai_usage=false, deleted_at=now() WHERE id=$1', [message.id])
    expect(await reader.cachedObjects(page)).toMatchObject({ total: 0, stale: true })
    expect((await inspection.listObjects(page)).total).toBe(0)
  })

  it('does not start another computation while another database session owns the tenant/user advisory lock', async () => {
    const observer = await admin.connect()
    const key = `${tenantId}:${userId}`
    const before = current.computations
    try {
      await observer.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key])
      await expect(service(current.db).overview({ tenantId, userId }))
        .rejects.toThrow('Memory overview recomputation already running')
      expect(current.computations).toBe(before)
      // The failed contender must not unlock the other session's lock.
      expect((await current.pool.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [key]))
        .rows[0].acquired).toBe(false)
    } finally {
      await observer.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
      observer.release()
    }
  })

  it.each([1, 2, 3])('cancels a slow computation at five seconds and releases its pool slot and advisory lock (%i)', async () => {
    current.sleep = true
    const before = current.computations
    const started = performance.now()
    // Separate service instances exercise the process-wide tenant/user single-flight.
    const results = await Promise.allSettled(Array.from({ length: 20 }, () =>
      service(current.db).overview({ tenantId, userId })))
    const elapsed = performance.now() - started
    expect(results.every(result => result.status === 'rejected'
      && (result.reason as { code?: string }).code === '57014')).toBe(true)
    expect(current.computations - before).toBe(1)
    expect(elapsed).toBeGreaterThanOrEqual(4_900)
    expect(elapsed).toBeLessThan(8_000)
    expect(current.timeouts.at(-1)).toEqual({ statement_timeout: '5s', lock_timeout: '1s' })
    current.sleep = false
    const connection = await current.pool.connect()
    try {
      expect((await connection.query('SELECT 1 AS free')).rows).toEqual([{ free: 1 }])
      expect((await connection.query(`SELECT current_setting('statement_timeout') AS value`)).rows[0].value).toBe('0')
    } finally { connection.release() }
    const observer = await admin.connect()
    const key = `${tenantId}:${userId}`
    try {
      expect((await observer.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [key]))
        .rows[0].acquired).toBe(true)
      await observer.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
    } finally { observer.release() }
    expect(await service(current.db).overview({ tenantId, userId })).toHaveLength(7)
  })
})
