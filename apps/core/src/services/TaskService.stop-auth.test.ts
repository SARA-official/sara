import { describe, expect, it } from 'vitest'
import { canActorStopTask } from './TaskService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const CREATOR_ID = '33333333-3333-4333-8333-333333333333'
const ASSIGNEE_ID = '44444444-4444-4444-8444-444444444444'
const MEMBER_ID = '55555555-5555-4555-8555-555555555555'

function canStop(overrides: Partial<Parameters<typeof canActorStopTask>[0]> = {}) {
  return canActorStopTask({
    actorUserId: MEMBER_ID,
    actorTenantId: TENANT_ID,
    taskTenantId: TENANT_ID,
    tenantAdmin: false,
    creatorUserId: CREATOR_ID,
    assigneeUserId: ASSIGNEE_ID,
    ...overrides,
  })
}

describe('task stop authorization', () => {
  it('allows only the creator or assignee for ordinary same-tenant members', () => {
    expect(canStop({ actorUserId: CREATOR_ID })).toBe(true)
    expect(canStop({ actorUserId: ASSIGNEE_ID })).toBe(true)
    expect(canStop()).toBe(false)
    expect(canStop({ actorUserId: null })).toBe(false)
    expect(canStop({ creatorUserId: null, assigneeUserId: null })).toBe(false)
  })

  it('allows a tenant admin in the task tenant, but never across tenants', () => {
    expect(canStop({ tenantAdmin: true })).toBe(true)
    expect(canStop({ tenantAdmin: true, actorTenantId: OTHER_TENANT_ID })).toBe(false)
  })
})
