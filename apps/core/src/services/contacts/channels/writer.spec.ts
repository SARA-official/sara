import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Transaction,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { OperationError } from '../../../utils/errors'
import { emailFingerprints } from '../lifecycle/service'

const state = vi.hoisted(() => ({ db: null as unknown }))
const audit = vi.hoisted(() => ({ logMutation: vi.fn() }))
const registration = vi.hoisted(() => ({ registerContactById: vi.fn() }))

vi.mock('../../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/database')>()),
  getDatabase: () => state.db,
}))
vi.mock('../../logging/AuditLogService', () => ({ auditLogService: audit }))
vi.mock('../../prepared-metadata/PreparedObjectRegistrationService', () => ({
  preparedObjectRegistrationService: registration,
}))

import { ChannelWriteError, composeAddress, contactChannelWriter } from './writer'
import { resetChannelUndoSchemaCache } from './undo-schema'

const tenant = '00000000-0000-4000-8000-000000000001'
const principal = '00000000-0000-4000-8000-000000000002'
const contact = '00000000-0000-4000-8000-000000000003'
const other = '00000000-0000-4000-8000-000000000004'
const pointA = '00000000-0000-4000-8000-00000000b001'
const pointB = '00000000-0000-4000-8000-00000000b002'
const linkA = '00000000-0000-4000-8000-00000000a001'
const linkB = '00000000-0000-4000-8000-00000000a002'
const addressA = '00000000-0000-4000-8000-00000000c001'
const addressB = '00000000-0000-4000-8000-00000000c002'
const from = new Date('2026-09-01T09:00:00.000Z')
const endedAt = new Date('2026-09-19T10:00:00.000Z')

const ctx = {
  tenantId: tenant,
  principalId: principal,
  actor: { traceId: 'trace-1', actorType: 'user' as const, actorId: principal, source: 'api' },
}

interface LinkRow {
  id: string
  point_id: string
  type: 'email' | 'phone' | 'url'
  value_raw: string
  value_norm: string
  label: string | null
  is_primary: boolean
  verified: boolean | null
  ambiguous: boolean
  valid_from: Date
  valid_to: Date | null
}

function link(over: Partial<LinkRow> = {}): LinkRow {
  return {
    id: linkA,
    point_id: pointA,
    type: 'email',
    value_raw: 'ada@example.test',
    value_norm: 'ada@example.test',
    label: null,
    is_primary: true,
    verified: null,
    ambiguous: false,
    valid_from: from,
    valid_to: null,
    ...over,
  }
}

function addressRow(over: Record<string, unknown> = {}) {
  return {
    id: addressA,
    value_raw: 'Baker Street 1\n1010 Vienna',
    line_1: 'Baker Street 1',
    line_2: null,
    locality: 'Vienna',
    region: null,
    postal_code: '1010',
    country_code: null,
    label: 'Home',
    is_primary: true,
    valid_from: from,
    valid_to: null,
    ...over,
  }
}

interface Scenario {
  person?: Record<string, unknown> | null
  links?: LinkRow[][]
  addresses?: Record<string, unknown>[][]
  suppression?: Record<string, unknown>[]
  undoReady?: boolean
  evidence?: { total: number; foreign: number }
  shared?: boolean
  insertedLink?: Record<string, unknown>
  insertedAddress?: Record<string, unknown>
  deletedLink?: Record<string, unknown>[]
  recordVersion?: number
}

let statements: CompiledQuery[] = []
let transactionEvents: string[] = []

function scenario(input: Scenario = {}) {
  const links = [...(input.links ?? [[]])]
  const addresses = [...(input.addresses ?? [[]])]
  const next = <T>(queue: T[][]): T[] => (queue.length > 1 ? queue.shift()! : (queue[0] ?? []))
  const person =
    input.person === undefined
      ? {
          id: contact,
          tenant_id: tenant,
          record_version: 7,
          contacts: { email: 'ada@example.test', role: 'Researcher' },
          metadata: {},
          deleted_at: null,
          merged_into: null,
        }
      : input.person
  const respond = (query: CompiledQuery): unknown[] => {
    const text = query.sql
    if (text.includes('FOR UPDATE OF p')) return person ? [person] : []
    if (text.includes('FOR UPDATE OF l')) return next(links)
    if (text.includes('FROM public.contact_postal_address') && text.includes('FOR UPDATE'))
      return next(addresses)
    if (text.includes('contact_lifecycle_suppression')) return input.suppression ?? []
    if (text.includes('has_table_privilege')) return [{ ready: input.undoReady ?? false }]
    if (text.includes('AS total')) return [input.evidence ?? { total: 0, foreign: 0 }]
    if (text.includes('AS shared')) return [{ shared: input.shared ?? false }]
    if (text.includes('SELECT id FROM public.contact_point')) return [{ id: pointB }]
    // The insert answers with what it was given, as the database does.
    if (text.includes('RETURNING id, contact_point_id AS point_id')) {
      const values = query.parameters
      return [
        {
          id: linkB,
          point_id: values[2],
          type: values[3],
          value_raw: values[4],
          label: values[5],
          is_primary: values[6],
          verified: values[7],
          ambiguous: values[8],
          valid_from: endedAt,
          valid_to: null,
        },
      ]
    }
    if (text.includes('SELECT id FROM public.contact_channel_link')) return [{ id: linkA }]
    if (text.includes('SET valid_to = GREATEST')) return [{ valid_to: endedAt }]
    if (text.includes('INSERT INTO public.contact_postal_address')) {
      const values = query.parameters
      return [
        input.insertedAddress ?? {
          id: addressB,
          value_raw: values[2],
          line_1: values[3],
          line_2: values[4],
          locality: values[5],
          region: values[6],
          postal_code: values[7],
          country_code: values[8],
          label: values[9],
          is_primary: values[10],
          valid_from: endedAt,
          valid_to: null,
        },
      ]
    }
    if (text.includes('UPDATE public.contact SET'))
      return [{ record_version: input.recordVersion ?? 8 }]
    if (text.includes('DELETE FROM public.contact_field_observation'))
      return [{ id: '00000000-0000-4000-8000-00000000e001', field_path: `channels.${linkA}` }]
    if (text.includes('DELETE FROM public.contact_channel_link'))
      return input.deletedLink ?? [{ id: linkA }]
    if (text.includes('DELETE FROM public.contact_postal_address'))
      return input.deletedLink ?? [{ id: addressA }]
    return []
  }
  const driver = new DummyDriver()
  driver.beginTransaction = async () => { transactionEvents.push('begin') }
  driver.commitTransaction = async () => { transactionEvents.push('commit') }
  driver.rollbackTransaction = async () => { transactionEvents.push('rollback') }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        return { rows: respond(query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  state.db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

const written = (fragment: string) => statements.filter((query) => query.sql.includes(fragment))
/** The contact record the write left behind (the JSON the person update carries). */
function recordWritten() {
  const update = written('UPDATE public.contact SET')[0]
  expect(update).toBeDefined()
  const json = update!.parameters.find(
    (value) => typeof value === 'string' && value.startsWith('{')
  )
  return json ? (JSON.parse(String(json)) as Record<string, unknown>) : null
}
function failure(promise: Promise<unknown>) {
  return promise.then(
    () => {
      throw new Error('expected the write to be refused')
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(ChannelWriteError)
      return error as ChannelWriteError
    }
  )
}

beforeEach(() => {
  statements = []
  transactionEvents = []
  audit.logMutation.mockReset()
  registration.registerContactById.mockReset().mockResolvedValue(undefined)
  resetChannelUndoSchemaCache()
})

describe('W02-A1 one channel writer: adding', () => {
  it.each([
    ['email', 'emails', 'ada@example.test', 'work@example.test', 'new@example.test'],
    ['phone', 'phones', '+43123456', '+43123457', '+43123458'],
  ] as const)('adds a secondary %s without changing the primary or existing secondary', async (type, list, primary, secondary, added) => {
    const secondaryEntry = { value: secondary, label: 'Work', custom: 'preserved' }
    scenario({
      person: { id: contact, tenant_id: tenant, record_version: 7,
        contacts: { [type]: primary, [list]: [secondaryEntry], role: 'Researcher' },
        metadata: {}, deleted_at: null, merged_into: null },
      links: [[
        link({ type, value_raw: primary, value_norm: primary }),
        link({ id: other, point_id: pointB, type, value_raw: secondary,
          value_norm: secondary, is_primary: false, label: 'Work' }),
      ]],
    })
    const result = await contactChannelWriter.addChannel(ctx, contact, {
      type, value_raw: added, label: 'Additional', primary: false, expected_version: 7,
    })
    expect(result).toMatchObject({ state: 'added', record_version: 8 })
    expect(recordWritten()).toEqual({ [type]: primary,
      [list]: [secondaryEntry, { value: added, label: 'Additional' }], role: 'Researcher' })
    expect(written('SET label =')).toHaveLength(0)
    expect(written('SET valid_to')).toHaveLength(0)
    expect(written('INSERT INTO public.contact_channel_link')[0]!.parameters[6]).toBe(false)
    expect(transactionEvents).toEqual(['begin', 'commit'])
    expect(audit.logMutation).toHaveBeenCalledTimes(1)
  })

  it('refuses a contact outside the tenant before changing its channels', async () => {
    scenario({ person: null })
    const error = await failure(contactChannelWriter.addChannel(ctx, other, {
      type: 'email', value_raw: 'new@example.test', primary: false, expected_version: 7,
    }))
    expect(error.code).toBe('not_found')
    const lock = written('FOR UPDATE OF p')[0]!
    expect(lock.parameters).toContain(tenant)
    expect(lock.parameters).toContain(other)
    expect(written('INSERT INTO')).toHaveLength(0)
    expect(transactionEvents).toEqual(['begin', 'rollback'])
    expect(audit.logMutation).not.toHaveBeenCalled()
  })

  it('honors an explicit secondary addition when no primary exists', async () => {
    scenario({ person: { id: contact, tenant_id: tenant, record_version: 7,
      contacts: {}, metadata: {}, deleted_at: null, merged_into: null } })
    await contactChannelWriter.addChannel(ctx, contact, {
      type: 'email', value_raw: 'additional@example.test', primary: false, expected_version: 7,
    })
    expect(written('INSERT INTO public.contact_channel_link')[0]!.parameters[6]).toBe(false)
    expect(recordWritten()).toEqual({
      emails: [{ value: 'additional@example.test', label: null }],
    })
  })

  it('adds a second address, keeps the primary, writes the record through and records the act', async () => {
    scenario({ links: [[link()]] })
    const result = await contactChannelWriter.addChannel(ctx, contact, {
      type: 'email',
      value_raw: ' New@Example.test ',
      label: ' Private ',
      expected_version: 7,
    })
    expect(result).toEqual({
      contact_id: contact,
      record_version: 8,
      id: linkB,
      state: 'added',
    })
    const insert = written('INSERT INTO public.contact_channel_link')[0]!
    expect(insert.parameters).toContain('New@Example.test')
    expect(insert.parameters).toContain('Private')
    expect(insert.parameters).toContain(false)
    const record = recordWritten()!
    expect(record.email).toBe('ada@example.test')
    expect(record.emails).toEqual([{ value: 'New@Example.test', label: 'Private' }])
    expect(record.role).toBe('Researcher')
    const observation = written('INSERT INTO public.contact_field_observation')[0]!
    expect(observation.parameters).toContain(`channels.${linkB}`)
    expect(observation.parameters).toContain('manual')
    expect(observation.parameters).toContain(`user:${principal}`)
    expect(observation.parameters).toContain('8')
    expect(audit.logMutation).toHaveBeenCalledTimes(1)
    expect(registration.registerContactById).toHaveBeenCalledWith(tenant, contact)
  })

  it('makes the first value of a type the primary, and a new primary demotes the old one', async () => {
    scenario({
      person: {
        id: contact,
        tenant_id: tenant,
        record_version: 7,
        contacts: {},
        metadata: {},
        deleted_at: null,
        merged_into: null,
      },
    })
    await contactChannelWriter.addChannel(ctx, contact, {
      type: 'email',
      value_raw: 'new@example.test',
      expected_version: 7,
    })
    expect(written('INSERT INTO public.contact_channel_link')[0]!.parameters).toContain(true)
    expect(recordWritten()!.email).toBe('new@example.test')

    statements = []
    scenario({ links: [[link()]] })
    await contactChannelWriter.addChannel(ctx, contact, {
      type: 'email',
      value_raw: 'new@example.test',
      primary: true,
      expected_version: 7,
    })
    expect(written('SET is_primary').length + written('SET label =').length).toBeGreaterThan(0)
    const record = recordWritten()!
    expect(record.email).toBe('new@example.test')
    expect(record.emails).toEqual([{ value: 'ada@example.test', label: null }])
  })

  it('refuses a value the contact already has, naming the channel it is', async () => {
    scenario({ links: [[link()]] })
    const error = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'ADA@example.test',
        expected_version: 7,
      })
    )
    expect(error.code).toBe('already_linked')
    expect(error.extra.channel_id).toBe(linkA)
    expect(written('UPDATE public.contact SET')).toHaveLength(0)
  })

  it('refuses an invalid address, an unsupported link and an empty value', async () => {
    scenario()
    for (const [type, value] of [
      ['email', 'not-an-address'],
      ['url', 'javascript:alert(1)'],
      ['phone', '   '],
    ] as const) {
      const error = await failure(
        contactChannelWriter.addChannel(ctx, contact, {
          type,
          value_raw: value,
          expected_version: 7,
        })
      )
      expect(error.code).toBe('invalid_value')
      expect(error.status).toBe(400)
    }
  })
})

describe('W02-A1 one channel writer: the lifecycle answers', () => {
  it('answers the trashed contact, the merged contact and a changed record', async () => {
    scenario({
      person: {
        id: contact,
        tenant_id: tenant,
        record_version: 7,
        contacts: {},
        metadata: {},
        deleted_at: new Date(),
        merged_into: null,
      },
    })
    const trashed = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 7,
      })
    )
    expect(trashed.code).toBe('CONTACT_IN_TRASH')
    expect(trashed.extra.contact_id).toBe(contact)

    scenario({
      person: {
        id: contact,
        tenant_id: tenant,
        record_version: 7,
        contacts: {},
        metadata: {},
        deleted_at: null,
        merged_into: other,
      },
    })
    const merged = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 7,
      })
    )
    expect(merged.code).toBe('contact_merged')
    expect(merged.status).toBe(409)

    scenario()
    const stale = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 6,
      })
    )
    expect(stale.code).toBe('stale')

    scenario({ person: null })
    const missing = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 7,
      })
    )
    expect(missing.code).toBe('not_found')
  })

  it('answers the lifecycle code for an address of a deleted contact, and takes the confirmation', async () => {
    const suppressed = (over: Record<string, unknown>) => [
      {
        email_fingerprint: emailFingerprints(tenant, { email: 'new@example.test' })[0],
        contact_id: other,
        person_exists: true,
        deleted_at: new Date(),
        purge_at: new Date(Date.now() + 3_600_000),
        ...over,
      },
    ]
    scenario({ suppression: suppressed({}) })
    const trashed = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 7,
      })
    )
    expect(trashed.code).toBe('CONTACT_IN_TRASH')
    expect(trashed.extra.contact_id).toBe(other)
    expect(trashed.message).toContain('restore that contact')

    scenario({
      suppression: suppressed({ person_exists: false, deleted_at: null, purge_at: null }),
    })
    const purged = await failure(
      contactChannelWriter.addChannel(ctx, contact, {
        type: 'email',
        value_raw: 'new@example.test',
        expected_version: 7,
      })
    )
    expect(purged.code).toBe('ADDRESS_SUPPRESSED')
    expect(purged.extra.contact_id).toBeUndefined()

    scenario({
      suppression: suppressed({ person_exists: false, deleted_at: null, purge_at: null }),
    })
    const confirmed = await contactChannelWriter.addChannel(ctx, contact, {
      type: 'email',
      value_raw: 'new@example.test',
      confirm_deleted_address: true,
      expected_version: 7,
    })
    expect(confirmed.state).toBe('added')
  })
})

describe('W02-A1 one channel writer: changing, ending and undoing', () => {
  it('changes the label and the verification and leaves the value alone', async () => {
    scenario({ links: [[link({ label: 'Work' })]] })
    const result = await contactChannelWriter.updateChannel(ctx, contact, linkA, {
      label: 'Private',
      verified: true,
      expected_version: 7,
    })
    expect(result.state).toBe('updated')
    const update = written('SET label =')[0]!
    expect(update.parameters).toContain('Private')
    expect(update.parameters).toContain(true)
    const paths = written('INSERT INTO public.contact_field_observation').map((query) =>
      query.parameters.find((value) => String(value).startsWith(`channels.${linkA}`))
    )
    expect(paths).toEqual([`channels.${linkA}.label`, `channels.${linkA}.verified`])
  })

  it('writes nothing when the change is no change', async () => {
    scenario({ links: [[link({ label: 'Work' })]] })
    const result = await contactChannelWriter.updateChannel(ctx, contact, linkA, {
      label: 'Work',
      expected_version: 7,
    })
    expect(result).toMatchObject({ state: 'unchanged', record_version: 7 })
    expect(written('UPDATE public.contact SET')).toHaveLength(0)
    expect(audit.logMutation).not.toHaveBeenCalled()
  })

  it('ends a channel, keeps it as history and takes it out of the record', async () => {
    scenario({
      links: [
        [
          link(),
          link({
            id: linkB,
            point_id: pointB,
            value_raw: 'other@example.test',
            value_norm: 'other@example.test',
            is_primary: false,
          }),
        ],
      ],
    })
    const result = await contactChannelWriter.endChannel(ctx, contact, linkA, 7)
    expect(result).toMatchObject({ state: 'ended', id: linkA, record_version: 8 })
    const ended = written('SET valid_to = GREATEST')[0]!
    expect(ended.sql).toContain('contact_channel_link')
    expect(ended.sql).toContain('valid_from + interval')
    expect(written('DELETE FROM public.contact_channel_link')).toHaveLength(0)
    const record = recordWritten()!
    expect(record.email).toBeNull()
    expect(record.emails).toEqual([{ value: 'other@example.test', label: null }])
    const observation = written('INSERT INTO public.contact_field_observation')[0]!
    expect(observation.parameters).toContain(`channels.${linkA}.valid_to`)
  })

  it('offers no undo while the database does not allow it', async () => {
    scenario({ links: [[link()]], undoReady: false })
    const error = await failure(contactChannelWriter.undoChannel(ctx, contact, linkA, 7))
    expect(error.code).toBe('undo_not_allowed')
    expect(error.extra.reason).toBe('schema_pending')
    expect(written('DELETE FROM public.contact_channel_link')).toHaveLength(0)
  })

  it('refuses to remove a value another source reported or another contact carries', async () => {
    scenario({ links: [[link()]], undoReady: true, evidence: { total: 3, foreign: 1 } })
    const imported = await failure(contactChannelWriter.undoChannel(ctx, contact, linkA, 7))
    expect(imported.extra.reason).toBe('not_hand_added')

    resetChannelUndoSchemaCache()
    scenario({
      links: [[link()]],
      undoReady: true,
      evidence: { total: 2, foreign: 0 },
      shared: true,
    })
    const shared = await failure(contactChannelWriter.undoChannel(ctx, contact, linkA, 7))
    expect(shared.extra.reason).toBe('shared_value')
    expect(written('DELETE FROM public.contact_channel_link')).toHaveLength(0)
  })

  it('removes a hand-added value with its own evidence and takes it out of the record', async () => {
    scenario({ links: [[link()]], undoReady: true, evidence: { total: 1, foreign: 0 } })
    const result = await contactChannelWriter.undoChannel(ctx, contact, linkA, 7)
    expect(result).toMatchObject({ state: 'removed', id: null })
    expect(written('DELETE FROM public.contact_field_observation')).toHaveLength(1)
    expect(written('DELETE FROM public.contact_channel_link')).toHaveLength(1)
    expect(recordWritten()!.email).toBeNull()
    const observation = written('INSERT INTO public.contact_field_observation')[0]!
    expect(observation.parameters).toContain('missing')
    expect(observation.parameters).toContain('rejected')
  })
})

describe('W02-A1 one channel writer: values only the record carries', () => {
  it('adopts a record value without a canonical row before it changes anything', async () => {
    scenario({
      person: {
        id: contact,
        tenant_id: tenant,
        record_version: 7,
        contacts: { email: 'ada@example.test' },
        metadata: {},
        deleted_at: null,
        merged_into: null,
      },
      links: [[], [link()]],
      undoReady: false,
    })
    const result = await contactChannelWriter.endChannel(ctx, contact, linkA, 7)
    expect(result.state).toBe('ended')
    // The adoption is the backfill's own write: an idempotent insert plus its legacy observation.
    const adopted = written('ON CONFLICT (tenant_id, person_id, contact_point_id)')
    expect(adopted.length).toBeGreaterThan(0)
    expect(
      written('INSERT INTO public.contact_field_observation').some((query) =>
        query.parameters.includes('legacy_import')
      )
    ).toBe(true)
    expect(recordWritten()!.email).toBeNull()
  })
})

describe('W02-A1 one channel writer: postal addresses', () => {
  it('composes the address from its parts, adds it as the primary and writes it into the record', async () => {
    expect(
      composeAddress({ line_1: 'Baker Street 1', postal_code: '1010', locality: 'Vienna' })
    ).toBe('Baker Street 1\n1010 Vienna')
    scenario({ insertedAddress: addressRow({ id: addressB }) })
    const result = await contactChannelWriter.addAddress(ctx, contact, {
      line_1: 'Baker Street 1',
      postal_code: '1010',
      locality: 'Vienna',
      label: 'Home',
      expected_version: 7,
    })
    expect(result).toMatchObject({ state: 'added', id: addressB })
    const insert = written('INSERT INTO public.contact_postal_address')[0]!
    expect(insert.parameters).toContain('Baker Street 1\n1010 Vienna')
    expect(insert.parameters).toContain(true)
    const record = recordWritten()!
    expect(record.addresses).toEqual([
      {
        value: 'Baker Street 1\n1010 Vienna',
        label: 'Home',
        line_1: 'Baker Street 1',
        line_2: null,
        locality: 'Vienna',
        region: null,
        postal_code: '1010',
        country_code: null,
        primary: true,
      },
    ])
  })

  it('keeps a corrected address as history and puts the new one in its place', async () => {
    scenario({
      addresses: [[addressRow()]],
      insertedAddress: addressRow({
        id: addressB,
        value_raw: 'Baker Street 2\n1010 Vienna',
        line_1: 'Baker Street 2',
      }),
    })
    const result = await contactChannelWriter.updateAddress(ctx, contact, addressA, {
      line_1: 'Baker Street 2',
      expected_version: 7,
    })
    expect(result).toMatchObject({ state: 'updated', id: addressB, replaced_id: addressA })
    expect(written('SET valid_to = GREATEST')[0]!.sql).toContain('contact_postal_address')
    const record = recordWritten()!
    expect(
      (record.addresses as Array<Record<string, unknown>>).map((entry) => entry.value)
    ).toEqual(['Baker Street 2\n1010 Vienna'])
  })

  it('ends an address and leaves the record without it', async () => {
    scenario({
      person: {
        id: contact,
        tenant_id: tenant,
        record_version: 7,
        contacts: { addresses: [{ value: 'Baker Street 1\n1010 Vienna', primary: true }] },
        metadata: {},
        deleted_at: null,
        merged_into: null,
      },
      addresses: [[addressRow()]],
    })
    const result = await contactChannelWriter.endAddress(ctx, contact, addressA, 7)
    expect(result).toMatchObject({ state: 'ended', id: addressA })
    expect(recordWritten()!.addresses).toEqual([])
  })
})

describe('W01-A1 identity PATCH through the one channel writer', () => {
  const person = (contacts: Record<string, unknown>) => ({
    id: contact,
    tenant_id: tenant,
    contacts,
    metadata: {},
  })
  const run = <T>(work: (trx: Transaction<Database>) => Promise<T>): Promise<T> =>
    (state.db as Kysely<Database>).transaction().execute(work)

  it.each([
    ['phone', '+43 664 555 01 86', '+43 664 555 01 86 (Mobil); 02253/55 501/12 DW (Büro)'],
    ['email', 'ada@example.test', 'new@example.test'],
    ['phone', '+43 664 555 01 86', null],
    ['email', 'ada@example.test', null],
  ] as const)('refuses an unauthorized filled %s replacement or clear before ending the primary', async (type, current, proposed) => {
    scenario({ links: [[link({ type, value_raw: current, value_norm: current })]] })
    await expect(run((trx) => contactChannelWriter.identityChanges(
      trx, ctx, person({ [type]: current }), { [type]: proposed }, []
    ))).rejects.toMatchObject({ code: 'CONTACT_REPLACEMENT_INTENT_REQUIRED', statusCode: 403 })
    expect(written('SET valid_to = GREATEST')).toHaveLength(0)
    expect(written('INSERT INTO public.contact_channel_link')).toHaveLength(0)
  })

  it('permits an empty fill, normalized no-op and explicitly authorized replacement', async () => {
    scenario({ links: [[]] })
    const filled = await run((trx) => contactChannelWriter.identityChanges(
      trx, ctx, person({}), { email: 'new@example.test' }, []
    ))
    expect(filled.contacts.email).toBe('new@example.test')
    scenario({ links: [[link()]] })
    const unchanged = await run((trx) => contactChannelWriter.identityChanges(
      trx, ctx, person({ email: 'ada@example.test' }), { email: ' ADA@example.test ' }, []
    ))
    expect(unchanged.drafts).toEqual([])
    expect(written('SET valid_to = GREATEST')).toHaveLength(0)
    scenario({ links: [[link()]] })
    const changed = await run((trx) => contactChannelWriter.identityChanges(
      trx, ctx, person({ email: 'ada@example.test', role: 'Researcher' }),
      { email: 'new@example.test' }, ['email']
    ))
    expect(changed.contacts.email).toBe('new@example.test')
    expect(changed.contacts.role).toBe('Researcher')
    expect(written('SET valid_to = GREATEST')).toHaveLength(1)
  })

  it('checks a rejected phone before an authorized email can change and rolls back the identity transaction', async () => {
    const mobile = '+43 664 555 01 86'
    scenario({ links: [[link(), link({ id: linkB, type: 'phone', value_raw: mobile, value_norm: mobile })]] })
    await expect(run((trx) => contactChannelWriter.identityChanges(
      trx, ctx, person({ email: 'ada@example.test', phone: mobile }),
      { email: 'new@example.test', phone: `${mobile} (Mobil); 02253/55 501/12 DW (Büro)` }, ['email']
    ))).rejects.toMatchObject({ code: 'CONTACT_REPLACEMENT_INTENT_REQUIRED' })
    expect(written('SET valid_to = GREATEST')).toHaveLength(0)
    expect(written('INSERT INTO public.contact_channel_link')).toHaveLength(0)
    expect(transactionEvents).toEqual(['begin', 'rollback'])
  })

  it('replaces the primary address: the old one ends as history, the new one takes over', async () => {
    scenario({ links: [[link()]] })
    const change = await run((trx) =>
      contactChannelWriter.identityChanges(
        trx,
        ctx,
        person({ email: 'ada@example.test', role: 'Researcher' }),
        { email: 'new@example.test' }
      )
    )
    expect(change.contacts.email).toBe('new@example.test')
    expect(change.contacts.emails).toBeUndefined()
    expect(change.contacts.role).toBe('Researcher')
    expect(written('SET valid_to = GREATEST')).toHaveLength(1)
    expect(written('INSERT INTO public.contact_channel_link')).toHaveLength(1)
    expect(change.drafts.map((draft) => draft.fieldPath)).toEqual([
      `channels.${linkA}.valid_to`,
      `channels.${linkB}`,
    ])
    expect(change.revisions.map((revision) => revision.op)).toEqual(['U', 'I'])
  })

  it('clears the primary address without touching the rest of the record', async () => {
    scenario({ links: [[link()]] })
    const change = await run((trx) =>
      contactChannelWriter.identityChanges(trx, ctx, person({ email: 'ada@example.test' }), {
        email: null,
      })
    )
    expect(change.contacts.email).toBeNull()
    expect(written('INSERT INTO public.contact_channel_link')).toHaveLength(0)
    expect(written('SET valid_to = GREATEST')).toHaveLength(1)
  })

  it('promotes an address the contact already carries instead of adding it again', async () => {
    scenario({
      links: [
        [
          link(),
          link({
            id: linkB,
            point_id: pointB,
            value_raw: 'work@example.test',
            value_norm: 'work@example.test',
            is_primary: false,
          }),
        ],
      ],
    })
    const change = await run((trx) =>
      contactChannelWriter.identityChanges(
        trx,
        ctx,
        person({
          email: 'ada@example.test',
          emails: [{ value: 'work@example.test', label: 'Work' }],
        }),
        { email: 'work@example.test' }
      )
    )
    expect(change.contacts.email).toBe('work@example.test')
    expect(change.contacts.emails).toEqual([])
    expect(written('INSERT INTO public.contact_channel_link')).toHaveLength(0)
    expect(change.drafts.map((draft) => draft.fieldPath)).toEqual([
      `channels.${linkA}.valid_to`,
      `channels.${linkB}.primary`,
    ])
  })

  it('writes nothing when the address is the one the contact already has', async () => {
    scenario({ links: [[link()]] })
    const change = await run((trx) =>
      contactChannelWriter.identityChanges(trx, ctx, person({ email: 'ada@example.test' }), {
        email: ' ADA@example.test ',
      })
    )
    expect(change.drafts).toEqual([])
    expect(written('SET valid_to = GREATEST')).toHaveLength(0)
  })

  it('answers the lifecycle code when the address belongs to a deleted contact', async () => {
    scenario({
      links: [[link()]],
      suppression: [
        {
          email_fingerprint: emailFingerprints(tenant, { email: 'new@example.test' })[0],
          contact_id: other,
          person_exists: true,
          deleted_at: new Date(),
          purge_at: new Date(Date.now() + 3_600_000),
        },
      ],
    })
    const error = await run((trx) =>
      contactChannelWriter
        .identityChanges(trx, ctx, person({ email: 'ada@example.test' }), {
          email: 'new@example.test',
        })
        .then(
          () => {
            throw new Error('expected the patch to be refused')
          },
          (caught: unknown) => caught
        )
    )
    expect(error).toBeInstanceOf(OperationError)
    expect((error as OperationError).code).toBe('CONTACT_IN_TRASH')
    expect((error as OperationError).statusCode).toBe(409)
  })
})
