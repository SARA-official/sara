import { describe, expect, it } from 'vitest'
import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import {
  ContactRelationshipsReadService,
  canWriteRelations,
  presentRelationship,
} from './ContactRelationshipsReadService'

const contactId = '00000000-0000-4000-8000-000000000001'

function row(overrides: Record<string, unknown> = {}) {
  return {
    relation_id: '00000000-0000-4000-8000-000000000002',
    source_system: 'person',
    authority: 'explicit',
    direction: 'outgoing',
    target_type: 'contact',
    target_id: contactId,
    target_name: 'Ada Example',
    role: 'introduced_by',
    weight: 0.7,
    influence: null,
    notes: 'Introduced at event',
    valid_from: null,
    valid_to: null,
    is_current: null,
    is_primary: null,
    confidence: null,
    evidence_id: '00000000-0000-4000-8000-000000000003',
    sort_at: new Date('2026-09-18T00:00:00Z'),
    ...overrides,
  } as Parameters<typeof presentRelationship>[0]
}

describe('contact relationship presentation', () => {
  it('keeps the original explicit edge ID, direction, role and evidence', () => {
    const result = presentRelationship(row())
    expect(result).toMatchObject({
      relation_id: '00000000-0000-4000-8000-000000000002',
      authority: 'explicit',
      direction: 'outgoing',
      role: 'introduced_by',
      target_ref: { type: 'contact', id: contactId, href: `/contacts/${contactId}` },
      evidence_refs: ['interaction:00000000-0000-4000-8000-000000000003'],
    })
  })

  it('does not turn a graph inference or inverse display into an editable relation', () => {
    const inferred = presentRelationship(
      row({
        source_system: 'graph',
        authority: 'derived',
        direction: 'undirected',
        role: null,
        evidence_id: null,
      })
    )
    const inverse = presentRelationship(row({ direction: 'incoming', role: 'referred_by' }))
    expect(inferred.capabilities).toEqual([])
    expect(inferred.authority).toBe('derived')
    expect(inverse.direction).toBe('incoming')
    expect(inverse.role).toBe('referred_by')
    expect(inverse.capabilities).toEqual([])
  })

  it('retains employment validity and primary state', () => {
    expect(
      presentRelationship(
        row({
          source_system: 'company',
          target_type: 'company',
          role: 'Director',
          valid_from: new Date('2020-01-01T00:00:00Z'),
          valid_to: new Date('2022-01-01T00:00:00Z'),
          is_current: false,
          is_primary: false,
        })
      )
    ).toMatchObject({
      target_ref: { href: `/companies/${contactId}` },
      valid_from: '2020-01-01T00:00:00.000Z',
      valid_to: '2022-01-01T00:00:00.000Z',
      is_current: false,
      is_primary: false,
    })
  })

  it('does not grant mutation capability for a derived relation even when it has a source ID', () => {
    const result = presentRelationship(
      row({
        source_system: 'graph',
        authority: 'derived',
        direction: 'outgoing',
        evidence_id: '00000000-0000-4000-8000-000000000003',
      })
    )
    expect(result.capabilities).toEqual([])
    expect(result.evidence_refs).toEqual(['interaction:00000000-0000-4000-8000-000000000003'])
  })

  it('offers writes only when the principal may write, each on the source owner and original id', () => {
    // A recorded edge seen from the other person is still that edge: edit/remove act on it.
    const inverse = presentRelationship(row({ direction: 'incoming' }), true)
    expect(inverse.relation_id).toBe('00000000-0000-4000-8000-000000000002')
    expect(inverse.direction).toBe('incoming')
    expect(inverse.capabilities).toEqual(['edit', 'remove'])
    expect(presentRelationship(row(), true).capabilities).toEqual([
      'inspect_source',
      'edit',
      'remove',
    ])
    const company = (overrides: Record<string, unknown>) =>
      row({ source_system: 'company', target_type: 'company', ...overrides })
    expect(presentRelationship(company({ is_current: true }), true).capabilities).toEqual([
      'inspect_source',
      'edit',
      'end',
      'remove',
    ])
    // An ended employment cannot be ended again.
    expect(presentRelationship(company({ is_current: false }), true).capabilities).toEqual([
      'inspect_source',
      'edit',
      'remove',
    ])
    const hat = (isActive: boolean) =>
      presentRelationship(row({ source_system: 'hat', is_current: isActive }), true).capabilities
    expect(hat(true)).toContain('deactivate')
    expect(hat(false)).toContain('reactivate')
    expect(
      presentRelationship(row({ source_system: 'project' }), true).capabilities.slice(1)
    ).toEqual(['remove'])
    // Participation is edited and ended through the initiative's own contact-scoped intent, so
    // the row offers both even for an archived initiative (only joining one is refused).
    expect(presentRelationship(row({ source_system: 'initiative' }), true).capabilities).toEqual([
      'inspect_source',
      'edit',
      'remove',
    ])
    expect(
      presentRelationship(row({ source_system: 'initiative', is_current: false }), true)
        .capabilities
    ).toEqual(['inspect_source', 'edit', 'remove'])
    expect(presentRelationship(row({ source_system: 'initiative' }), false).capabilities).toEqual([
      'inspect_source',
    ])
    // Graph edges are never writable.
    expect(
      presentRelationship(
        row({ source_system: 'graph', authority: 'derived', direction: 'undirected' }),
        true
      ).capabilities
    ).toEqual([])
    expect(presentRelationship(company({ is_current: true })).capabilities).toEqual([
      'inspect_source',
    ])
  })

  it('returns the employment fields and the row version the edit forms need', () => {
    const result = presentRelationship(
      row({
        source_system: 'company',
        target_type: 'company',
        version: '20260918120000123456',
        department: 'Sales',
        link_email: 'office@example.com',
        link_phone: null,
        started_on: '2024-03-01',
        ended_on: null,
      })
    )
    expect(result.version).toBe('20260918120000123456')
    expect(result.employment).toEqual({
      department: 'Sales',
      email: 'office@example.com',
      phone: null,
      started_on: '2024-03-01',
      ended_on: null,
    })
    expect(presentRelationship(row()).employment).toBeNull()
  })

  it('lets admins and users write relations, not viewers', () => {
    const as = (role: string) => ({ tenantRole: role }) as unknown as FastifyRequest
    expect(canWriteRelations(as('admin'))).toBe(true)
    expect(canWriteRelations(as('user'))).toBe(true)
    expect(canWriteRelations(as('viewer'))).toBe(false)
    expect(canWriteRelations({ user: { tenant_role: 'user' } } as unknown as FastifyRequest)).toBe(
      true
    )
  })
})

describe('contact relationships read: writes and unreadable sources', () => {
  const tenant = '00000000-0000-4000-8000-0000000000a1'
  const actor = '00000000-0000-4000-8000-0000000000a2'
  const contact = '00000000-0000-4000-8000-0000000000a3'

  function reader(options: { deleted: boolean; stakeholdersReadable: boolean }) {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          if (query.sql.includes('pg_policies'))
            return { rows: [{ readable: options.stakeholdersReadable }] }
          if (query.sql.includes('SELECT deleted_at FROM contact'))
            return { rows: [{ deleted_at: options.deleted ? new Date() : null }] }
          if (query.sql.includes('count(*)::text AS total'))
            return { rows: [{ total: '1', by_source: { company: 1 } }] }
          if (query.sql.includes('SELECT * FROM links'))
            return {
              rows: [
                row({
                  source_system: 'company',
                  target_type: 'company',
                  is_current: true,
                  version: '20260918120000000000',
                }),
              ],
            }
          if (query.sql.includes('"contact"'))
            return { rows: [{ id: contact, contacts: {}, updated_at: new Date() }] }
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
    return { service: new ContactRelationshipsReadService(db), statements }
  }
  const request = (role: string) =>
    ({
      tenantId: tenant,
      tenantRole: role,
      user: { id: actor, tenant_role: role },
    }) as unknown as FastifyRequest

  it('uses the same readable correspondence for the graph page and its exact total', async () => {
    const { service, statements } = reader({ deleted: false, stakeholdersReadable: true })
    await service.read(request('admin'), contact)
    const graph = statements.filter(q => q.sql.includes('participant_graph_edge'))
    expect(graph).toHaveLength(2)
    for (const q of graph) {
      expect(q.parameters).toContain(actor)
      expect(q.sql).toContain('thread_participant')
      expect(q.sql).toContain('email_message')
      expect(q.sql).toContain('mailbox_read_setting')
      expect(q.sql).toContain('no_ai_usage')
    }
  })

  it('offers add actions and row writes to a writer of an active contact', async () => {
    const { service, statements } = reader({ deleted: false, stakeholdersReadable: false })
    const page = await service.read(request('user'), contact)
    // No `initiative.assign`: row security hides the stakeholder table from this request, so the
    // form would be opened against a table it cannot reach.
    expect(page.actions).toEqual(['company.assign', 'hat.assign', 'person.create'])
    expect(page.items[0]!.capabilities).toEqual(['inspect_source', 'edit', 'end', 'remove'])
    // Row security still hides initiative stakeholders from Core: unknown, not "none".
    expect(page.unreadable_sources).toEqual(['initiative_stakeholder'])
    // The tab prints a count per section; Core counts each source over the whole collection, so
    // a section's number does not shrink to whatever the loaded page happens to hold (C070).
    expect(page.count_by_source).toEqual({ company: 1 })
    const counted = statements.find((query) => query.sql.includes('count(*)::text AS total'))!
    expect(counted.sql).toContain('jsonb_object_agg(source_system')
  })

  it('offers joining an initiative only once Core can actually see the stakeholder table', async () => {
    const { service } = reader({ deleted: false, stakeholdersReadable: true })
    const page = await service.read(request('user'), contact)
    expect(page.actions).toEqual([
      'company.assign',
      'hat.assign',
      'person.create',
      'initiative.assign',
    ])
    expect(page.unreadable_sources).toEqual([])
  })

  it('offers no writes to a viewer or on a trashed contact, and clears the gap once readable', async () => {
    const viewer = await reader({ deleted: false, stakeholdersReadable: true }).service.read(
      request('viewer'),
      contact
    )
    expect(viewer.actions).toEqual([])
    expect(viewer.items[0]!.capabilities).toEqual(['inspect_source'])
    expect(viewer.unreadable_sources).toEqual([])
    const trashed = await reader({ deleted: true, stakeholdersReadable: true }).service.read(
      request('admin'),
      contact
    )
    expect(trashed.actions).toEqual([])
    expect(trashed.items[0]!.capabilities).toEqual(['inspect_source'])
  })
})
