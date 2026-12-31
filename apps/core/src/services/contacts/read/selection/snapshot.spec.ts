import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { ContactListReadService } from '../list/ContactListReadService'
import { testFastifyRequest } from '../test-helpers'
import { ContactSelectionError, ContactSelectionService } from './snapshot'

const tenant = '00000000-0000-4000-8000-000000000001'
const alice = '00000000-0000-4000-8000-000000000002'
const snapshot = '00000000-0000-4000-8000-000000000301'
const first = '00000000-0000-4000-8000-000000000101'
const second = '00000000-0000-4000-8000-000000000102'

function recordingDatabase(inserted: number) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (text.includes('from "integration_account"')) return { rows: [] }
        if (text.includes('insert into public.contact_selection_snapshot'))
          return {
            rows: [
              {
                id: snapshot,
                request_hash: 'h',
                query_hash: 'q',
                mode: 'entire_query',
                target_count: 0,
                expires_at: new Date('2030-01-01T01:00:00.000Z'),
              },
            ],
          }
        if (text.includes('insert into public.contact_selection_target'))
          return { rows: [], numAffectedRows: BigInt(inserted) }
        if (text.includes('update public.contact_selection_snapshot'))
          return {
            rows: [
              {
                id: snapshot,
                request_hash: 'h',
                query_hash: 'q',
                mode: 'entire_query',
                target_count: inserted,
                expires_at: new Date('2030-01-01T01:00:00.000Z'),
              },
            ],
          }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const targetInsert = (statements: CompiledQuery[]) =>
  statements.find((statement) =>
    statement.sql.includes('insert into public.contact_selection_target')
  )!

beforeAll(() => {
  process.env.CONTACTS_SELECTION_SECRET = 'x'.repeat(40)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('C032 selections for every view', () => {
  it('freezes a whole view from the list reader, not from the unfiltered predicate', async () => {
    const targets = vi
      .spyOn(ContactListReadService.prototype, 'selectionTargets')
      .mockResolvedValue({ ids: [first, second], membershipUnknown: false })
    const { db, statements } = recordingDatabase(2)
    const result = await new ContactSelectionService(db).create(testFastifyRequest(tenant, alice), {
      requestKey: 'favourites-all',
      mode: 'entire_query',
      query: { record_domain: 'active', view: 'favourites' },
    })
    expect(result.target_count).toBe(2)
    expect(targets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ view: 'favourites' })
    )
    const insert = targetInsert(statements)
    expect(insert.sql).toContain('= any(')
    expect(insert.parameters).toContain(`{${first},${second}}`)
  })

  it('refuses a whole view whose membership is unknown instead of freezing part of it', async () => {
    vi.spyOn(ContactListReadService.prototype, 'selectionTargets').mockResolvedValue({
      ids: [],
      membershipUnknown: true,
    })
    const { db, statements } = recordingDatabase(0)
    await expect(
      new ContactSelectionService(db).create(testFastifyRequest(tenant, alice), {
        requestKey: 'frequent-all',
        mode: 'entire_query',
        query: { record_domain: 'active', view: 'frequent' },
      })
    ).rejects.toEqual(new ContactSelectionError('unknown_membership'))
    expect(
      statements.some((statement) => statement.sql.includes('contact_selection_snapshot'))
    ).toBe(false)
  })

  it('selects trashed contacts for a bulk restore from the trash domain only', async () => {
    const { db, statements } = recordingDatabase(2)
    const result = await new ContactSelectionService(db).create(testFastifyRequest(tenant, alice), {
      requestKey: 'trash-page',
      mode: 'current_page',
      query: { record_domain: 'trash' },
      contactIds: [second, first],
    })
    expect(result.target_count).toBe(2)
    const insert = targetInsert(statements)
    expect(insert.sql).toContain('p.deleted_at is not null')
    expect(insert.sql).toContain('contact_merge_redirect')
    expect(insert.sql).not.toContain('p.deleted_at is null')
  })

  it('refuses a filtered trash selection and a trash id that is not in the trash', async () => {
    const { db } = recordingDatabase(1)
    const service = new ContactSelectionService(db)
    await expect(
      service.create(testFastifyRequest(tenant, alice), {
        requestKey: 'trash-search',
        mode: 'entire_query',
        query: { record_domain: 'trash', search: 'ada' },
      })
    ).rejects.toEqual(new ContactSelectionError('invalid_selection'))
    // Two ids asked for, one frozen: the other is not a trashed contact of this tenant.
    await expect(
      service.create(testFastifyRequest(tenant, alice), {
        requestKey: 'trash-mixed',
        mode: 'current_page',
        query: { record_domain: 'trash' },
        contactIds: [first, second],
      })
    ).rejects.toEqual(new ContactSelectionError('invalid_selection'))
  })
})
