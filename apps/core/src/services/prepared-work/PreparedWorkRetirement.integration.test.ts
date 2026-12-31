import { CompiledQuery, type Kysely } from 'kysely'
import { writeFile } from 'node:fs/promises'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { ATTACHMENT_HISTORY_ONLY_CODE, ATTACHMENT_HISTORY_ONLY_MESSAGE, retireObsoleteSourceJobs } from '../../heartbeat/obsoleteSourceJobRetirement'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PREPARATION_LANE_REGISTRY_HASH, PREPARATION_LANE_REGISTRY_VERSION, resolvePreparationLane } from './PreparationLaneRegistry'

vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT = 'demo'; process.env.BUILD_COMMIT = 'a'.repeat(40) })

const now = new Date('2026-10-24T12:00:00Z')
const old = new Date(now.getTime() - 8 * 86_400_000)
describe('prepared-work obsolete metadata retirement', () => {
  let db: Kysely<Database>, tenantId: string, otherTenant: string, ledger: PreparedWorkLedgerService
  beforeEach(async () => { db = createTestDb(); tenantId = id(); otherTenant = id(); await ensureTenant(db, tenantId); await ensureTenant(db, otherTenant); ledger = new PreparedWorkLedgerService(db) })
  afterEach(async () => {
    for (const owner of [tenantId, otherTenant]) {
      await db.deleteFrom('prepared_job').where('tenant_id', '=', owner).execute()
      await db.deleteFrom('prepared_object_requirement').where('tenant_id', '=', owner).execute()
      await db.deleteFrom('object_ref').where('tenant_id', '=', owner).execute()
      await cleanupTenant(db, owner)
    }
    await db.destroy()
  })
  async function generic(patch: Record<string, unknown> = {}) {
    const lane = resolvePreparationLane('prepared.refresh')!
    const row = { id: id(), tenant_id: tenantId, object_ref_id: null, parent_broker_run_id: null,
      source_job_table: null, source_job_id: null, envelope_version: 'prepared-work.v1', lane: lane.id,
      lane_registry_version: PREPARATION_LANE_REGISTRY_VERSION, lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      lane_definition_version: `${lane.id}@${lane.version}`, requirement_id: null, source_hash: 'hash',
      source_version: null, processing_revision: null, admission_policy_revision: null, admission_policy_hash: null,
      job_version: 'unknown.identity.v1', idempotency_key: id(), priority_class: 'p3', status: 'pending', attempt: 0,
      max_attempts: 3, run_after: now, lease_owner: null, lease_until: null, lease_generation: '0',
      trace_id: null, queue_job_id: null, error_json: null, metrics_json: {}, created_at: now, updated_at: now, ...patch }
    await (db as any).insertInto('prepared_job').values(row).execute()
    return row
  }
  async function tracked() {
    const ref = await new PreparedObjectMetadataService(db).registerObjectRef({ tenantId, objectType: 'contact', objectId: id(), sourceKind: 'provider_synced', sourceProvider: 'isolated', sourcePayload: { version: id() } })
    const input = { tenantId, objectRefId: ref.id, lane: 'object.enrich', requirementKey: 'metadata' as const,
      requirementVariant: 'deterministic@1', sourceHash: ref.source_hash, jobVersion: 'deterministic@1', idempotencyKey: id() }
    const job = await ledger.ensure(input)
    await db.updateTable('prepared_job').set({ created_at: now, run_after: now }).where('id', '=', job.id).execute()
    return { ref, job, input }
  }
  const inspect = () => ledger.retireObsolete({ tenantId, maxAgeDays: 7, limit: 100, now, apply: false })

  it('retires all five reasons in bounded idempotent batches without deleting or touching leases/other tenants', async () => {
    const deleted = await tracked(), obsolete = await tracked(), duplicate = await tracked()
    await db.updateTable('object_ref').set({ deleted_at: now }).where('id', '=', deleted.ref.id).execute()
    await db.updateTable('object_ref').set({ source_hash: 'new-generation' }).where('id', '=', obsolete.ref.id).execute()
    await generic({ attempt: 3 })
    await generic({ status: 'retry_scheduled', attempt: 3 })
    await generic({ status: 'completed', created_at: old })
    await generic({ created_at: old })
    const keeper = await db.selectFrom('prepared_job').selectAll().where('id', '=', duplicate.job.id).executeTakeFirstOrThrow()
    await generic({ ...keeper, id: id(), idempotency_key: id(), created_at: new Date(now.getTime() + 1) })
    await db.updateTable('prepared_job').set({ status: 'running', lease_owner: 'healthy', lease_until: new Date(now.getTime() + 60_000) }).where('id', '=', keeper.id).execute()
    const protectedPending = await generic({ created_at: old, lease_until: new Date(now.getTime() + 60_000) })
    const unknownRunning = await generic({ created_at: old, status: 'running', lease_until: null })
    const expired = await generic({ created_at: old, status: 'running', lease_until: new Date(now.getTime() - 1) })
    const foreign = await generic({ tenant_id: otherTenant, created_at: old })
    const before = await db.selectFrom('prepared_job').select('id').where('tenant_id', '=', tenantId).execute()
    const dry = await inspect()
    // EXPLAIN the exact production SELECT, not a second hand-maintained candidate query.
    const recorded = createRecordingKysely(() => [{ candidates: [], counts: {}, diagnostics: {} }])
    await new PreparedWorkLedgerService(recorded.db).retireObsolete({ tenantId, maxAgeDays: 7, limit: 100, now, apply: false })
    const query = recorded.queries[0]!
    const plan = await db.executeQuery(CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, [...query.parameters]))
    if (process.env.SARA_RETIREMENT_EXPLAIN_PATH) await writeFile(process.env.SARA_RETIREMENT_EXPLAIN_PATH,
      JSON.stringify({ sql: query.sql, parameters: query.parameters, plan: plan.rows }, null, 2))
    await recorded.db.destroy()
    expect(dry.counts).toMatchObject({ source_deleted: 1, requirement_obsolete: 1, attempts_exhausted: 2, duplicate_complete_target: 1, max_age_exceeded: 2 })
    expect(await db.selectFrom('prepared_job').select('id').where('tenant_id', '=', tenantId).where('status', '=', 'skipped').execute()).toEqual([])
    let total = 0, more = true, scanCursor: string | undefined
    for (let index = 0; more && index < 20; index++) {
      const batch = await ledger.retireObsolete({ tenantId, maxAgeDays: 7, limit: 2, now, scanCursor, apply: true })
      expect(batch.retired.length).toBeLessThanOrEqual(2); total += batch.retired.length
      more = batch.scanHasMore; scanCursor = batch.nextScanCursor ?? undefined
    }
    expect(more).toBe(false); expect(total).toBe(7)
    const rows = await db.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId).execute()
    expect(rows).toHaveLength(before.length)
    expect((await db.selectFrom('object_ref').select('deleted_at').where('id', '=', deleted.ref.id).executeTakeFirstOrThrow()).deleted_at).toEqual(now)
    expect((await db.selectFrom('object_ref').select('source_hash').where('id', '=', obsolete.ref.id).executeTakeFirstOrThrow()).source_hash).toBe('new-generation')
    for (const jobId of [keeper.id, protectedPending.id, unknownRunning.id]) expect(rows.find(row => row.id === jobId)?.status).not.toBe('skipped')
    expect(rows.find(row => row.id === expired.id)?.status).toBe('skipped')
    expect((await db.selectFrom('prepared_job').select('status').where('id', '=', foreign.id).executeTakeFirstOrThrow()).status).toBe('pending')
    expect((await inspect()).retired).toEqual([])
  })

  it.each([false, true])('preserves satisfied=%s and a healthy same-requirement keeper even when ensure mirrors an exhausted loser', async (satisfied) => {
    const fixture = await tracked()
    const keeper = await db.selectFrom('prepared_job').selectAll().where('id', '=', fixture.job.id).executeTakeFirstOrThrow()
    const loser = await generic({ ...keeper, id: id(), idempotency_key: id(), attempt: 3 })
    if (satisfied) await db.updateTable('prepared_object_requirement').set({ state: 'satisfied', readiness_status: 'ready' }).where('id', '=', fixture.job.requirementId!).execute()
    const previous = await db.selectFrom('prepared_object_requirement').select(['state', 'readiness_status']).where('id', '=', fixture.job.requirementId!).executeTakeFirstOrThrow()
    await ledger.retireObsolete({ tenantId, maxAgeDays: 7, limit: 100, now, apply: true })
    await ledger.ensure({ ...fixture.input, idempotencyKey: loser.idempotency_key })
    const requirement = await db.selectFrom('prepared_object_requirement').select(['state', 'readiness_status']).where('id', '=', fixture.job.requirementId!).executeTakeFirstOrThrow()
    expect(requirement).toEqual(previous)
    expect((await db.selectFrom('prepared_job').select('status').where('id', '=', keeper.id).executeTakeFirstOrThrow()).status).toBe('pending')
  })

  it('does not collapse different operations/models or let an obsolete keeper retire a fresh duplicate', async () => {
    const fixture = await tracked()
    const row = await db.selectFrom('prepared_job').selectAll().where('id', '=', fixture.job.id).executeTakeFirstOrThrow()
    await generic({ ...row, id: id(), idempotency_key: id(), metrics_json: { operation: 'different', model: 'other' } })
    await generic({ object_ref_id: fixture.ref.id, metrics_json: { operation: 'embed', model: 'a', generation: 'one' } })
    await generic({ object_ref_id: fixture.ref.id, metrics_json: { operation: 'embed', model: 'b', generation: 'two' } })
    expect((await inspect()).retired).toEqual([])
    await db.updateTable('prepared_job').set({ created_at: old }).where('id', '=', row.id).execute()
    const dry = await inspect()
    expect(dry.counts).toEqual({ max_age_exceeded: 1 })
    expect(dry.retired[0]?.id).toBe(row.id)
    const requirementBefore = await db.selectFrom('prepared_object_requirement').select('state').where('id', '=', fixture.job.requirementId!).executeTakeFirstOrThrow()
    await ledger.retireObsolete({ tenantId, maxAgeDays: 7, limit: 100, now, apply: true })
    expect(await db.selectFrom('prepared_object_requirement').select('state').where('id', '=', fixture.job.requirementId!).executeTakeFirstOrThrow()).toEqual(requirementBefore)
  })

  it('proves exact contact projection revision duplicates and retains the before-cutoff reason', async () => {
    const projection = id()
    const first = await generic({ id: '11111111-1111-4111-8111-111111111111', job_version: 'contact-overview.v1', source_job_table: 'contact_overview_projection', source_job_id: projection,
      metrics_json: { projection_id: projection, revision: '1' } })
    const duplicate = await generic({ ...first, id: '33333333-3333-4333-8333-333333333333', idempotency_key: id(), created_at: new Date(now.getTime() + 1) })
    await generic({ ...first, id: '22222222-2222-4222-8222-222222222222', idempotency_key: id(), source_hash: 'revision-two', metrics_json: { projection_id: projection, revision: '2' } })
    const beforeCutoff = await generic({ id: '44444444-4444-4444-8444-444444444444', created_at: old })
    const result = await ledger.retireObsolete({ tenantId, maxAgeDays: 365, limit: 100, now,
      sourceCutoffAt: new Date(now.getTime() - 4 * 86_400_000), apply: false })
    expect(result.counts).toEqual({ duplicate_complete_target: 1, before_demo_cutoff: 1 })
    expect(result.retired).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: duplicate.id, reason: 'duplicate_complete_target', keeperId: first.id }),
      expect.objectContaining({ id: beforeCutoff.id, reason: 'before_demo_cutoff' }),
    ]))
    const page1 = await ledger.retireObsolete({ tenantId, maxAgeDays: 365, limit: 1, now, apply: true })
    expect(page1.retired).toEqual([]); expect(page1.scanHasMore).toBe(true)
    const page2 = await ledger.retireObsolete({ tenantId, maxAgeDays: 365, limit: 1, now, apply: true, scanCursor: page1.nextScanCursor! })
    expect(page2.retired).toEqual([]); expect(page2.scanHasMore).toBe(true)
    const page3 = await ledger.retireObsolete({ tenantId, maxAgeDays: 365, limit: 1, now, apply: true, scanCursor: page2.nextScanCursor! })
    expect(page3.retired).toEqual([expect.objectContaining({ id: duplicate.id, reason: 'duplicate_complete_target', keeperId: first.id })])
  })

  it('records attachment history without retiring work or changing current admission', async () => {
    const createdAt = new Date(now.getTime() - 10 * 86_400_000)
    const finishedAt = new Date(now.getTime() - 86_400_000)
    const accounts = new Map<string, { userId: string; accountId: string; messageId: string }>()
    async function fixture(owner = tenantId) {
      let account = accounts.get(owner)
      if (!account) {
        const userId = id(), accountId = id()
        await createIntegrationAccount(db, { tenantId: owner, userId, accountId, provider: 'imap' })
        const messageId = await createEmailMessage(db, { tenantId: owner, userId, accountId })
        account = { userId, accountId, messageId }; accounts.set(owner, account)
      }
      const assetId = id(), versionId = id(), attachmentId = id(), jobId = id()
      await db.insertInto('assets').values({ id: assetId, tenant_id: owner, owner_id: account.userId,
        title: 'TEST attachment history', original_filename: 'fixture.pdf', mime: 'application/pdf',
        size_bytes: 128, read_only: false, no_ai_usage: false, current_version: 1, status: 'ready',
        created_at: createdAt, updated_at: createdAt }).execute()
      await db.insertInto('asset_versions').values({ id: versionId, asset_id: assetId, version_number: 1,
        storage_bucket: 'assets', storage_path: `tests/${versionId}/fixture.pdf`, filename: 'fixture.pdf',
        mime: 'application/pdf', size_bytes: 128, checksum: 'fixture', metadata: {}, status: 'ready',
        created_by: account.userId, created_at: createdAt, updated_at: createdAt }).execute()
      await db.insertInto('email_attachment').values({ id: attachmentId, tenant_id: owner,
        user_id: account.userId, email_message_id: account.messageId, source_provider: 'imap',
        source_account_id: account.accountId, source_object_id: `fixture-${attachmentId}`,
        filename: 'TEST fixture.pdf', mime_type: 'application/pdf', size_bytes: 128,
        asset_id: assetId, asset_version_id: versionId, dam_ingest_status: 'pending', dam_error: null,
        is_inline: false, disposition: 'attachment', created_at: createdAt, updated_at: createdAt,
        ingested_at: createdAt, sync_state: 'active', raw: {} } as any).execute()
      await db.insertInto('asset_processing_jobs').values({ id: jobId, tenant_id: owner,
        asset_id: assetId, asset_version_id: versionId, job_type: 'attachment_ingest', status: 'skipped',
        priority: 60, attempts: 0, max_attempts: 3, not_before: createdAt, locked_at: null, locked_by: null,
        finished_at: finishedAt, last_error: { code: 'OBSOLETE_WORK_RETIRED', reason: 'Altersgrenze' },
        payload: { email_attachment_id: attachmentId }, created_at: createdAt, updated_at: finishedAt } as any).execute()
      return { attachmentId, assetId, versionId, jobId }
    }
    const eligible = await fixture(), active = await fixture(), existingReason = await fixture()
    const admitted = await fixture(), newOccurrence = await fixture(), oldGeneration = await fixture()
    await fixture(otherTenant)
    const activeJob = await db.selectFrom('asset_processing_jobs').selectAll()
      .where('id', '=', active.jobId).executeTakeFirstOrThrow()
    await db.insertInto('asset_processing_jobs').values({ ...activeJob, id: id(), status: 'pending',
      last_error: null, finished_at: null, created_at: now, updated_at: now } as any).execute()
    await db.updateTable('email_attachment').set({ dam_error: { code: 'EXISTING_REASON', message: 'Keep this reason.' } })
      .where('id', '=', existingReason.attachmentId).execute()
    await db.updateTable('email_attachment').set({ updated_at: now }).where('id', '=', admitted.attachmentId).execute()
    await db.updateTable('email_attachment').set({ created_at: now }).where('id', '=', newOccurrence.attachmentId).execute()
    await db.updateTable('asset_processing_jobs').set({ asset_id: eligible.assetId, asset_version_id: eligible.versionId })
      .where('id', '=', oldGeneration.jobId).execute()
    const allAttachments = () => db.selectFrom('email_attachment').selectAll()
      .where('tenant_id', 'in', [tenantId, otherTenant]).orderBy('id').execute()
    const allJobs = () => db.selectFrom('asset_processing_jobs').selectAll()
      .where('tenant_id', 'in', [tenantId, otherTenant]).orderBy('id').execute()
    const before = await allAttachments(), jobsBefore = await allJobs()
    const run = () => runWithDatabaseTenantContext({ tenantId, userId: null,
      tenantRole: 'tenant_worker', isPlatformAdmin: false }, () => ledger.repairMissingSkipReasons({ tenantId, limit: 1 }))
    expect(await run()).toBe(1)
    const after = await allAttachments()
    expect(after).toHaveLength(before.length)
    for (const row of after) {
      if (row.id !== eligible.attachmentId) expect(row).toEqual(before.find(original => original.id === row.id))
      else {
        expect(row.dam_ingest_status).toBe('pending')
        expect(row.dam_error).toMatchObject({ code: ATTACHMENT_HISTORY_ONLY_CODE,
          message: ATTACHMENT_HISTORY_ONLY_MESSAGE, previous_error: {
            source_job_id: eligible.jobId, source_job_type: 'attachment_ingest', source_job_status: 'skipped',
            source_error: { code: 'OBSOLETE_WORK_RETIRED', reason: 'Altersgrenze' },
          } })
      }
    }
    expect(await run()).toBe(0)
    expect(await allAttachments()).toEqual(after)
    expect(await allJobs()).toEqual(jobsBefore)
  })

  it('preserves ten-day-old attachment work and its prepared envelopes until a real source outcome', async () => {
    const tenDaysOld = new Date(now.getTime() - 10 * 86_400_000)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now.getTime())
    async function sourceJob(jobType: string, patch: Record<string, unknown> = {}) {
      const assetId = id(), versionId = id(), ownerId = id(), jobId = id()
      await db.insertInto('assets').values({
        id: assetId, tenant_id: tenantId, owner_id: ownerId, title: 'Attachment age fixture', description: null,
        original_filename: 'fixture.pdf', mime: 'application/pdf', size_bytes: 128,
        read_only: false, no_ai_usage: false, current_version: 1, status: 'ready',
        created_at: tenDaysOld, updated_at: tenDaysOld,
      }).execute()
      await db.insertInto('asset_versions').values({
        id: versionId, asset_id: assetId, version_number: 1, storage_bucket: 'assets',
        storage_path: `tests/${versionId}/fixture.pdf`, filename: 'fixture.pdf',
        mime: 'application/pdf', size_bytes: 128, checksum: 'fixture-checksum',
        metadata: {}, status: 'ready', created_by: ownerId, created_at: tenDaysOld, updated_at: tenDaysOld,
      }).execute()
      await (db as any).insertInto('asset_processing_jobs').values({
        id: jobId, tenant_id: tenantId, asset_id: assetId, asset_version_id: versionId,
        prepared_job_id: null, job_type: jobType, status: 'pending', priority: 60,
        attempts: 0, max_attempts: 3, not_before: tenDaysOld, locked_at: null, locked_by: null,
        started_at: null, finished_at: null, last_error: null, payload: {},
        created_at: tenDaysOld, updated_at: tenDaysOld, ...patch,
      }).execute()
      return { id: jobId, assetId, versionId }
    }
    try {
      const protectedIds: string[] = [], envelopeIds: string[] = []
      for (const type of ['attachment_ingest', 'text_extract', 'ocr']) {
        for (const status of ['pending', 'failed']) {
          const source = await sourceJob(type, { status })
          protectedIds.push(source.id)
          const envelope = await generic({ created_at: tenDaysOld,
            source_job_table: 'asset_processing_jobs', source_job_id: source.id })
          envelopeIds.push(envelope.id)
        }
      }
      const controls = await Promise.all(['image_transform', 'pdf_preview'].map(type => sourceJob(type)))
      const controlEnvelope = await generic({ created_at: tenDaysOld,
        source_job_table: 'asset_processing_jobs', source_job_id: controls[0]!.id })
      const exhausted = await sourceJob('attachment_ingest', { attempts: 3,
        last_error: { code: 'SOURCE_NOT_FOUND', message: 'The provider could not return the file.' } })
      const missingError = await sourceJob('ocr', { attempts: 3 })
      const cancelled = await sourceJob('ocr', { attempts: 3,
        last_error: { code: 'ASSET_JOB_CANCELLED_BY_USER' } })
      const cancelledEnvelope = await generic({ created_at: tenDaysOld,
        source_job_table: 'asset_processing_jobs', source_job_id: cancelled.id })
      async function duplicate(sourceId: string) {
        const original = await db.selectFrom('asset_processing_jobs').selectAll()
          .where('id', '=', sourceId).executeTakeFirstOrThrow()
        const duplicateId = id()
        await (db as any).insertInto('asset_processing_jobs').values({ ...original, id: duplicateId,
          status: 'pending', attempts: 0, finished_at: null, last_error: null,
          created_at: new Date(tenDaysOld.getTime() + 1000) }).execute()
        return duplicateId
      }
      const openDuplicate = await duplicate(protectedIds[0]!)
      const completed = await sourceJob('ocr', { status: 'completed', finished_at: now })
      const completedDuplicate = await duplicate(completed.id)
      const deleted = await sourceJob('text_extract')
      await db.updateTable('assets').set({ deleted_at: now }).where('id', '=', deleted.assetId).execute()

      const dry = await inspect()
      expect(dry.retired.find(row => row.id === controlEnvelope.id)?.reason).toBe('max_age_exceeded')
      for (const envelopeId of envelopeIds) expect(dry.retired.some(row => row.id === envelopeId)).toBe(false)
      const before = await db.selectFrom('asset_processing_jobs').select(['id', 'status', 'last_error'])
        .where('tenant_id', '=', tenantId).execute()
      await runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'tenant_worker',
        isPlatformAdmin: false }, () => retireObsoleteSourceJobs({ db, tenantId, maxAgeDays: 7, limit: 100 }))
      const after = await db.selectFrom('asset_processing_jobs').select(['id', 'status', 'last_error'])
        .where('tenant_id', '=', tenantId).execute()
      expect(after).toHaveLength(before.length)
      for (const sourceId of protectedIds) {
        expect(after.find(row => row.id === sourceId)).toEqual(before.find(row => row.id === sourceId))
      }
      for (const sourceId of [...controls.map(row => row.id), exhausted.id, missingError.id, cancelled.id,
        openDuplicate, completedDuplicate, deleted.id])
        expect(after.find(row => row.id === sourceId)?.status).toBe('skipped')
      for (const control of controls) expect(after.find(row => row.id === control.id)?.last_error)
        .toMatchObject({ code: 'OBSOLETE_WORK_RETIRED', reason: expect.stringContaining('Altersgrenze') })
      expect(after.find(row => row.id === missingError.id)?.last_error).toMatchObject({
        reason: 'Attempts exhausted; no error recorded.', previous_error: null,
      })
      expect(after.find(row => row.id === cancelled.id)?.last_error).toMatchObject({
        code: 'ASSET_JOB_CANCELLED_BY_USER', reason: 'Cancelled by user (ASSET_JOB_CANCELLED_BY_USER).',
        previous_error: { code: 'ASSET_JOB_CANCELLED_BY_USER' },
      })
      expect(after.find(row => row.id === completed.id)?.status).toBe('completed')
      expect(after.find(row => row.id === exhausted.id)?.last_error).toMatchObject({
        previous_error: { code: 'SOURCE_NOT_FOUND' },
      })
      await ledger.retireObsolete({ tenantId, maxAgeDays: 7, limit: 100, now, apply: true })
      const envelopes = await db.selectFrom('prepared_job').select(['id', 'status'])
        .where('tenant_id', '=', tenantId).execute()
      for (const envelopeId of envelopeIds) expect(envelopes.find(row => row.id === envelopeId)?.status).toBe('pending')
      expect(envelopes.find(row => row.id === controlEnvelope.id)?.status).toBe('skipped')
      expect(envelopes.find(row => row.id === cancelledEnvelope.id)?.status).toBe('skipped')
    } finally { clock.mockRestore() }
  })

})
