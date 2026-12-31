import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactsChannelReadSchema } from '@sara/contracts/src/contacts/channels'
import type { Database } from '../../../config/database'
import { legacySourceVersion } from './backfill'

const tenant = '00000000-0000-4000-8000-000000000001'
const principal = '00000000-0000-4000-8000-000000000002'
const contact = '00000000-0000-4000-8000-000000000003'
const legacyLink = '00000000-0000-4000-8000-00000000a001'
const manualLink = '00000000-0000-4000-8000-00000000a002'
const endedLink = '00000000-0000-4000-8000-00000000a003'
const pointA = '00000000-0000-4000-8000-00000000b001'
const pointB = '00000000-0000-4000-8000-00000000b002'
const registered = '00000000-0000-4000-8000-00000000b003'
const address = '00000000-0000-4000-8000-00000000c001'
const at = new Date('2026-09-19T10:00:00.000Z')

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  statements: [] as Array<{ sql: string; parameters: readonly unknown[] }>,
  db: null as unknown,
}))

vi.mock('../../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/database')>()),
  getDatabase: () => state.db,
}))

function database(): Kysely<Database> {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        const text = query.sql
        const pick = (key: string) => ({ rows: state.rows[key] ?? [] })
        if (text.includes('FROM public.contact p')) return pick('person')
        if (text.includes('has_table_privilege')) return pick('undo')
        if (text.includes('FROM public.contact_channel_link l JOIN public.contact_point p'))
          return pick('links')
        if (text.includes('FROM public.contact_postal_address')) return pick('addresses')
        if (text.includes('FROM public.contact_field_observation o')) return pick('observations')
        if (text.includes('SELECT completed_at FROM public.contact_channel_backfill_checkpoint'))
          return pick('checkpoint')
        if (text.includes('AS restricted')) return { rows: [{ restricted: false }] }
        if (text.includes('SELECT id, type, value_norm FROM public.contact_point'))
          return pick('points')
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

const contactRow = {
  id: contact,
  record_version: 7,
  deleted_at: null,
  merged_into: null,
  contacts: { email: 'ada@example.test', emails: ['other@example.test', 'new@example.test'] },
  metadata: {},
}

function observation(overrides: Record<string, unknown>) {
  return {
    id: '00000000-0000-4000-8000-00000000d000',
    field_path: 'contacts.email',
    source_type: 'legacy_import',
    source_ref: 'legacy_contacts_json',
    source_version: legacySourceVersion(contactRow),
    presence: 'value',
    value_raw: 'ada@example.test',
    value_norm: 'ada@example.test',
    confidence: null,
    authority: 'unknown',
    confirmation: 'unknown',
    extraction_locator: null,
    captured_at: at,
    valid_at: null,
    channel_link_id: null,
    postal_address_id: null,
    ...overrides,
  }
}

function link(id: string, point: string, value: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    point_id: point,
    type: 'email',
    value_raw: value,
    value_norm: value,
    label: null,
    is_primary: false,
    verified: null,
    ambiguous: false,
    valid_from: at,
    valid_to: null,
    hand_added: false,
    shared_elsewhere: false,
    ...extra,
  }
}

describe('contact channel reads', () => {
  beforeEach(() => {
    state.statements = []
    state.db = database()
    state.rows = {
      person: [contactRow],
      links: [
        link(legacyLink, pointA, 'ada@example.test', { is_primary: true, ambiguous: true }),
        link(manualLink, pointB, 'work@example.test', { hand_added: true }),
        link(endedLink, pointB, 'gone@example.test', { valid_to: at }),
      ],
      addresses: [
        {
          id: address,
          value_raw: 'Vienna',
          line_1: null,
          line_2: null,
          locality: null,
          region: null,
          postal_code: null,
          country_code: null,
          label: null,
          is_primary: false,
          valid_from: at,
          valid_to: null,
          hand_added: true,
        },
      ],
      observations: [
        observation({ id: '00000000-0000-4000-8000-00000000d001', channel_link_id: legacyLink }),
        observation({
          id: '00000000-0000-4000-8000-00000000d002',
          field_path: `channels.${manualLink}`,
          source_type: 'manual',
          source_ref: `user:${principal}`,
          source_version: '4',
          channel_link_id: manualLink,
          authority: 'user_confirmed',
          confirmation: 'confirmed',
        }),
        observation({
          id: '00000000-0000-4000-8000-00000000d003',
          field_path: 'postal_addresses.x',
          source_type: 'manual',
          source_ref: `user:${principal}`,
          source_version: '5',
          postal_address_id: address,
          value_raw: 'Vienna',
          value_norm: null,
        }),
      ],
      checkpoint: [{ completed_at: at }],
      undo: [{ ready: false }],
      points: [{ id: registered, type: 'email', value_norm: 'other@example.test' }],
    }
  })

  it('current(): only rows without an end date, each with the origin of its first observation', async () => {
    const { contactChannelService } = await import('./service')
    const current = await contactChannelService.current(tenant, contact, principal)
    expect(current.links.map((row) => [row.id, row.origin, row.legacy_field_path])).toEqual([
      [legacyLink, 'legacy_import', 'contacts.email'],
      [manualLink, 'manual', null],
    ])
    expect(current.links[0]).toMatchObject({ primary: true, ambiguous: true, point_id: pointA })
    expect(current.addresses).toEqual([
      { id: address, value_raw: 'Vienna', primary: false, origin: 'manual' },
    ])
    // Two legacy addresses (other@, new@) are not canonical yet: partial, with the reason.
    expect(current.quality).toBe('partial')
    expect(current.reason_codes).toEqual(['legacy_backfill_incomplete'])
  })

  it('read(): a waiting legacy value carries its registered point id; an unregistered one none', async () => {
    const { contactChannelService } = await import('./service')
    const read = ContactsChannelReadSchema.parse(
      await contactChannelService.read(tenant, contact, principal)
    )
    const bridge = read.channels.filter((row) => row.provenance === 'legacy_bridge')
    expect(bridge.map((row) => [row.value_norm, row.point_id])).toEqual([
      ['other@example.test', registered],
      ['new@example.test', null],
    ])
    const lookup = state.statements.find((query) =>
      query.sql.includes('SELECT id, type, value_norm FROM public.contact_point')
    )
    expect(lookup?.parameters).toEqual([
      tenant,
      'email',
      'other@example.test',
      'email',
      'new@example.test',
    ])
  })

  it('read(): offers each row exactly what Core will accept for it', async () => {
    state.rows.undo = [{ ready: true }]
    const { contactChannelService } = await import('./service')
    const read = ContactsChannelReadSchema.parse(
      await contactChannelService.read(tenant, contact, principal, { canWrite: true })
    )
    expect(read.actions).toEqual(['channel.add', 'postal_address.add'])
    expect(read.write_reason_code).toBeNull()
    expect(read.record_version).toBe(7)
    const actions = Object.fromEntries(read.channels.map((row) => [row.id, row.actions]))
    // The primary is not offered "make primary"; only a hand-added value may be removed.
    expect(actions[legacyLink]).toEqual(['edit', 'end'])
    expect(actions[manualLink]).toEqual(['edit', 'primary', 'end', 'undo'])
    expect(actions[endedLink]).toEqual([])
    const bridge = read.channels.filter((row) => row.provenance === 'legacy_bridge')
    expect(bridge.every((row) => row.actions?.includes('end'))).toBe(true)
    expect(bridge.every((row) => !row.actions?.includes('undo'))).toBe(true)
    expect(read.channels.map((row) => row.origin)).toEqual([
      'legacy_import',
      'manual',
      'unrecorded',
      null,
      null,
    ])
    expect(read.postal_addresses[0]?.actions).toEqual(['edit', 'primary', 'end', 'undo'])
  })

  it('read(): offers nothing where the role only reads, the contact is in the trash or merged', async () => {
    state.rows.undo = [{ ready: true }]
    const { contactChannelService } = await import('./service')
    const viewer = await contactChannelService.read(tenant, contact, principal, { canWrite: false })
    expect(viewer.write_reason_code).toBe('role_read_only')
    expect(viewer.actions).toEqual([])
    expect(viewer.channels.every((row) => row.actions?.length === 0)).toBe(true)

    state.rows.person = [{ ...contactRow, deleted_at: at }]
    const trashed = await contactChannelService.read(tenant, contact, principal, { canWrite: true })
    expect(trashed.write_reason_code).toBe('contact_in_trash')
    expect(trashed.actions).toEqual([])

    state.rows.person = [{ ...contactRow, merged_into: '00000000-0000-4000-8000-0000000000ff' }]
    const merged = await contactChannelService.read(tenant, contact, principal, { canWrite: true })
    expect(merged.write_reason_code).toBe('contact_merged')
    expect(merged.actions).toEqual([])
  })

  it('read(): says nothing about actions when the caller did not ask about them', async () => {
    const { contactChannelService } = await import('./service')
    const read = await contactChannelService.read(tenant, contact, principal)
    expect(read.actions).toBeUndefined()
    expect(read.write_reason_code).toBeUndefined()
    expect(read.channels.every((row) => row.actions === undefined)).toBe(true)
    expect(state.statements.some((query) => query.sql.includes('has_table_privilege'))).toBe(false)
  })

  it('read(): complete once the backfill finished and every legacy value is canonical', async () => {
    state.rows.person = [{ ...contactRow, contacts: { email: 'ada@example.test' } }]
    state.rows.observations = [
      observation({
        channel_link_id: legacyLink,
        source_version: legacySourceVersion({
          contacts: { email: 'ada@example.test' },
          metadata: {},
        }),
      }),
    ]
    const { contactChannelService } = await import('./service')
    const read = await contactChannelService.read(tenant, contact, principal)
    expect(read.quality).toBe('complete')
    expect(read.reason_codes).toEqual([])
    // No value is waiting, so the registry is not asked.
    expect(
      state.statements.some((query) =>
        query.sql.includes('SELECT id, type, value_norm FROM public.contact_point')
      )
    ).toBe(false)
  })

  it('read(): stays complete when the record the writer left behind carries the canonical values', async () => {
    // The record was written after the backfill observed it (its version is not the observed
    // one any more), and it carries exactly the current canonical values.
    state.rows.person = [
      { ...contactRow, contacts: { email: 'ada@example.test', role: 'Engineer' } },
    ]
    state.rows.observations = [observation({ channel_link_id: legacyLink })]
    state.rows.links = [
      link(legacyLink, pointA, 'ada@example.test', { is_primary: true }),
      link(endedLink, pointB, 'gone@example.test', { valid_to: at }),
    ]
    state.rows.addresses = []
    const { contactChannelService } = await import('./service')
    const read = await contactChannelService.read(tenant, contact, principal)
    expect(read.quality).toBe('complete')
    expect(read.reason_codes).toEqual([])
  })

  it('read(): says partial while a canonical value is missing from the contact record', async () => {
    state.rows.person = [{ ...contactRow, contacts: { email: 'ada@example.test' } }]
    state.rows.observations = [observation({ channel_link_id: legacyLink })]
    state.rows.links = [
      link(legacyLink, pointA, 'ada@example.test', { is_primary: true }),
      // Written to the canonical rows only (a merge transfer), never into the record.
      link(manualLink, pointB, 'merged@example.test'),
    ]
    state.rows.addresses = []
    const { contactChannelService } = await import('./service')
    const read = await contactChannelService.read(tenant, contact, principal)
    expect(read.quality).toBe('partial')
    expect(read.reason_codes).toEqual(['legacy_backfill_incomplete'])
  })
})
