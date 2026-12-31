import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../config/database'
import { TaskReadModelService } from './TaskReadModelService'

const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  hat: randomUUID(),
  otherHat: randomUUID(),
  activeBoard: randomUUID(),
  archivedBoard: randomUUID(),
  activeInitiative: randomUUID(),
  archivedInitiative: randomUUID(),
  activeProject: randomUUID(),
  taskCompany: randomUUID(),
  alphaTask: randomUUID(),
  betaTask: randomUUID(),
  deletedTask: randomUUID(),
  otherTenantTask: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
    }),
  }),
})
const service = new TaskReadModelService(db)
const sharedUpdatedAt = new Date('2026-08-01T12:00:00.000Z')

describe('TaskReadModelService integration', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values([
        { id: ids.tenant, name: `task-read-${ids.tenant.slice(0, 8)}` },
        { id: ids.otherTenant, name: `task-read-${ids.otherTenant.slice(0, 8)}` },
      ] as any)
      .execute()

    await db
      .insertInto('hats')
      .values([
        { id: ids.hat, tenant_id: ids.tenant, name: 'Task read model' },
        { id: ids.otherHat, tenant_id: ids.otherTenant, name: 'Other tenant task read model' },
      ] as any)
      .execute()

    await db
      .insertInto('project')
      .values({
        id: ids.activeProject,
        tenant_id: ids.tenant,
        hat_id: ids.hat,
        name: 'Active project',
      } as any)
      .execute()

    await db
      .insertInto('company')
      .values({
        id: ids.taskCompany,
        tenant_id: ids.tenant,
        name: 'Task company',
      } as any)
      .execute()

    await db
      .insertInto('initiative')
      .values([
        {
          id: ids.activeInitiative,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          name: 'Active initiative',
        },
        {
          id: ids.archivedInitiative,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          name: 'Archived initiative',
          archived_at: new Date('2026-07-01T00:00:00.000Z'),
        },
      ] as any)
      .execute()

    await db
      .insertInto('task_board')
      .values([
        {
          id: ids.activeBoard,
          tenant_id: ids.tenant,
          name: 'Active board',
          owner_type: 'none',
        },
        {
          id: ids.archivedBoard,
          tenant_id: ids.tenant,
          name: 'Archived board',
          owner_type: 'none',
          archived_at: new Date('2026-07-01T00:00:00.000Z'),
        },
      ] as any)
      .execute()

    await db
      .insertInto('task')
      .values([
        {
          id: ids.alphaTask,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          title: 'Alpha launch plan',
          description: 'Customer launch preparation',
          status: 'todo',
          priority: 'urgent',
          board_id: ids.activeBoard,
          project_id: ids.activeProject,
          company_id: ids.taskCompany,
          initiative_id: ids.activeInitiative,
          created_at: new Date('2026-08-01T08:00:00.000Z'),
          updated_at: sharedUpdatedAt,
        },
        {
          id: ids.betaTask,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          title: 'Beta follow-up',
          description: 'Internal follow-up',
          status: 'in_progress',
          priority: 'high',
          board_id: ids.archivedBoard,
          project_id: ids.activeProject,
          initiative_id: ids.archivedInitiative,
          created_at: new Date('2026-08-02T08:00:00.000Z'),
          updated_at: sharedUpdatedAt,
        },
        {
          id: ids.deletedTask,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          title: 'Deleted task',
          status: 'todo',
          priority: 'urgent',
          deleted_at: new Date('2026-08-03T08:00:00.000Z'),
        },
        {
          id: ids.otherTenantTask,
          tenant_id: ids.otherTenant,
          hat_id: ids.otherHat,
          title: 'Alpha launch plan from another tenant',
          status: 'todo',
          priority: 'urgent',
        },
      ] as any)
      .execute()

    await db
      .insertInto('task_subtask')
      .values([
        {
          id: randomUUID(),
          task_id: ids.alphaTask,
          tenant_id: ids.tenant,
          title: 'Complete one',
          completed: true,
          status: 'completed',
        },
        {
          id: randomUUID(),
          task_id: ids.alphaTask,
          tenant_id: ids.tenant,
          title: 'Complete two',
          completed: false,
          status: 'completed',
        },
        {
          id: randomUUID(),
          task_id: ids.alphaTask,
          tenant_id: ids.tenant,
          title: 'Pending',
          completed: false,
          status: 'pending',
        },
        {
          id: randomUUID(),
          task_id: ids.alphaTask,
          tenant_id: ids.otherTenant,
          title: 'Cross-tenant row must not count',
          completed: true,
          status: 'completed',
        },
      ] as any)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', 'in', [ids.tenant, ids.otherTenant]).execute()
    await db.destroy()
  })

  it('enforces tenant isolation and returns truthful filtered totals and progress', async () => {
    const page = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 10,
      search: 'launch',
      status: 'todo',
      priority: 'urgent',
      boardId: ids.activeBoard,
      sort: 'title',
      direction: 'asc',
    })

    expect(page.page_info).toEqual({
      page: 1,
      page_size: 10,
      total: 1,
      total_pages: 1,
      has_next_page: false,
      has_previous_page: false,
    })
    expect(page.task_scope).toEqual({
      query_applied: true,
      query_match_count: 1,
      structural_scope_count: 1,
    })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      id: ids.alphaTask,
      project: { id: ids.activeProject, label: 'Active project' },
      company: { id: ids.taskCompany, label: 'Task company' },
      board: { id: ids.activeBoard, label: 'Active board' },
      initiative: { id: ids.activeInitiative, label: 'Active initiative' },
      progress: { completed: 2, total: 3, percent: 67 },
    })
  })

  it('applies inclusive created_at bounds to task rows and every scoped total', async () => {
    const page = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 10,
      createdAtRange: {
        from: new Date('2026-08-01T08:00:00.000Z'),
        to: new Date('2026-08-02T08:00:00.000Z'),
      },
      sort: 'created_at',
      direction: 'asc',
    })

    expect(page.items.map((item) => item.id)).toEqual([ids.alphaTask, ids.betaTask])
    expect(page.page_info.total).toBe(2)
    expect(page.status_totals).toMatchObject({ todo: 1, in_progress: 1 })
    expect(page.task_scope).toEqual({
      query_applied: false,
      query_match_count: 2,
      structural_scope_count: 2,
    })
  })

  it('keeps a zero literal-query match distinct from the nonempty structural task scope', async () => {
    const page = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 100,
      search: 'alle Aufgaben',
      sort: 'created_at',
      direction: 'desc',
    })

    expect(page.items).toEqual([])
    expect(page.page_info.total).toBe(0)
    expect(page.task_scope).toEqual({
      query_applied: true,
      query_match_count: 0,
      structural_scope_count: 2,
    })
  })

  it('paginates the authenticated tenant with a stable tie-break and nulls unavailable relations', async () => {
    const expectedIds = [ids.alphaTask, ids.betaTask].sort()
    const firstPage = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 1,
      sort: 'updated_at',
      direction: 'desc',
    })
    const secondPage = await service.list({
      tenantId: ids.tenant,
      page: 2,
      pageSize: 1,
      sort: 'updated_at',
      direction: 'desc',
    })

    expect(firstPage.page_info).toEqual({
      page: 1,
      page_size: 1,
      total: 2,
      total_pages: 2,
      has_next_page: true,
      has_previous_page: false,
    })
    expect(secondPage.page_info).toMatchObject({
      page: 2,
      total: 2,
      has_next_page: false,
      has_previous_page: true,
    })
    expect([firstPage.items[0].id, secondPage.items[0].id]).toEqual(expectedIds)

    const beta = [firstPage.items[0], secondPage.items[0]].find((item) => item.id === ids.betaTask)
    expect(beta).toMatchObject({
      project: { id: ids.activeProject, label: 'Active project' },
      company: null,
      board: null,
      initiative: null,
    })
  })

  it('counts every status in the same scope as the total, and excludes one server-side', async () => {
    // The tenant holds exactly one todo (alpha) and one in_progress (beta). The soft-deleted row
    // and the other tenant's row must not reach either count.
    const expectedTotals = {
      backlog: 0,
      todo: 1,
      in_progress: 1,
      review: 0,
      done: 0,
      cancelled: 0,
    }

    const unfiltered = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 10,
      sort: 'created_at',
      direction: 'desc',
    })

    expect(unfiltered.status_totals).toEqual(expectedTotals)
    expect(unfiltered.task_scope).toEqual({
      query_applied: false,
      query_match_count: 2,
      structural_scope_count: 2,
    })
    expect(Object.values(unfiltered.status_totals!).reduce((sum, value) => sum + value, 0)).toBe(
      unfiltered.page_info.total
    )

    // A status exclusion narrows the page and the total but leaves the per-status counts intact:
    // a board that hides one column still needs a truthful number for it.
    const excluded = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 10,
      statusNot: 'in_progress',
      sort: 'created_at',
      direction: 'desc',
    })

    expect(excluded.page_info.total).toBe(1)
    expect(excluded.items.map((item) => item.id)).toEqual([ids.alphaTask])
    expect(excluded.status_totals).toEqual(expectedTotals)

    // A non-status filter narrows both, because it belongs to the shared scope.
    const scoped = await service.list({
      tenantId: ids.tenant,
      page: 1,
      pageSize: 10,
      boardId: ids.activeBoard,
      sort: 'created_at',
      direction: 'desc',
    })

    expect(scoped.page_info.total).toBe(1)
    expect(scoped.status_totals).toEqual({ ...expectedTotals, in_progress: 0 })
  })
})
