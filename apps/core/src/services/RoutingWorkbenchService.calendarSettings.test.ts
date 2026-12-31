import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { RoutingWorkbenchService } from './RoutingWorkbenchService'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

function workbench(queryError?: Error) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (queryError) throw queryError
      return { rows: [{ id: 'event-one', title: 'TEST calendar event', status: 'confirmed',
        start_time: new Date('2026-11-10T10:00:00.000Z'), start_date: null,
        updated_at: new Date('2026-11-10T08:00:00.000Z') }] }
    },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const service = Object.assign(Object.create(RoutingWorkbenchService.prototype), { db }) as RoutingWorkbenchService
  return { db, service, queries }
}

function expectOwnerScope(query: CompiledQuery) {
  expect(query.sql).toContain('not exists (select 1 from public.external_container calendar_owner')
  expect(query.sql).toContain('calendar_owner.id="calendar_event"."calendar_container_id"')
  expect(query.sql).toContain('calendar_owner.tenant_id="calendar_event"."tenant_id"')
  expect(query.sql).toContain('calendar_owner.user_id="calendar_event"."user_id"')
  expect(query.sql).toContain('"calendar_owner"."owner_settings"')
  expect(query.sql).toContain('"calendar_event"."tenant_id" = $1')
  expect(query.parameters[0]).toBe('owner-tenant')
}

describe('Routing Workbench calendar owner visibility', () => {
  it('keeps all search OR terms grouped inside the owner and tenant predicates', async () => {
    const { db, service, queries } = workbench()
    try {
      const result = await service.searchRecords({ tenantId: 'owner-tenant', elementType: 'calendar_event', q: 'needle', limit: 10 })
      expect(queries).toHaveLength(1)
      expectOwnerScope(queries[0])
      const statement = queries[0].sql.replace(/\s+/g, ' ')
      expect(statement).toContain('and "calendar_event"."tenant_id" = $1 and (coalesce(title, \'\') ilike $2 or coalesce(description, \'\') ilike $3 or coalesce(location, \'\') ilike $4) order by')
      expect(queries[0].parameters).toEqual(['owner-tenant', '%needle%', '%needle%', '%needle%', 10])
      expect(result).toEqual([expect.objectContaining({ id: 'event-one', element_type: 'calendar_event', label: 'TEST calendar event' })])
    } finally { await db.destroy() }
  })

  it('applies calendar owner and tenant predicates even when no text query is supplied', async () => {
    const { db, service, queries } = workbench()
    try {
      await service.searchRecords({ tenantId: 'owner-tenant', elementType: 'calendar_event', q: '', limit: 10 })
      expect(queries).toHaveLength(1)
      expectOwnerScope(queries[0])
      expect(queries[0].sql).not.toContain('ilike')
      expect(queries[0].parameters).toEqual(['owner-tenant', 10])
    } finally { await db.destroy() }
  })

  it('propagates a failed scoped calendar read without an unscoped retry', async () => {
    const failure = Object.assign(new Error('Calendar query failed'), { code: '42703' })
    const { db, service, queries } = workbench(failure)
    try {
      await expect(service.searchRecords({ tenantId: 'owner-tenant', elementType: 'calendar_event', q: 'needle', limit: 10 })).rejects.toBe(failure)
      expect(queries).toHaveLength(1)
      expectOwnerScope(queries[0])
    } finally { await db.destroy() }
  })
})
