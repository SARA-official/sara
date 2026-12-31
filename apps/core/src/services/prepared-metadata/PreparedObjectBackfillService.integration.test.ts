import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectBackfillService } from './PreparedObjectBackfillService'

const tenantId = id()
const userId = id()
const hatId = id()
const accountId = id()
const threadId = id()
const taskId = id()
let messageId = ''
let db: Kysely<Database>

async function ensureDeterministicRecipe(db: Kysely<Database>) {
  await db
    .insertInto('object_enrichment_recipe')
    .values({
      recipe_key: 'deterministic.object_ref_v1',
      label: 'Deterministic object reference registration',
      prompt_layer: 'deterministic',
      object_types: ['email_message', 'email_thread'],
      default_enabled: true,
      feature_flag: 'PREPARED_OBJECTS_DETERMINISTIC_ENABLED',
      model_profile_key: null,
      version: 1,
      description: 'Test deterministic recipe',
      config: {},
      is_active: true,
    })
    .onConflict((oc) =>
      oc.column('recipe_key').doUpdateSet({
        is_active: true,
        prompt_layer: 'deterministic',
      })
    )
    .execute()
}

async function createQualifiedEmailFixture() {
  await db
    .insertInto('email_thread')
    .values({
      id: threadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `thread-${threadId}`,
      subject_norm: 'prepared object backfill',
      subject_canonical: 'Prepared object backfill',
      last_message_at: new Date(),
      thread_kind: 'single_message',
      message_count: 1,
      inbound_count: 1,
      outbound_count: 0,
      external_domains: [],
      participant_count: 1,
      thread_confidence: 'provider',
      waiting_on: 'none',
      thread_state: 'active',
      raw: {},
      ai_action_items: [],
    } as any)
    .execute()

  messageId = await createEmailMessage(db, {
    tenantId,
    userId,
    accountId,
    spamState: 'done',
    aiProcessingState: 'pending',
  })

  await db
    .updateTable('email_message')
    .set({
      thread_id: threadId,
      gate_state: 'done',
      has_attachments: false,
    } as any)
    .where('id', '=', messageId)
    .execute()

  await db
    .insertInto('email_qualification')
    .values({
      tenant_id: tenantId,
      email_id: messageId,
      lane_version: 'lane_a.v1',
      config_version: 'test',
      config_hash: 'test',
      source_provider: 'imap',
      source_account_id: accountId,
      extraction_status: 'complete',
      dedup_status: 'unique',
      trust_score: 90,
      trust_status: 'trusted',
      relevance_hint_score: 80,
      gate_decision: 'keep_normal',
      priority_hint: 'normal',
      auth_summary_json: {},
      reason_codes_json: [],
      trust_components_json: {},
      relevance_components_json: {},
      mailbox_context_json: {},
    } as any)
    .execute()
}

async function createTaskFixture() {
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'Prepared Object Backfill',
      description: 'Task backfill test hat',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()

  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: tenantId,
      title: 'Prepared object task backfill',
      description: 'Task fixture for canonical task-table backfill.',
      status: 'todo',
      priority: 'medium',
      due_date: null,
      person_id: null,
      company_id: null,
      project_id: null,
      initiative_id: null,
      hat_id: hatId,
      assignee_user_profile_id: null,
      assigned_agent_id: null,
      created_by_user_profile_id: null,
      created_by_agent_id: null,
      agent_loop_version: 'legacy_A',
      created_at: new Date(),
      updated_at: new Date(),
    } as any)
    .execute()
}

describe('PreparedObjectBackfillService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await createIntegrationAccount(db, {
      tenantId,
      userId,
      accountId,
      provider: 'imap',
    })
    await ensureDeterministicRecipe(db)
    await createQualifiedEmailFixture()
    await createTaskFixture()
  })

  afterAll(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('dry-runs with counts only and writes no refs or jobs', async () => {
    const service = new PreparedObjectBackfillService(db)
    const result = await service.backfill({
      tenantId,
      objectType: 'email_message',
      dryRun: true,
      limit: 10,
      allowAllTenants: false,
    })

    expect(result.dry_run).toBe(true)
    expect(result.scanned).toBe(1)
    expect(result.missing).toBe(1)
    expect(result.created_refs).toBe(0)
    expect(result.created_deterministic_jobs).toBe(0)

    const refs = await db
      .selectFrom('object_ref')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    const jobs = await db
      .selectFrom('object_enrichment_job')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    expect(Number(refs?.count ?? 0)).toBe(0)
    expect(Number(jobs?.count ?? 0)).toBe(0)
  })

  it('creates missing object refs without default enrichment jobs and reruns idempotently', async () => {
    const service = new PreparedObjectBackfillService(db)
    const createResult = await service.backfill({
      tenantId,
      objectType: 'email_message',
      dryRun: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(createResult.created_refs).toBe(1)
    expect(createResult.created_deterministic_jobs).toBe(0)

    const rerun = await service.backfill({
      tenantId,
      objectType: 'email_message',
      dryRun: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(rerun.existing).toBe(1)
    expect(rerun.missing).toBe(0)
    expect(rerun.created_refs).toBe(0)

    const ref = await db
      .selectFrom('object_ref')
      .select(['source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .executeTakeFirstOrThrow()
    const jobs = await db
      .selectFrom('object_enrichment_job')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    expect(ref.source_version).toBe(1)
    expect(Number(jobs?.count ?? 0)).toBe(0)
  })

  it('filters by object type and registers threads only through qualified messages', async () => {
    const service = new PreparedObjectBackfillService(db)
    const result = await service.backfill({
      tenantId,
      objectType: 'email_thread',
      dryRun: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(result.by_object_type).toEqual([
      expect.objectContaining({
        object_type: 'email_thread',
        scanned: 1,
        missing: 1,
        created_refs: 1,
      }),
    ])

    const threadRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_thread')
      .where('object_id', '=', threadId)
      .executeTakeFirst()

    expect(threadRef?.id).toBeTruthy()
  })

  it('creates deterministic jobs only when deterministicOnly is explicit', async () => {
    const service = new PreparedObjectBackfillService(db)
    const result = await service.backfill({
      tenantId,
      objectType: 'email_message',
      dryRun: false,
      deterministicOnly: true,
      limit: 10,
      allowAllTenants: false,
    })

    expect(result.created_deterministic_jobs).toBe(1)

    const jobs = await db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .select(['recipe.recipe_key'])
      .where('job.tenant_id', '=', tenantId)
      .execute()

    expect(jobs.map((job) => job.recipe_key)).toEqual(['deterministic.object_ref_v1'])
  })

  it('uses the canonical task table for task object-ref backfill', async () => {
    const service = new PreparedObjectBackfillService(db)
    const result = await service.backfill({
      tenantId,
      objectType: 'task',
      dryRun: false,
      limit: 10,
      allowAllTenants: false,
    })

    expect(result.by_object_type).toEqual([
      expect.objectContaining({
        object_type: 'task',
        scanned: 1,
        missing: 1,
        created_refs: 1,
      }),
    ])

    const taskRef = await db
      .selectFrom('object_ref')
      .select(['object_type', 'object_id'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', taskId)
      .executeTakeFirst()

    expect(taskRef).toMatchObject({
      object_type: 'task',
      object_id: taskId,
    })
  })
})
