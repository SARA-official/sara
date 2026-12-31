import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import type { Database } from '../../config/database'

const holder = vi.hoisted(() => ({ db: null as Kysely<Database> | null }))
vi.mock('../../config/database', () => ({
  getDatabase: () => new Proxy({}, { get: (_target, key) => {
    if (!holder.db) throw new Error('Isolated test database not initialized')
    const value = (holder.db as any)[key]
    return typeof value === 'function' ? value.bind(holder.db) : value
  } }),
}))
// Schema V1 already contains this month's audit partitions. Their maintenance is independent of
// this proof; the real writer, transactions, activities and revisions below are never mocked.
vi.mock('../../jobs/logMaintenanceJob', () => ({ logMaintenanceJob: { ensureCurrentPartitions: async () => 0 } }))
vi.mock('../KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({ enqueueEntityRefresh: async () => undefined }) }))

import { auditLogService, runWithPrincipalMailAudit, type PrincipalMailAuditProvenance } from './AuditLogService'
import { cleanupPrincipalMailLabels } from '../../scripts/cleanup-principal-mail-labels'

let db: Kysely<Database>
const tenantId = randomUUID()
const otherTenantId = randomUUID()
const agentId = randomUUID()
const principalId = randomUUID()
const runId = randomUUID()
const stepId = randomUUID()
const provenance: PrincipalMailAuditProvenance = {
  kind: 'principal_mail', principal_user_id: principalId, principal_display_name: 'Owner',
  session_id: randomUUID(), run_id: runId, step_id: stepId, tool_name: 'board_create',
  source_mail_refs: [{ kind: 'email', entity_type: 'email_message', entity_id: randomUUID() }],
}
const scoped = <T>(work: () => T) => runWithPrincipalMailAudit({ tenantId, agentId, provenance }, work)

async function board(name: string, tenant = tenantId, description: string | null = null) {
  const id = randomUUID()
  await db.insertInto('task_board').values({ id, tenant_id: tenant, name, description } as any).execute()
  return id
}
async function revisions(id: string) {
  return db.selectFrom('audit_revisions as revision')
    .innerJoin('audit_activity as activity', (join) => join.onRef('activity.id', '=', 'revision.activity_id')
      .onRef('activity.created_at', '=', 'revision.activity_created_at'))
    .select(['revision.before', 'revision.after', 'revision.patch', 'activity.actor_type', 'activity.actor_id', 'activity.source'])
    .where('revision.tenant_id', '=', tenantId).where('revision.record_pk', '=', id).execute()
}

beforeAll(async () => {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') throw new Error('Explicit isolated integration runner required')
  const url = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL ?? '')
  if (url.hostname !== '127.0.0.1' || url.port !== '25432' || !/^\/sara_test_/.test(url.pathname)) throw new Error('Unsafe test database')
  db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url.toString(), max: 4 }) }) })
  holder.db = db
  const identity = await sql<{ identity: string }>`select identity from public.sara_test_server_identity where singleton is true`.execute(db)
  expect(identity.rows[0]?.identity).toBe('sara-local-postgres-test-v1')
  await db.insertInto('tenant').values([{ id: tenantId, name: `Mail audit test ${tenantId}` }, { id: otherTenantId, name: `Foreign scope ${otherTenantId}` }] as any).execute()
})
afterAll(async () => { await db?.destroy() })

describe('transactional principal mail provenance', () => {
  it('stores the exact user text and one idempotent durable SARA provenance entry', async () => {
    const id = randomUUID()
    await scoped(() => db.transaction().execute(async (trx) => {
      await trx.insertInto('task_board').values({ id, tenant_id: tenantId, name: '  Exact owner title  ' } as any).execute()
      await auditLogService.logPrincipalMailProvenance(trx, { tenantId, tableName: 'task_board', recordPk: id })
      await auditLogService.logPrincipalMailProvenance(trx, { tenantId, tableName: 'task_board', recordPk: id })
    }))
    await scoped(() => db.transaction().execute((trx) => auditLogService.logPrincipalMailProvenance(trx, { tenantId, tableName: 'task_board', recordPk: id })))
    expect((await db.selectFrom('task_board').select('name').where('id', '=', id).executeTakeFirstOrThrow()).name).toBe('  Exact owner title  ')
    const audit = await revisions(id)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ actor_type: 'ai_employee', actor_id: agentId, before: {}, after: {}, patch: { principal_mail_provenance: provenance } })
  })

  it('composes the real AssetService folder/link writer without a nested transaction and rolls it back with audit failure', async () => {
    const { AssetService } = await import('../AssetService')
    const assetId = randomUUID()
    const folderId = randomUUID()
    await db.insertInto('assets').values({ id: assetId, tenant_id: tenantId, owner_id: principalId,
      title: 'Exact asset title', original_filename: 'proof.txt', mime: 'text/plain' } as any).execute()
    await db.insertInto('asset_folders').values({ id: folderId, tenant_id: tenantId, name: 'Proof folder', created_by: principalId } as any).execute()
    const input = { tenant_id: tenantId, actor_id: principalId, asset_id: assetId,
      folder_ids: [folderId], entity_links: [{ entity_type: 'task', entity_id: randomUUID() }],
      mailbox_access: { tenantId, mailboxOwnerUserId: principalId, hasActiveMailbox: true } }
    await expect(scoped(() => db.transaction().execute(async (trx) => {
      await new AssetService(trx).updateAsset(input)
      await auditLogService.logMutation(trx, { tenantId, traceId: randomUUID(), actorId: agentId, actorType: 'ai_employee', source: 'asset-audit-fault' }, {
        action: 'update', entityType: 'assets', entityId: assetId, status: 'invalid-status' as any,
        revisions: [{ tableName: 'assets', recordPk: assetId, op: 'U' }],
      })
    }))).rejects.toMatchObject({ code: '23514' })
    expect(await db.selectFrom('asset_folder_map').selectAll().where('asset_id', '=', assetId).execute()).toHaveLength(0)
    expect(await db.selectFrom('asset_entity_links').selectAll().where('asset_id', '=', assetId).execute()).toHaveLength(0)
    expect(await revisions(assetId)).toHaveLength(0)
    await scoped(() => db.transaction().execute(async (trx) => {
      await new AssetService(trx).updateAsset(input)
      await auditLogService.logPrincipalMailProvenance(trx, { tenantId, tableName: 'assets', recordPk: assetId })
    }))
    expect(await db.selectFrom('asset_folder_map').selectAll().where('asset_id', '=', assetId).execute()).toHaveLength(1)
    expect(await db.selectFrom('asset_entity_links').selectAll().where('asset_id', '=', assetId).execute()).toHaveLength(1)
    expect(await revisions(assetId)).toHaveLength(1)
    expect((await db.selectFrom('assets').select('title').where('id', '=', assetId).executeTakeFirstOrThrow()).title).toBe('Exact asset title')
  })

  it('enriches the existing object revision without changing before/after user fields', async () => {
    const id = await board('Before')
    await scoped(() => db.transaction().execute(async (trx) => {
      await trx.updateTable('task_board').set({ name: 'After' }).where('id', '=', id).execute()
      await auditLogService.logMutation(trx, { tenantId, traceId: randomUUID(), actorId: principalId, actorType: 'user', source: 'existing-writer' }, {
        action: 'update', entityType: 'board', entityId: id,
        revisions: [{ tableName: 'task_board', recordPk: id, op: 'U', before: { name: 'Before' }, after: { name: 'After' } }],
      })
    }))
    expect(await revisions(id)).toEqual([expect.objectContaining({ before: { name: 'Before' }, after: { name: 'After' },
      actor_type: 'ai_employee', actor_id: agentId, patch: { name: 'After', principal_mail_provenance: provenance } })])
  })

  it('rolls back the actual output when the audit insert fails and refuses foreign tenant or nontransactional writes', async () => {
    const id = randomUUID()
    await expect(scoped(() => db.transaction().execute(async (trx) => {
      await trx.insertInto('task_board').values({ id, tenant_id: tenantId, name: 'Must roll back' } as any).execute()
      await auditLogService.logMutation(trx, { tenantId, traceId: randomUUID(), actorId: agentId, actorType: 'ai_employee', source: 'fault-proof' }, {
        action: 'update', entityType: 'board', entityId: id, status: 'invalid-status' as any,
        revisions: [{ tableName: 'task_board', recordPk: id, op: 'I', after: { name: 'Must roll back' } }],
      })
    }))).rejects.toMatchObject({ code: '23514' })
    expect(await db.selectFrom('task_board').select('id').where('id', '=', id).executeTakeFirst()).toBeUndefined()
    expect(await revisions(id)).toHaveLength(0)
    await expect(scoped(() => auditLogService.logPrincipalMailProvenance(db, { tenantId, tableName: 'task_board', recordPk: id }))).rejects.toThrow('TRANSACTION_REQUIRED')
    await expect(scoped(() => db.transaction().execute((trx) => auditLogService.logPrincipalMailProvenance(trx, { tenantId: otherTenantId, tableName: 'task_board', recordPk: id })))).rejects.toThrow('TENANT_MISMATCH')
    await expect(scoped(() => auditLogService.logMutation(db, { tenantId, traceId: randomUUID(), actorId: agentId, actorType: 'ai_employee', source: 'invalid-boundary' }, {
      action: 'update', entityType: 'board', entityId: id, revisions: [{ tableName: 'task_board', recordPk: id, op: 'U' }],
    }))).rejects.toThrow('TRANSACTION_REQUIRED')
  })
})

describe('lossless scoped label cleanup', () => {
  it('dry run writes nothing; apply journals originals, preserves other text and tenants, and reruns inertly', async () => {
    const original = "  Set up [Contains content from Owner's mail] ASMÖ  "
    const description = "Contains content from Owner's mail.\n\n  Terms\n\nlast  "
    const id = await board(original, tenantId, description)
    const foreignId = await board(original, otherTenantId, description)
    const options = { tenantIds: [tenantId], objectIds: [id, foreignId], apply: false }
    const dry = await cleanupPrincipalMailLabels(db, options)
    expect(dry.mode).toBe('dry-run')
    expect(dry.counts.find((count) => count.table === 'task_board' && count.column === 'name')).toMatchObject({ would_change_rows: 1, changed_rows: 0, remaining_rows: 1 })
    expect(await revisions(id)).toHaveLength(0)
    expect((await db.selectFrom('task_board').select('name').where('id', '=', id).executeTakeFirstOrThrow()).name).toBe(original)
    const applied = await cleanupPrincipalMailLabels(db, { ...options, apply: true })
    expect(applied.partial).toBe(false)
    const audit = await revisions(id)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ source: 'cleanup-principal-mail-labels', before: { name: original, description }, after: { name: '  Set up ASMÖ  ', description: '  Terms\n\nlast  ' } })
    expect((await db.selectFrom('task_board').select('name').where('id', '=', foreignId).executeTakeFirstOrThrow()).name).toBe(original)
    const again = await cleanupPrincipalMailLabels(db, { ...options, apply: true })
    expect(again.counts.every((count) => count.changed_rows === 0)).toBe(true)
    expect(await revisions(id)).toHaveLength(1)
  })

  it('serializes concurrent cleanup and never overwrites or audits a row twice', async () => {
    const id = await board("[Contains content from Owner's mail] Concurrent")
    const options = { tenantIds: [tenantId], objectIds: [id], apply: true }
    const outcomes = await Promise.allSettled([cleanupPrincipalMailLabels(db, options), cleanupPrincipalMailLabels(db, options)])
    expect(outcomes.some((outcome) => outcome.status === 'fulfilled')).toBe(true)
    for (const outcome of outcomes) if (outcome.status === 'rejected') expect(outcome.reason).toMatchObject({ code: '40001' })
    expect((await db.selectFrom('task_board').select('name').where('id', '=', id).executeTakeFirstOrThrow()).name).toBe('Concurrent')
    expect(await revisions(id)).toHaveLength(1)
  })
})
