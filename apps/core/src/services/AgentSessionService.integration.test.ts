import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { agentSessionService } from './AgentSessionService'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

const tenantId = id()
const hatId = id()
const agentId = id()

async function cleanupRuntimeRows(db: Kysely<Database>) {
  await db.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_ask').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_context_block').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task_comment').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task_subtask').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('contact').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('hats')
    .where('tenant_id', '=', tenantId)
    .where('is_system', '=', false)
    .execute()
}

async function getTaskContactColumn(db: Kysely<Database>): Promise<'contact_id' | 'person_id'> {
  const rows = await db
    .selectFrom('information_schema.columns' as any)
    .select(['column_name' as any])
    .where('table_schema' as any, '=', 'public')
    .where('table_name' as any, '=', 'task')
    .where('column_name' as any, 'in', ['contact_id', 'person_id'])
    .execute()

  const columns = new Set(rows.map((row: any) => String(row.column_name)))
  if (columns.has('contact_id')) return 'contact_id'
  if (columns.has('person_id')) return 'person_id'
  throw new Error('Task table has neither contact_id nor person_id')
}

describe('AgentSessionService task snapshots', () => {
  let db: Kysely<Database>

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'wake-cause-agent',
        display_name: 'Wake Cause Agent',
        agent_key: `wake-cause-${agentId.slice(0, 8)}`,
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
  })

  beforeEach(async () => {
    await cleanupRuntimeRows(db)
    await ensureTenant(db, tenantId)
    ;(agentSessionService as any).taskContactColumnCache = undefined
  })

  afterAll(async () => {
    await cleanupRuntimeRows(db)
    await db.deleteFrom('agent').where('id', '=', agentId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('normalizes the available task person/contact column to contact_id', async () => {
    const taskId = id()
    const contactId = id()
    const taskContactColumn = await getTaskContactColumn(db)

    await db
      .insertInto('hats')
      .values({
        id: hatId,
        tenant_id: tenantId,
        name: 'Runtime Snapshot Test',
        description: 'Runtime snapshot test hat',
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
      .insertInto('contact')
      .values({
        id: contactId,
        tenant_id: tenantId,
        first_name: 'Runtime',
        last_name: 'Contact',
        formality: 'unknown',
        preferred_language: 'unknown',
        gender: 'unknown',
        contacts: { email: 'runtime-contact@example.test' },
        tags: {},
        notes: null,
        metadata: {},
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    await db
      .insertInto('task')
      .values({
        id: taskId,
        tenant_id: tenantId,
        title: 'Runtime snapshot task',
        description: 'Task used to verify runtime task snapshot compatibility.',
        status: 'todo',
        priority: 'medium',
        due_date: null,
        [taskContactColumn]: contactId,
        company_id: null,
        project_id: null,
        initiative_id: null,
        hat_id: hatId,
        assignee_user_profile_id: null,
        assigned_agent_id: null,
        created_by_user_profile_id: null,
        created_by_agent_id: null,
        agent_loop_version: 'canonical_agent',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()

    const snapshot = await (agentSessionService as any).loadTaskSnapshot(tenantId, taskId)

    expect(snapshot).toMatchObject({
      id: taskId,
      title: 'Runtime snapshot task',
      contact_id: contactId,
      hat_id: hatId,
    })
  })

  it('persists an exact task wake cause in the same durable inbox row without replacing payload', async () => {
    const taskId = id()
    const payload = { domain_detail: 'keep-me' }

    const firstSessionId = await agentSessionService.ensureTaskSession({
      tenantId,
      taskId,
      agentId,
      reason: 'task.updated',
      payload,
    })
    const earlierRecheck = new Date('2026-01-01T00:00:00.000Z')
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: earlierRecheck })
      .where('id', '=', firstSessionId)
      .execute()
    const secondSessionId = await agentSessionService.ensureTaskSession({
      tenantId,
      taskId,
      agentId,
      reason: 'task.updated',
      payload,
    })

    expect(secondSessionId).toBe(firstSessionId)
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', firstSessionId)
      .execute()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.event_payload).toMatchObject({
      domain_detail: 'keep-me',
      session_wake_cause: {
        schema: 'sara.session-wake-cause.v1',
        cause_id: pending[0]?.id,
        tenant_id: tenantId,
        session_id: firstSessionId,
        source_run_id: null,
        reason: 'task.updated',
      },
    })
    const session = await db
      .selectFrom('agent_session')
      .select('next_recheck_at')
      .where('id', '=', firstSessionId)
      .executeTakeFirstOrThrow()
    expect(session.next_recheck_at).toEqual(earlierRecheck)
  })
})
