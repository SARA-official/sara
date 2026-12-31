import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../../../config/database'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { admin, insert, newApp, newPerson, newTenant, type Person, type Tenant } from '../../../../tests/work/work-fixture'
import { loadTaskHumanAuthors, foreignTaskHumanAuthors } from '../taskHumanAuthors'

let http: Awaited<ReturnType<typeof newApp>>
let workspace: Tenant
let owner: Person

beforeAll(async () => {
  http = await newApp()
  workspace = await newTenant('TEST shared tasks')
  owner = await newPerson(workspace.tenantId, 'TEST task creator', 'user')
})

afterAll(async () => {
  await http?.app.close()
  await closeDatabase()
  await admin.end()
})

it.each(['subtasks', 'results'])('keeps %s editable by both members and attributes the second editor', async kind => {
  const { tenantId, userId } = owner
  const task = await insert('task', { tenant_id: tenantId, hat_id: workspace.hatId,
    title: 'TEST shared', status: 'todo', created_by_user_profile_id: userId })
  const now = new Date()
  const common = { id: randomUUID(), task_id: task.id, tenant_id: tenantId, title: 'TEST first', created_at: now, updated_at: now }
  const item = kind === 'subtasks' ? await insert('task_subtask', common) :
    await insert('task_result', { ...common, result_type: 'text', created_by_user_profile_id: userId })
  const url = `/api/tasks/${task.id}/${kind}/${item.id}`
  const authors = () => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false },
    async () => foreignTaskHumanAuthors(await loadTaskHumanAuthors(getDatabase(), tenantId, task.id), userId))
  expect(await http.call(owner, 'PATCH', url, { title: 'TEST own edit' })).toMatchObject({ title: 'TEST own edit' })
  expect(await authors()).toEqual([])
  expect(await http.call(workspace.member, 'PATCH', url, { title: 'TEST second edit' })).toMatchObject({ title: 'TEST second edit' })
  expect(await authors()).toContainEqual(expect.objectContaining({ userId: workspace.member.userId }))
})
