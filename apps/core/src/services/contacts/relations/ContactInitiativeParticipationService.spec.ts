import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import type { CoreEngineResult } from '../../../coreengine'
import { ContactInitiativeParticipationService } from './ContactInitiativeParticipationService'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000002'
const contact = '00000000-0000-4000-8000-00000000000a'
const initiative = '00000000-0000-4000-8000-0000000000c1'

type Respond = (query: CompiledQuery) => { rows: unknown[] } | Error
type Handler = [RegExp, Respond]

function fakeDb(handlers: Handler[]) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        for (const [pattern, respond] of handlers) {
          if (!pattern.test(query.sql)) continue
          const result = respond(query)
          if (result instanceof Error) throw result
          return result
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

function request(role = 'user', tenantId: string | null = tenant) {
  return {
    tenantId: tenantId ?? undefined,
    tenantRole: role,
    user: { id: actor, tenant_role: role },
    headers: {},
  } as unknown as FastifyRequest
}

function engineResult(): CoreEngineResult {
  return {
    execution: { status: 'success' },
    errors: [],
    trace_id: 'trace-1',
  } as unknown as CoreEngineResult
}

function contactRow(overrides: Record<string, unknown> = {}): Handler {
  return [
    /from public\.contact p/,
    () => ({ rows: [{ id: contact, deleted_at: null, merged: false, ...overrides }] }),
  ]
}

function initiativeRow(archivedAt: Date | null = null): Handler {
  return [
    /select name, archived_at\s+from public\.initiative/,
    () => ({ rows: [{ name: 'Nordstern', archived_at: archivedAt }] }),
  ]
}

function participationRow(row: Record<string, unknown> | null): Handler {
  return [
    /from public\.initiative_stakeholder s/,
    () => ({ rows: row ? [{ role: null, influence: null, note: null, ...row }] : [] }),
  ]
}

function service(handlers: Handler[], result: CoreEngineResult = engineResult()) {
  const fake = fakeDb(handlers)
  // Rest parameter, so the recorded calls are indexable: the implementation ignores the
  // arguments, but the callee is given several and the assertions read them.
  const execute = vi.fn(async (..._args: unknown[]) => result)
  return {
    ...fake,
    execute,
    service: new ContactInitiativeParticipationService(fake.db, execute as never),
  }
}

describe('C060 initiative participation from the contact page', () => {
  it('writes through the initiative’s own intent, never into the stakeholder table', async () => {
    let stored: Record<string, unknown> | null = null
    const {
      service: participation,
      execute,
      statements,
    } = service([
      contactRow(),
      initiativeRow(),
      [/from public\.initiative_stakeholder s/, () => ({ rows: stored ? [stored] : [] })],
    ])
    // The intent is what stores the row; the second read sees it.
    execute.mockImplementation(async () => {
      stored = { role: 'Sponsorin', influence: 4, note: null }
      return engineResult()
    })
    const saved = await participation.upsert(request(), contact, initiative, {
      role: 'Sponsorin',
      influence: 4,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    const command = execute.mock.calls[0]?.[0] as unknown as { raw_intent: Record<string, unknown> }
    expect(command.raw_intent).toEqual({
      intent: 'initiative.stakeholder.upsert',
      payload: {
        initiative_id: initiative,
        person_id: contact,
        role: 'Sponsorin',
        influence: 4,
        note: null,
      },
    })
    expect(saved).toMatchObject({
      initiative_id: initiative,
      person_id: contact,
      initiative_name: 'Nordstern',
      role: 'Sponsorin',
      influence: 4,
      is_current: true,
    })
    // Nothing in this service inserts, updates or deletes the stakeholder table itself.
    expect(
      statements.filter((query) =>
        /(insert into|update|delete from)[\s\S]*initiative_stakeholder/i.test(query.sql)
      )
    ).toHaveLength(0)
  })

  it('carries the authenticated tenant into the command, never a body value', async () => {
    const { service: participation, execute } = service([
      contactRow(),
      initiativeRow(),
      participationRow({ role: 'Sponsorin' }),
    ])
    await participation.upsert(request(), contact, initiative, { role: 'Sponsorin' })
    const command = execute.mock.calls[0]?.[0] as unknown as Record<string, unknown>
    expect(command.tenant_id).toBe(tenant)
    expect(command.actor).toEqual({ type: 'user', id: actor })
    const context = execute.mock.calls[0]?.[1] as unknown as Record<string, unknown>
    expect(context.authenticatedTenantId).toBe(tenant)
  })

  it('refuses joining an archived initiative but still edits an existing participation in one', async () => {
    const joining = service([contactRow(), initiativeRow(new Date()), participationRow(null)])
    await expect(
      joining.service.upsert(request(), contact, initiative, { role: 'Gast' })
    ).rejects.toMatchObject({ code: 'initiative_archived', status: 409 })
    expect(joining.execute).not.toHaveBeenCalled()

    const editing = service([
      contactRow(),
      initiativeRow(new Date()),
      participationRow({ role: 'Gast' }),
    ])
    const saved = await editing.service.upsert(request(), contact, initiative, { role: 'Gast' })
    expect(editing.execute).toHaveBeenCalledTimes(1)
    expect(saved.is_current).toBe(false)
  })

  it('refuses a trashed contact, a merged contact and an initiative of another tenant', async () => {
    const trashed = service([contactRow({ deleted_at: new Date() }), initiativeRow()])
    await expect(trashed.service.upsert(request(), contact, initiative, {})).rejects.toMatchObject({
      code: 'contact_in_trash',
    })
    const merged = service([contactRow({ merged: true }), initiativeRow()])
    await expect(merged.service.upsert(request(), contact, initiative, {})).rejects.toMatchObject({
      code: 'not_found',
    })
    const foreign = service([
      contactRow(),
      [/select name, archived_at\s+from public\.initiative/, () => ({ rows: [] })],
    ])
    await expect(foreign.service.upsert(request(), contact, initiative, {})).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    })
  })

  it('removes only this contact’s participation, and says so when there is none', async () => {
    const missing = service([contactRow(), initiativeRow(), participationRow(null)])
    await expect(missing.service.remove(request(), contact, initiative)).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(missing.execute).not.toHaveBeenCalled()

    const present = service([contactRow(), initiativeRow(), participationRow({ role: 'Gast' })])
    await present.service.remove(request(), contact, initiative)
    const command = present.execute.mock.calls[0]?.[0] as unknown as {
      raw_intent: Record<string, unknown>
    }
    expect(command.raw_intent).toEqual({
      intent: 'initiative.stakeholder.remove',
      payload: { initiative_id: initiative, person_id: contact },
    })
  })

  it('refuses joining something the contact already takes part in, and still edits it', async () => {
    const joining = service([contactRow(), initiativeRow(), participationRow({ role: 'Gast' })])
    await expect(
      joining.service.upsert(request(), contact, initiative, {}, { refuseExisting: true })
    ).rejects.toMatchObject({ code: 'already_linked', status: 409 })
    expect(joining.execute).not.toHaveBeenCalled()
    const editing = service([contactRow(), initiativeRow(), participationRow({ role: 'Gast' })])
    await expect(
      editing.service.upsert(request(), contact, initiative, { role: 'Sponsorin' })
    ).resolves.toMatchObject({ initiative_id: initiative })
    expect(editing.execute).toHaveBeenCalledTimes(1)
  })

  it('needs a writing role and an authenticated tenant', async () => {
    const viewer = service([contactRow(), initiativeRow()])
    await expect(
      viewer.service.upsert(request('viewer'), contact, initiative, {})
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    const anonymous = service([contactRow(), initiativeRow()])
    await expect(
      anonymous.service.remove(request('admin', null), contact, initiative)
    ).rejects.toMatchObject({ code: 'unauthorized', status: 401 })
  })

  it('translates an engine failure into a named relation error, not a 500', async () => {
    const { service: participation } = service(
      [contactRow(), initiativeRow(), participationRow({ role: 'Gast' })],
      {
        execution: { status: 'error' },
        errors: [{ code: 'NOT_FOUND', message: 'Contact not found' }],
        trace_id: 'trace-2',
      } as unknown as CoreEngineResult
    )
    await expect(participation.upsert(request(), contact, initiative, {})).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    })
  })
})
