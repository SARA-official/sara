import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import type { ObjectRef } from '../atomic-units/AtomicUnitTypes'
import { KyselyEmailAtomicUnitLinkPlanLoader } from './KyselyEmailAtomicUnitLinkPlanLoader'

const tenantId = '00000000-0000-4000-8000-000000000001'
const messageId = '20000000-0000-4000-8000-000000000001'
const contactRef = '30000000-0000-4000-8000-000000000001'
const userRef = '40000000-0000-4000-8000-000000000001'
const source = {
  id: messageId,
  source_provider: 'google',
  from_email_norm: 'author@example.invalid',
  to_emails_norm: [],
  cc_emails_norm: [],
  bcc_emails_norm: [],
  direction: 'inbound',
  email_ref_id: '50000000-0000-4000-8000-000000000001',
  attachment_ref_id: null,
  thread_ref_id: '60000000-0000-4000-8000-000000000001',
  user_ref_id: userRef,
}
const input = {
  tenantId,
  workspaceKey: '00000000-0000-0000-0000-000000000000',
  unitId: '10000000-0000-4000-8000-000000000001',
  evidenceObjects: [
    { tenant_id: tenantId, object_type: 'email_message', object_id: messageId } as ObjectRef,
  ],
}
function recordingDb(sourceRows: unknown[] = [source], contactRows: unknown[] = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return {
          rows: query.sql.includes('FROM public.object_ref evidence_ref')
            ? sourceRows
            : query.sql.includes('WITH source_messages')
              ? contactRows
              : [],
        }
      },
    }) as never
  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

describe('1.28 mail link canonical loader', () => {
  it('resolves inbound author via exact canonical participant and keeps every source query tenant/policy scoped', async () => {
    const { db, queries } = recordingDb(
      [source],
      [{ email_message_id: messageId, link_role: 'from', address_norm: null, id: contactRef }]
    )
    const rows = await new KyselyEmailAtomicUnitLinkPlanLoader(db).plan(input)
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'thread', objectRefId: source.thread_ref_id }),
        expect.objectContaining({ role: 'email', objectRefId: source.email_ref_id }),
        expect.objectContaining({ role: 'author', objectRefId: contactRef }),
      ])
    )
    const sql = queries[0]!.sql.replace(/\s+/g, ' ')
    expect(sql).toContain('evidence_ref.tenant_id=')
    expect(sql).toContain('message.tenant_id=evidence_ref.tenant_id')
    expect(sql).toContain('message_ref.deleted_at IS NULL AND NOT message_ref.no_ai_usage')
    expect(sql).toContain('evidence_ref.deleted_at IS NULL AND NOT evidence_ref.no_ai_usage')
    expect(sql).toContain('thread_ref.deleted_at IS NULL AND NOT thread_ref.no_ai_usage')
    expect(queries[0]!.parameters).toContain(tenantId)
    await db.destroy()
  })
  it('uses a recorded exact subject address, never a name, for about links', async () => {
    const { db } = recordingDb(
      [source],
      [{ email_message_id: messageId, link_role: 'from', address_norm: null, id: contactRef }]
    )
    const loader = new KyselyEmailAtomicUnitLinkPlanLoader(db)
    const addressed = await loader.plan({ ...input, subjectAddressNorm: 'AUTHOR@example.invalid' })
    expect(addressed.filter((row) => row.role === 'about')).toEqual([
      expect.objectContaining({ objectRefId: contactRef }),
    ])
    const named = await loader.plan({ ...input, subjectAddressNorm: 'Just A Name' })
    expect(named.filter((row) => row.role === 'about')).toEqual([])
    await db.destroy()
  })
  it('sent owner mail uses the canonical user ref, never a recipient/contact fallback', async () => {
    const { db } = recordingDb(
      [{ ...source, direction: 'outbound' }],
      [{ email_message_id: messageId, link_role: 'from', address_norm: null, id: contactRef }]
    )
    const rows = await new KyselyEmailAtomicUnitLinkPlanLoader(db).plan(input)
    expect(rows.filter((row) => row.role === 'author')).toEqual([
      expect.objectContaining({ objectRefId: userRef }),
    ])
    await db.destroy()
  })
  it('denies cross-tenant evidence and subject before querying', async () => {
    const { db, queries } = recordingDb()
    const loader = new KyselyEmailAtomicUnitLinkPlanLoader(db)
    const other = {
      ...input.evidenceObjects[0]!,
      tenant_id: '00000000-0000-4000-8000-000000000002',
    }
    await expect(loader.plan({ ...input, evidenceObjects: [other] })).rejects.toThrow(
      'EMAIL_ATOMIC_UNIT_LINK_CROSS_TENANT'
    )
    await expect(loader.plan({ ...input, subjectObject: other })).rejects.toThrow(
      'EMAIL_ATOMIC_UNIT_LINK_CROSS_TENANT'
    )
    expect(queries).toHaveLength(0)
    await db.destroy()
  })
  it.each([
    { rows: [] },
    { rows: [{ ...source, thread_ref_id: null }] },
    { rows: [{ ...source, from_email_norm: null }] },
    { rows: [{ ...source, direction: 'outbound', user_ref_id: null }] },
  ])(
    'refuses unavailable source, thread, author or outbound user instead of producing partial links: %j',
    async ({ rows: sourceRows }) => {
      const { db } = recordingDb(sourceRows)
      await expect(new KyselyEmailAtomicUnitLinkPlanLoader(db).plan(input)).rejects.toThrow(
        'EMAIL_ATOMIC_UNIT_LINK_SOURCE_UNAVAILABLE'
      )
      await db.destroy()
    }
  )
})
