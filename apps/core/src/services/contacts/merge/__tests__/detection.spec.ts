import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { assessDuplicate, ContactDuplicateService, type DuplicateSignal } from '../detection'

const signal: DuplicateSignal = {
  left_id: 'b',
  right_id: 'a',
  rule: 'verified_channel',
  evidence_ref: 'point-1',
  left_version: 3,
  right_version: 2,
  name_agrees: true,
  conflicting_name: false,
}

describe('duplicate evidence', () => {
  it('keeps a shared channel review-only and fingerprints input versions', () => {
    const first = assessDuplicate([signal], '2026-09-17T00:00:00Z')
    expect(first.signal_class).toBe('review')
    expect(first.contact_ids).toEqual(['a', 'b'])
    expect(first.fingerprint).not.toBe(
      assessDuplicate([{ ...signal, left_version: 4 }], '2026-09-17T00:00:00Z').fingerprint
    )
  })

  it('reports contrary name evidence without automatic merge', () => {
    const candidate = assessDuplicate(
      [{ ...signal, name_agrees: false, conflicting_name: true }],
      '2026-09-17T00:00:00Z'
    )
    expect(candidate.conflicts).toEqual(['name_mismatch'])
    expect(candidate.signal_class).toBe('review')
  })

  it('uses the exact pair and expected decision version for dismiss and reopen', async () => {
    const left = '00000000-0000-4000-8000-000000000101'
    const right = '00000000-0000-4000-8000-000000000102'
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          if (query.sql.includes('WITH channel_blocks'))
            return {
              rows: [
                {
                  left_id: left,
                  right_id: right,
                  rule: 'verified_channel',
                  evidence_ref: 'point-1',
                  left_version: 1,
                  right_version: 1,
                  name_agrees: true,
                  conflicting_name: false,
                  total_count: 1,
                  decision_status: null,
                  decision_fingerprint: null,
                  decision_reason: null,
                  decision_version: null,
                },
              ],
            }
          if (query.sql.includes('INSERT INTO public.contact_duplicate_decision')) {
            return { rows: [{ record_version: 1 }] }
          }
          if (query.sql.includes('UPDATE public.contact_duplicate_decision')) {
            return { rows: [{ record_version: 2 }] }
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
    const request = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      user: { id: '00000000-0000-4000-8000-000000000011', tenant_role: 'user' },
      tenantRole: 'user',
    } as unknown as FastifyRequest
    const service = new ContactDuplicateService(db)
    const fingerprint = assessDuplicate(
      [{ ...signal, left_id: left, right_id: right, left_version: 1, right_version: 1 }],
      '2026-09-17T00:00:00Z'
    ).fingerprint
    const dismissed = await service.decide(request, {
      contactIds: [left, right],
      fingerprint,
      expectedVersion: null,
      action: 'dismiss',
      reason: 'Shared mailbox',
    })
    expect(dismissed.dismissed).toBe(true)
    const reopened = await service.decide(request, {
      contactIds: [left, right],
      fingerprint,
      expectedVersion: 1,
      action: 'reopen',
    })
    expect(reopened.decision_version).toBe(2)
    expect(statements.filter((s) => s.sql.includes('WITH channel_blocks'))).toHaveLength(2)
    const pairQuery = statements.find((s) => s.sql.includes('WITH channel_blocks'))!
    expect(pairQuery.sql).toContain('contact_merge_redirect')
    expect(pairQuery.sql).toContain('a.person_id =')
    expect(pairQuery.parameters).toContain(left)
    expect(pairQuery.parameters).toContain(right)
    expect(
      statements.find((s) => s.sql.includes('UPDATE public.contact_duplicate_decision'))?.parameters
    ).toContain(1)
    await service.list(request, 100, 25)
    const paged = statements.filter((s) => s.sql.includes('WITH channel_blocks')).at(-1)!
    expect(paged.sql).toContain('OFFSET')
    expect(paged.sql).toContain('LIMIT')
    expect(paged.parameters).toContain(100)
    expect(paged.parameters).toContain(25)
    await db.destroy()
  })

  it('counts open pairs exactly: a dismissal holds only while its evidence is unchanged', async () => {
    const ids = ['101', '102', '103', '104', '105', '106'].map(
      (n) => `00000000-0000-4000-8000-000000000${n}`
    )
    const row = (left: string, right: string, patch: Record<string, unknown>) => ({
      ...signal,
      left_id: left,
      right_id: right,
      left_version: 1,
      right_version: 1,
      total_count: 5,
      decision_status: null,
      decision_fingerprint: null,
      decision_reason: null,
      decision_version: null,
      ...patch,
    })
    const fingerprintOf = (left: string, right: string) =>
      assessDuplicate([row(left, right, {}) as DuplicateSignal], 'now').fingerprint
    const rows = [
      row(ids[0]!, ids[1]!, { in_page: true }),
      row(ids[2]!, ids[3]!, {
        in_page: false,
        decision_status: 'dismissed',
        decision_fingerprint: fingerprintOf(ids[2]!, ids[3]!),
      }),
      // Dismissed against older versions: the evidence changed, so the pair is open again.
      row(ids[4]!, ids[5]!, {
        in_page: false,
        decision_status: 'dismissed',
        decision_fingerprint: 'f'.repeat(64),
      }),
    ]
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async () => ({ rows }),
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
    const request = {
      tenantId: '00000000-0000-4000-8000-000000000001',
      user: { id: '00000000-0000-4000-8000-000000000011', tenant_role: 'user' },
      tenantRole: 'user',
    } as unknown as FastifyRequest
    const result = await new ContactDuplicateService(db).list(request, 0, 1)
    expect(result.items.map((item) => item.contact_ids)).toEqual([[ids[0], ids[1]]])
    expect(result.total).toBe(5)
    expect(result.open_total).toBe(4)
    await db.destroy()
  })
})
