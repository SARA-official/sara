vi.mock('./AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: () => { throw new Error('runtime not used by injected inspection tests') } }))
import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { OBJECT_WIKI_EXCLUDED_LABELS } from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import type { AtomicContextResponse } from './AtomicContextService'
import {
  AtomicUnitMemoryInspectionService,
  MEMORY_INSPECTION_OBJECT_TYPES,
  MEMORY_INSPECTION_WIKI_EXCLUDED_LABELS,
  MemoryInspectionSubjectNotFoundError,
  lookupDisplayNames,
  memoryInspectionProvenance,
  type MemoryInspectionContextReadPort,
} from './AtomicUnitMemoryInspectionService'

const tenantId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const objectId = '40000000-0000-4000-8000-000000000001'
const objectRefId = '50000000-0000-4000-8000-000000000001'

function head(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    head_key_hash: 'ab'.repeat(32),
    head_version: 3,
    label_key: 'contact.role',
    label_major_version: 1,
    cardinality_key: 'contact.role',
    exposure_state: 'active',
    updated_at: '2026-08-30T10:00:00.000Z',
    ...overrides,
  }
}

function assertion(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    unit_id: '60000000-0000-4000-8000-000000000001',
    unit_type: 'fact',
    label_key: 'contact.role',
    label_schema_version: 1,
    value_type: 'text',
    value: 'Head of Product',
    value_object_ref: undefined,
    qualifier_schema_version: 1,
    qualifiers: {},
    observed_at: '2026-08-29T16:00:00.000Z',
    assessment: {
      assessment_id: '70000000-0000-4000-8000-000000000001',
      support_state: 'supported',
      confirmation_state: 'unreviewed',
      authority_class: 'stated_by_subject',
      confidence_kind: 'calibrated',
      limitations: [],
      assessed_at: '2026-08-29T16:00:01.000Z',
    },
    lineage: {
      semantic_fingerprint: 'cd'.repeat(32),
      canonical_meaning_hash: 'ef'.repeat(32),
      source_set_hash: '01'.repeat(32),
      evidence_set_hash: '02'.repeat(32),
      origin_kind: 'email_extraction',
      origin_ref: 'email_thread:80000000-0000-4000-8000-000000000001',
      creation_operation_id: '90000000-0000-4000-8000-000000000001',
      sources: [
        {
          object_ref_id: '50000000-0000-4000-8000-000000000009',
          object_type: 'email_thread',
          object_id: '80000000-0000-4000-8000-000000000001',
          role: 'derivation',
          source_version: '1',
          source_hash: '03'.repeat(32),
          address_hash: '04'.repeat(32),
          observed_at: '2026-08-29T15:59:00.000Z',
        },
      ],
      evidence_refs: [
        {
          object_ref_id: '50000000-0000-4000-8000-000000000009',
          object_type: 'email_thread',
          object_id: '80000000-0000-4000-8000-000000000001',
          role: 'evidence',
          source_version: '1',
          source_hash: '03'.repeat(32),
          address_hash: '04'.repeat(32),
          observed_at: '2026-08-29T15:59:00.000Z',
          locator_type: 'message_id',
          visibility_scope: 'tenant',
          trust_tier: 'first_party',
        },
      ],
    },
    ...overrides,
  }
}

function contextResponse(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    schema: 'sara.atomic-context-result.v1',
    status: 'success',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'contact', object_id: objectId }],
    units: [{ head: head(), assertion: assertion() }],
    contradictions: [],
    coverage: {
      status: 'complete',
      scanned_head_count: 1,
      returned_head_count: 1,
      current_unit_count: 1,
      contradiction_count: 0,
      evidence_ref_count: 1,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: '2026-08-30T10:00:00.000Z',
      oldest_source_observed_at: '2026-08-29T15:59:00.000Z',
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 0,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 0,
    },
    omitted_count: 0,
    continuation_ref: null,
    limitations: [],
    ...overrides,
  } as unknown as AtomicContextResponse
}

function service(read: MemoryInspectionContextReadPort, resolveTo: string | null = objectRefId) {
  // The subject admission SQL is real production behavior; the unit fixture admits only
  // its exact test subject. All statement values still come from the AU4 double below.
  const executor = {
    transformQuery: (node: unknown) => node,
    compileQuery: () => ({ sql: 'unit admission', parameters: [] }),
    executeQuery: async () => ({ rows: [{ id: objectRefId, trashed: false }] }),
  }
  const query = { innerJoin: () => query, select: () => query, where: () => query,
    execute: async () => [{ id: 'owner-message', role: 'user' }, { id: 'sara-message', role: 'assistant' }] }
  return new AtomicUnitMemoryInspectionService({
    db: { getExecutor: () => executor, selectFrom: () => query } as unknown as Kysely<Database>,
    contextRead: read,
    subjects: {
      resolve: async () =>
        resolveTo ? { object_ref_id: resolveTo, display_name: 'Nora Sonntag' } : null,
    },
  })
}

describe('lookupDisplayNames', () => {
  it.each([
    ['contact', 'contact'],
    ['company', 'company'],
    ['initiative', 'initiative'],
    ['chat_thread', 'chat_threads'],
    ['email_thread', 'email_thread'],
  ] as const)('binds one UUID array and returns text keys for %s', async (objectType, table) => {
    const ids = [objectId, objectRefId]
    const query = vi.fn(async () => ({
      rows: [{ id: objectId, name: 'Display name' }, { id: objectRefId, name: null }],
    }))
    const pool = {
      connect: async () => ({ query, release: () => undefined }),
      end: async () => undefined,
    }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) })

    expect(await lookupDisplayNames(db, tenantId, objectType, ids)).toEqual(
      new Map([[objectId, 'Display name']])
    )
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        `FROM public.${table}\n          WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[])`
      ),
      [tenantId, ids]
    )
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SELECT id::text AS id'), [tenantId, ids])
  })

  it('skips empty lookups and preserves strict and non-strict failure handling', async () => {
    const failure = new Error('Name lookup failed')
    const connect = vi.fn(async () => {
      throw failure
    })
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: { connect } as never }) })

    expect(await lookupDisplayNames(db, tenantId, 'contact', [], true)).toEqual(new Map())
    expect(connect).not.toHaveBeenCalled()
    expect(await lookupDisplayNames(db, tenantId, 'contact', [objectId])).toEqual(new Map())
    await expect(lookupDisplayNames(db, tenantId, 'contact', [objectId], true)).rejects.toBe(failure)
  })
})

describe('AtomicUnitMemoryInspectionService.readObjectUnits', () => {
  it('Excludes scratchpad notes from inspection aggregates and details, retaining other thread units and pagination', async () => {
    const statements: string[] = []
    const pool = {
      connect: async () => ({
        query: async (statement: string) => {
          statements.push(statement)
          if (statement.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] }
          if (statement.includes('WITH hu AS MATERIALIZED')) {
            // Both aggregate paths must filter before expanding subject links or counting heads.
            expect(statement.split('), subjects AS (')[0]).toContain("au.label_key <> 'sara.chat_note'")
            if (statement.includes('SELECT o.object_type,')) {
              return { rows: [{ object_type: 'chat_thread', object_count: 1, unit_count: 1, latest_observed_at: null }] }
            }
            return { rows: [{ object_id: objectId, object_ref_id: objectRefId, unit_count: 1,
              latest_observed_at: new Date('2026-11-16T08:00:00Z'), label_keys: ['chat.source_fact'] }] }
          }
          if (statement.includes('title AS name')) return { rows: [{ id: objectId, name: 'TEST S7' }] }
          return { rows: [{ id: objectRefId, trashed: false }] }
        },
        release: () => undefined,
      }),
      end: async () => undefined,
    }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) })
    const note = assertion({ label_key: 'sara.chat_note', unit_type: 'observation' })
    const fact = assertion({ label_key: 'chat.source_fact', unit_id: '60000000-0000-4000-8000-000000000002' })
    const context = contextResponse({
      units: [{ head: head(), assertion: note }, { head: head(), assertion: fact }],
      contradictions: [{ head: head(), contradiction_group_id: 'TEST-S7', assertions: [note] }],
      omitted_count: 3,
      coverage: { ...contextResponse().coverage, continuation_available: true },
      continuation_ref: 'aa'.repeat(32),
    })
    const inspection = new AtomicUnitMemoryInspectionService({ db,
      contextRead: { execute: async () => ({ context }) },
      subjects: { resolve: async () => ({ object_ref_id: objectRefId, display_name: 'TEST S7' }) },
    })
    try {
      const overview = await inspection.overview({ tenantId, userId })
      expect(overview.find(row => row.object_type === 'chat_thread')).toMatchObject({ object_count: 1, unit_count: 1 })
      const objects = await inspection.listObjects({ tenantId, userId, objectType: 'chat_thread', limit: 100, offset: 0 })
      expect(objects.total).toBe(1)
      expect(objects.objects).toMatchObject([{ object_id: objectId, unit_count: 1, label_keys: ['chat.source_fact'] }])
      expect(statements.filter(statement => statement.includes('WITH hu AS MATERIALIZED'))).toHaveLength(2)
      const detail = await inspection.readObjectUnits({ tenantId, userId, objectType: 'chat_thread', objectId, limit: 100 })
      expect(detail.units).toMatchObject([{ unit_id: fact.unit_id, label_key: 'chat.source_fact' }])
      expect(detail.units).toHaveLength(1)
      expect(detail.omitted_count).toBe(5)
      expect(detail.continuation_ref).toBe('aa'.repeat(32))
      expect(context.units).toHaveLength(2)
    } finally {
      await db.destroy()
    }
  })

  it('maps current units and flags the wiki-excluded labels instead of hiding them', async () => {
    const context = contextResponse({
      units: [
        { head: head(), assertion: assertion() },
        {
          head: head({ label_key: 'chat.pending_action' }),
          assertion: assertion({
            unit_id: '60000000-0000-4000-8000-000000000002',
            label_key: 'chat.pending_action',
            unit_type: 'next_action',
            value: 'Send website feedback by Friday',
          }),
        },
      ],
    })
    const calls: unknown[] = []
    const result = await service({
      execute: async (input) => {
        calls.push(input)
        return { context }
      },
    }).readObjectUnits({ tenantId, userId, objectType: 'contact', objectId, limit: 100 })

    expect(calls).toEqual([
      {
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: objectRefId,
        profile: 'current',
        limit: 100,
        after: undefined,
      },
    ])
    expect(result.subject).toEqual({
      object_type: 'contact',
      object_id: objectId,
      object_ref_id: objectRefId,
      display_name: 'Nora Sonntag',
      wiki_available: true,
    })
    expect(result.units).toHaveLength(2)
    expect(result.units[0]).toMatchObject({
      unit_id: '60000000-0000-4000-8000-000000000001',
      label_key: 'contact.role',
      value: 'Head of Product',
      support_state: 'supported',
      confirmation_state: 'unreviewed',
      origin_kind: 'email_extraction',
      contested: false,
      excluded_from_wiki: false,
    })
    expect(result.units[0].evidence).toEqual([
      {
        object_type: 'email_thread',
        object_id: '80000000-0000-4000-8000-000000000001',
        locator_type: 'message_id',
        trust_tier: 'first_party',
        observed_at: '2026-08-29T15:59:00.000Z',
      },
    ])
    expect(result.units[1]).toMatchObject({
      label_key: 'chat.pending_action',
      excluded_from_wiki: true,
    })
    expect(result.excluded_count).toBe(1)
    expect(result.freshness_state).toBe('current')
    expect(result.continuation_ref).toBeNull()
  })

  it('flattens contradiction groups as contested units, like the wiki assembler', async () => {
    const context = contextResponse({
      units: [],
      contradictions: [
        {
          contradiction_group_id: 'a0000000-0000-4000-8000-000000000001',
          head: head({ exposure_state: 'contested' }),
          assertions: [
            assertion({ value: 'Vendor review is in progress' }),
            assertion({
              unit_id: '60000000-0000-4000-8000-000000000003',
              value: 'Vendor review is blocked',
            }),
          ],
          omitted_assertion_count: 0,
        },
      ],
    })
    const result = await service({ execute: async () => ({ context }) }).readObjectUnits({
      tenantId,
      userId,
      objectType: 'email_thread',
      objectId,
      limit: 50,
    })

    expect(result.units).toHaveLength(2)
    expect(result.units.every((unit) => unit.contested)).toBe(true)
    expect(
      result.units.every(
        (unit) => unit.contradiction_group_id === 'a0000000-0000-4000-8000-000000000001'
      )
    ).toBe(true)
    expect(result.subject.wiki_available).toBe(false)
  })

  it('reads the unit page of a v2 result from its current block', async () => {
    const v1 = contextResponse()
    const v2 = {
      ...(v1 as unknown as Record<string, unknown>),
      schema: 'sara.atomic-context-result.v2',
      current: { units: (v1 as unknown as { units: unknown[] }).units, contradictions: [] },
      units: undefined,
      contradictions: undefined,
    } as unknown as AtomicContextResponse
    const result = await service({ execute: async () => ({ context: v2 }) }).readObjectUnits({
      tenantId,
      userId,
      objectType: 'contact',
      objectId,
      limit: 100,
    })
    expect(result.units).toHaveLength(1)
  })

  it('1.74 link marks a parked statement assigned without rewriting its qualifiers', async () => {
    const qualifiers = {schema_id:'statement.v1',schema_version:1,fields:{
      subject_unresolved:{kind:'contact',name:'Synthetic person',candidate_count:2},
    }}
    const v1 = contextResponse({units:[{head:head(),assertion:assertion({qualifiers})}]})
    const v2 = {...v1,schema:'sara.atomic-context-result.v2',
      current:{units:v1.units,contradictions:[]},
      relations:{entries:[{relation_class:'object_link',unit_id:v1.units[0]!.assertion.unit_id,
        related_object_ref_id:objectRefId,reason_code:'about:merge',observed_at:'2026-11-02T10:01:00Z'}]},
    } as unknown as AtomicContextResponse
    const result = await service({execute:async()=>({context:v2})}).readObjectUnits({
      tenantId,userId,objectType:'contact',objectId,limit:100,
    })
    expect(result.units[0]).toMatchObject({subject_assignment:{at:'2026-11-02T10:01:00Z',origin:'merge'}})
    expect(result.units[0]?.qualifiers).toEqual(qualifiers)
  })
  it('surfaces a continuation ref only while the read says one is available', async () => {
    const context = contextResponse({
      coverage: {
        ...(contextResponse() as unknown as { coverage: Record<string, unknown> }).coverage,
        continuation_available: true,
      },
      continuation_ref: 'aa'.repeat(32),
    })
    const result = await service({ execute: async () => ({ context }) }).readObjectUnits({
      tenantId,
      userId,
      objectType: 'contact',
      objectId,
      limit: 100,
    })
    expect(result.continuation_ref).toBe('aa'.repeat(32))
  })

  it('reports an unknown subject and an unreadable context as typed not-found errors', async () => {
    await expect(
      service({ execute: async () => ({ context: contextResponse() }) }, null).readObjectUnits({
        tenantId,
        userId,
        objectType: 'contact',
        objectId,
        limit: 100,
      })
    ).rejects.toBeInstanceOf(MemoryInspectionSubjectNotFoundError)

    await expect(
      service({ execute: async () => ({ context: undefined }) }).readObjectUnits({
        tenantId,
        userId,
        objectType: 'contact',
        objectId,
        limit: 100,
      })
    ).rejects.toMatchObject({ reason: 'SUBJECT_NOT_READABLE' })
  })

  it('rejects another user subject before the AU4 read', async () => {
    let contextReadCalled = false
    await expect(
      service({
        execute: async () => {
          contextReadCalled = true
          return { context: contextResponse() }
        },
      }).readObjectUnits({
        tenantId,
        userId,
        objectType: 'user',
        objectId: '10000000-0000-4000-8000-000000000099',
        limit: 100,
      })
    ).rejects.toMatchObject({ reason: 'SUBJECT_NOT_READABLE' })
    expect(contextReadCalled).toBe(false)
  })

  it('rejects another tenant subject before the AU4 read', async () => {
    let contextReadCalled = false
    await expect(
      service({
        execute: async () => {
          contextReadCalled = true
          return { context: contextResponse() }
        },
      }).readObjectUnits({
        tenantId,
        userId,
        objectType: 'tenant',
        objectId: '10000000-0000-4000-8000-000000000099',
        limit: 100,
      })
    ).rejects.toMatchObject({ reason: 'SUBJECT_NOT_READABLE' })
    expect(contextReadCalled).toBe(false)
  })
})

describe('memory inspection contract mirrors', () => {
  it('projects legacy source and form without rewriting historical assertions', () => {
    const mail = assertion({ label_key: 'email.source_fact' }) as never
    const before = JSON.stringify(mail)
    expect(memoryInspectionProvenance(mail)).toEqual({ source: 'mail', form: 'summarized', origin: 'mail_pipeline' })
    expect(JSON.stringify(mail)).toBe(before)
    expect(memoryInspectionProvenance(assertion({ label_key: 'sara.working_note' }) as never))
      .toEqual({ source: 'sara', form: 'inferred', origin: null })
    expect(memoryInspectionProvenance(assertion({ label_key: 'chat.source_fact', label_schema_version: 2 }) as never).form)
      .toBe('literal')
  })

  it.each(['task', 'company', 'contact', 'calendar_event', 'initiative'])(
    'derives record provenance from %s evidence and retains its object type', objectType => {
      const base = assertion()
      const record = assertion({ lineage: { ...base.lineage, sources: [], evidence_refs: [
        { ...base.lineage.evidence_refs[0], object_type: objectType },
      ] } }) as never
      const before = JSON.stringify(record)
      expect(memoryInspectionProvenance(record)).toEqual({ source: 'record', object_type: objectType, form: null, origin: null })
      expect(JSON.stringify(record)).toBe(before)
    }
  )

  it.each(['asset_version', 'prepared_document_page', 'document'])(
    'derives document_pipeline from existing DAM %s evidence without writing provenance', objectType => {
      const base = assertion()
      const document = assertion({ label_key: 'document.signature_state', lineage: { ...base.lineage,
        sources: [], evidence_refs: [{ ...base.lineage.evidence_refs[0], object_type: objectType }] } }) as never
      const before = JSON.stringify(document)
      expect(memoryInspectionProvenance(document)).toEqual({ source: 'document', form: null, origin: 'document_pipeline' })
      expect(JSON.stringify(document)).toBe(before)
    }
  )

  it('prefers recorded provenance and distinguishes owner from assistant source roles', () => {
    const base = assertion()
    const chat = (id: string, provenance?: object) => assertion({ label_key: 'chat.source_fact',
      label_schema_version: 3, lineage: { ...base.lineage, sources: [], evidence_refs: [
        { ...base.lineage.evidence_refs[0], object_type: 'chat_message', object_id: id,
          ...(provenance ? { provenance } : {}) },
      ] } }) as never
    const roles = new Map([['owner-message', 'user'], ['sara-message', 'assistant']])
    expect(memoryInspectionProvenance(chat('owner-message'), roles).source).toBe('owner')
    expect(memoryInspectionProvenance(chat('sara-message'), roles).source).toBe('sara')
    expect(memoryInspectionProvenance(chat('missing'), roles).source).toBeNull()
    const recorded = { source: 'owner', form: 'summarized', origin: 'chat' }
    expect(memoryInspectionProvenance(chat('owner-message', recorded), roles)).toEqual(recorded)
  })

  it('exposes provenance and the distinct working method kind through the existing object read', async () => {
    const base = assertion()
    const provenance = { source: 'owner', form: 'summarized', origin: 'chat' }
    const context = contextResponse({ units: [
      { head: head(), assertion: assertion({ label_key: 'chat.source_fact', label_schema_version: 3,
        lineage: { ...base.lineage, evidence_refs: [{ ...base.lineage.evidence_refs[0], provenance }] } }) },
      { head: head(), assertion: assertion({ label_key: 'sara.working_note' }) },
    ] })
    const result = await service({ execute: async () => ({ context }) }).readObjectUnits({
      tenantId, userId, objectType: 'contact', objectId, limit: 100,
    })
    expect(result.units[0].provenance).toEqual(provenance)
    expect(result.units[0].evidence[0].provenance).toEqual(provenance)
    expect(result.units[1]).toMatchObject({ kind: 'working_method',
      provenance: { source: 'sara', form: 'inferred', origin: null } })
  })

  it('keeps the wiki-excluded label mirror identical to the canonical wiki list', () => {
    // The production module may not import services/semantic-memory (frozen consumer
    // allowlist); this test is the drift guard for its exact-id mirror.
    expect([...MEMORY_INSPECTION_WIKI_EXCLUDED_LABELS]).toEqual([...OBJECT_WIKI_EXCLUDED_LABELS])
  })

  it('covers every subject type the owner asked to browse', () => {
    expect([...MEMORY_INSPECTION_OBJECT_TYPES].sort()).toEqual(
      ['chat_thread', 'company', 'contact', 'email_thread', 'initiative', 'tenant', 'user'].sort()
    )
  })
})


describe('1.76 overview pool protection', () => {
  function poolHarness(acquired = true) {
    const statements: string[] = []
    let releaseCompute!: () => void
    const gate = new Promise<void>(resolve => { releaseCompute = resolve })
    let failure: Error | undefined
    let connections = 0, releases = 0
    const pool = {
      connect: async () => {
        connections += 1
        return {
          query: async (statement: string) => {
            statements.push(statement)
            if (statement.includes('pg_try_advisory_lock')) return { rows: [{ acquired }] }
            if (statement.includes('SELECT o.object_type,')) {
              await gate
              if (failure) throw failure
              return { rows: [{ object_type: 'contact', object_count: 2, unit_count: 3, latest_observed_at: null }] }
            }
            return { rows: [] }
          },
          release: () => { releases += 1 },
        }
      },
      end: async () => undefined,
    }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) })
    const make = () => new AtomicUnitMemoryInspectionService({ db,
      contextRead: { execute: async () => ({ context: undefined }) } })
    return { db, make, statements, releaseCompute, fail: (error: Error) => { failure = error },
      counts: () => ({ connections, releases }) }
  }

  it('coalesces twenty callers across instances before pool checkout and unlocks after commit', async () => {
    const h = poolHarness()
    const calls = Array.from({ length: 20 }, () => h.make().overview({ tenantId, userId }))
    h.releaseCompute()
    const rows = await Promise.all(calls)
    expect(rows.every(row => row === rows[0])).toBe(true)
    expect(rows[0].find(row => row.object_type === 'contact')).toMatchObject({ object_count: 2, unit_count: 3 })
    expect(h.counts()).toEqual({ connections: 1, releases: 1 })
    expect(h.statements.filter(q => q.includes('SELECT o.object_type,'))).toHaveLength(1)
    expect(h.statements).toContain("SET LOCAL statement_timeout = '5s'")
    expect(h.statements).toContain("SET LOCAL lock_timeout = '1s'")
    expect(h.statements.indexOf('commit')).toBeLessThan(h.statements.findIndex(q => q.includes('pg_advisory_unlock')))
    await h.db.destroy()
  })

  it('rolls back a cancelled statement, unlocks and releases before a retry can recompute', async () => {
    const h = poolHarness()
    const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    h.fail(cancelled)
    h.releaseCompute()
    await expect(h.make().overview({ tenantId, userId })).rejects.toBe(cancelled)
    expect(h.statements.indexOf('rollback')).toBeLessThan(h.statements.findIndex(q => q.includes('pg_advisory_unlock')))
    expect(h.counts()).toEqual({ connections: 1, releases: 1 })
    await expect(h.make().overview({ tenantId, userId })).rejects.toBe(cancelled)
    expect(h.counts()).toEqual({ connections: 2, releases: 2 })
    await h.db.destroy()
  })

  it('never computes or unlocks another process flight when its advisory lock is held', async () => {
    const h = poolHarness(false)
    await expect(h.make().overview({ tenantId, userId })).rejects.toThrow('already running')
    expect(h.statements.some(q => q.includes('SELECT o.object_type,'))).toBe(false)
    expect(h.statements.some(q => q.includes('pg_advisory_unlock'))).toBe(false)
    expect(h.counts()).toEqual({ connections: 1, releases: 1 })
    await h.db.destroy()
  })
})


describe('1.76 saved overview first', () => {
  function savedService(saved: unknown[]) {
    const compiler = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: {} as never }),
    }).getExecutor()
    const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const db = {
      getExecutor: () => ({
        transformQuery: compiler.transformQuery.bind(compiler),
        compileQuery: compiler.compileQuery.bind(compiler),
        executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
          queries.push(query)
          return { rows: saved }
        },
      }),
    } as unknown as Kysely<Database>
    const inspection = new AtomicUnitMemoryInspectionService({
      db,
      contextRead: { execute: async () => ({ context: undefined }) },
    })
    const refresh = vi.fn(() => new Promise(() => undefined))
    // The bounded SQL path is tested above; this test deliberately never lets refresh settle.
    Object.assign(inspection, { runOverview: refresh })
    return { inspection, refresh, queries }
  }

  it('returns all seven zero rows immediately on first use without awaiting computation', async () => {
    const h = savedService([])
    const result = await h.inspection.cachedOverview({ tenantId, userId })
    expect(result).toMatchObject({ stale: true, computed_at: null })
    expect(result.object_types.map((row) => row.object_type)).toEqual([
      ...MEMORY_INSPECTION_OBJECT_TYPES,
    ])
    expect(result.object_types.every((row) => row.object_count === 0 && row.unit_count === 0)).toBe(
      true
    )
    expect(h.refresh).toHaveBeenCalledWith({ tenantId, userId }, true)
    expect(h.queries).toHaveLength(1)
    expect(h.queries[0].parameters).toEqual([tenantId, userId])
  })

  it('reads the fresh actor snapshot without starting recomputation', async () => {
    const computed = new Date()
    const rows = [{ object_type: 'contact', object_count: 4, unit_count: 8 }]
    const h = savedService([{ object_types: rows, computed_at: computed }])
    expect(await h.inspection.cachedOverview({ tenantId, userId })).toEqual({
      object_types: rows,
      stale: false,
      computed_at: computed.toISOString(),
    })
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('refreshes a recently computed snapshot when its source transaction committed a dirty mark', async () => {
    const computed = new Date()
    const rows = [{ object_type: 'contact', object_count: 4, unit_count: 8 }]
    const h = savedService([{ object_types: rows, computed_at: computed, dirty: true }])
    expect(await h.inspection.cachedOverview({ tenantId, userId })).toEqual({
      object_types: rows,
      stale: true,
      computed_at: computed.toISOString(),
    })
    expect(h.refresh).toHaveBeenCalledWith({ tenantId, userId }, true)
    expect(h.queries[0].sql).toContain('public.memory_inspection_overview_dirty')
  })

  it.each([new Date(Date.now() - 61_000), null])(
    'preserves saved counts while an aged or invalidated snapshot refreshes (%s)',
    async (computed) => {
      const rows = [{ object_type: 'contact', object_count: 4, unit_count: 8 }]
      const h = savedService([{ object_types: rows, computed_at: computed }])
      expect(await h.inspection.cachedOverview({ tenantId, userId })).toEqual({
        object_types: rows,
        stale: true,
        computed_at: computed?.toISOString() ?? null,
      })
      expect(h.refresh).toHaveBeenCalledOnce()
    }
  )
})

describe('Saved object lists', () => {
  const input = { tenantId, userId, objectType: 'contact' as const, limit: 2, offset: 1 }
  const objects = Array.from({ length: 4 }, (_, index) => ({
    object_type: 'contact' as const,
    object_id: `40000000-0000-4000-8000-00000000000${index}`,
    object_ref_id: `50000000-0000-4000-8000-00000000000${index}`,
    display_name: `TEST contact ${index}`,
    unit_count: index + 1,
    latest_observed_at: '2026-11-16T08:00:00.000Z',
    label_keys: ['contact.role'],
  }))

  function harness(options: {
    computedAt?: Date | null
    missing?: boolean
    acquired?: boolean
    failure?: Error
  } = {}) {
    const statements: Array<{ sql: string; parameters: readonly unknown[] }> = []
    let releaseCompute!: () => void
    const gate = new Promise<void>(resolve => { releaseCompute = resolve })
    let started!: () => void
    const computing = new Promise<void>(resolve => { started = resolve })
    let connections = 0, releases = 0
    const pool = {
      connect: async () => {
        connections += 1
        return {
          query: async (statement: string, parameters: readonly unknown[] = []) => {
            statements.push({ sql: statement, parameters })
            if (statement.includes('SELECT cache.total')) {
              return { rows: options.missing ? [] : [{
                objects: objects.slice(Number(parameters[1]), Number(parameters[1]) + Number(parameters[0])),
                total: objects.length,
                computed_at: options.computedAt ?? null,
              }] }
            }
            if (statement.includes('pg_try_advisory_lock')) {
              return { rows: [{ acquired: options.acquired ?? true }] }
            }
            if (statement.includes('SELECT xmin::text')) return { rows: [{ revision: '7' }] }
            if (statement.includes('AS unit_count')) {
              started()
              await gate
              if (options.failure) throw options.failure
              return { rows: objects.map(row => ({ ...row,
                latest_observed_at: new Date(row.latest_observed_at),
              })) }
            }
            if (statement.includes('FROM public.contact') && statement.includes('AS name')) {
              return { rows: objects.map(row => ({ id: row.object_id, name: row.display_name })) }
            }
            return { rows: [] }
          },
          release: () => { releases += 1 },
        }
      },
      end: async () => undefined,
    }
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) })
    const make = () => new AtomicUnitMemoryInspectionService({ db,
      contextRead: { execute: async () => ({ context: undefined }) } })
    // Join the actual private flight only to await cleanup deterministically; callers use cachedObjects.
    const refresh = (inspection: AtomicUnitMemoryInspectionService, scope = input) =>
      (inspection as unknown as { runObjects: (scope: typeof input) => Promise<unknown> }).runObjects(scope)
    return { db, make, refresh, statements, computing, releaseCompute,
      counts: () => ({ connections, releases }) }
  }

  it('checks private chat access before serving cached counts and object metadata', async () => {
    const h = harness({ computedAt: new Date() })
    const inspection = h.make()
    Object.assign(inspection, { runOverview: async () => [] })
    await inspection.cachedObjects(input)
    await inspection.cachedOverview({ tenantId, userId })
    expect(h.statements).toHaveLength(2)
    for (const statement of h.statements) {
      expect(statement.sql).toContain('public.chat_threads')
      expect(statement.sql).toContain('cache.user_id')
      expect(statement.sql).toContain("visibility = 'tenant'")
    }
    await h.db.destroy()
  })

  it('batches only source references of candidate units and rechecks message rights on cache hits', async () => {
    const h = harness({ computedAt: new Date() })
    const inspection = h.make()
    h.releaseCompute()
    await inspection.listObjects(input)
    const sourceReads = h.statements.filter(q => q.sql.includes('public.chat_threads'))
    expect(sourceReads).toHaveLength(1)
    expect(sourceReads[0].sql).toContain('public.atomic_unit_head')
    expect(sourceReads[0].sql).toContain('public.atomic_unit_derivation_source')
    expect(sourceReads[0].sql).toContain('public.atomic_unit_evidence')
    expect(sourceReads[0].parameters).toContain('contact')
    await inspection.cachedObjects(input)
    for (const statement of [sourceReads[0], h.statements.at(-1)!]) {
      expect(statement.sql).toContain('NOT ref.no_ai_usage')
      expect(statement.sql).toContain('ref.deleted_at IS NULL')
      expect(statement.sql).toContain('message.deleted_at IS NULL')
      expect(statement.sql).toContain('message.ai_context_enabled')
    }
    await h.db.destroy()
  })

  it('returns a fresh saved page and full total using only the scoped cache read', async () => {
    const computedAt = new Date()
    const h = harness({ computedAt })
    expect(await h.make().cachedObjects(input)).toEqual({
      objects: objects.slice(1, 3), total: 4, limit: 2, offset: 1,
      stale: false, computed_at: computedAt.toISOString(),
    })
    expect(h.statements).toHaveLength(1)
    expect(h.statements[0].sql).toContain('jsonb_array_elements(cache.objects) WITH ORDINALITY')
    expect(h.statements[0].sql).toContain('jsonb_agg(page.object ORDER BY page.ordinality)')
    expect(h.statements[0].parameters).toEqual([2, 1, tenantId, userId, 'contact'])
    expect(h.counts()).toEqual({ connections: 1, releases: 1 })
    await h.db.destroy()
  })

  it.each([null, new Date(Date.now() - 61_000)])(
    'answers ten concurrent callers before computation finishes and persists the complete list (%s)',
    async computedAt => {
      const h = harness({ computedAt })
      const inspection = h.make()
      const pages = await Promise.all(Array.from({ length: 10 }, () => h.make().cachedObjects(input)))
      expect(pages.every(page => page.stale && page.total === 4 && page.objects.length === 2)).toBe(true)
      await h.computing
      const flight = h.refresh(inspection)
      const aggregates = h.statements.filter(q => q.sql.includes('AS unit_count'))
      expect(aggregates).toHaveLength(1)
      h.releaseCompute()
      await flight
      const updates = h.statements.filter(q => q.sql.includes('UPDATE public.memory_inspection_object_cache'))
      expect(updates).toHaveLength(1)
      expect(JSON.parse(String(updates[0].parameters[0]))).toEqual(objects)
      expect(updates[0].parameters[1]).toBe(4)
      expect(updates[0].sql).toContain('xmin::text =')
      const aggregate = aggregates[0].sql
      expect(aggregate).not.toMatch(/\bLIMIT\b|\bOFFSET\b|count\(DISTINCT o.id\)/)
      expect(h.statements.map(q => q.sql)).toContain("SET LOCAL statement_timeout = '5s'")
      expect(h.statements.map(q => q.sql)).toContain("SET LOCAL lock_timeout = '1s'")
      expect(h.statements.find(q => q.sql.includes('pg_try_advisory_lock'))?.parameters)
        .toEqual([`${tenantId}:${userId}:contact`])
      expect(h.statements.map(q => q.sql).lastIndexOf('commit')).toBeLessThan(
        h.statements.findIndex(q => q.sql.includes('pg_advisory_unlock')))
      expect(h.counts().connections).toBe(h.counts().releases)
      await h.db.destroy()
    }
  )

  it('returns an explicit empty stale first page without waiting for its initial computation', async () => {
    const h = harness({ missing: true })
    const inspection = h.make()
    expect(await inspection.cachedObjects(input)).toEqual({
      objects: [], total: 0, limit: 2, offset: 1, stale: true, computed_at: null,
    })
    await h.computing
    const flight = h.refresh(inspection)
    h.releaseCompute()
    await flight
    await h.db.destroy()
  })

  it('keeps the old saved page on statement cancellation, rolls back, unlocks and permits retry', async () => {
    const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    const h = harness({ failure: cancelled })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const inspection = h.make()
      const old = await inspection.cachedObjects(input)
      await h.computing
      const flight = h.refresh(inspection)
      h.releaseCompute()
      await expect(flight).rejects.toBe(cancelled)
      expect(old).toMatchObject({ objects: objects.slice(1, 3), total: 4, stale: true })
      expect(h.statements.some(q => q.sql.includes('UPDATE public.memory_inspection_object_cache'))).toBe(false)
      expect(h.statements.findIndex(q => q.sql === 'rollback')).toBeLessThan(
        h.statements.findIndex(q => q.sql.includes('pg_advisory_unlock')))
      expect(h.counts().connections).toBe(h.counts().releases)
      expect(await inspection.cachedObjects(input)).toEqual(old)
      await expect(h.refresh(inspection)).rejects.toBe(cancelled)
      expect(h.statements.filter(q => q.sql.includes('AS unit_count'))).toHaveLength(2)
      expect(log).toHaveBeenCalledWith('[Memory inspection] Background object list refresh failed', cancelled)
    } finally {
      log.mockRestore()
      await h.db.destroy()
    }
  })

  it('does not compute or unlock another process flight when the advisory lock is held', async () => {
    const h = harness({ acquired: false })
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(h.refresh(h.make())).rejects.toThrow('already running')
      expect(h.statements.some(q => q.sql.includes('AS unit_count'))).toBe(false)
      expect(h.statements.some(q => q.sql.includes('pg_advisory_unlock'))).toBe(false)
      expect(h.counts()).toEqual({ connections: 1, releases: 1 })
    } finally {
      log.mockRestore()
      await h.db.destroy()
    }
  })

  it('aggregates only matched contact units before slicing the full list', async () => {
    const h = harness()
    const response = h.make().listObjects(input)
    h.releaseCompute()
    expect(await response).toEqual({ total: 4, limit: 2, offset: 1, objects: objects.slice(1, 3) })
    const aggregates = h.statements.filter(q => q.sql.includes('AS unit_count'))
    expect(aggregates).toHaveLength(1)
    const { sql: aggregate, parameters } = aggregates[0]
    const eligible = aggregate.split('), hu AS MATERIALIZED')[0]
    expect(eligible).toContain('WITH eligible AS MATERIALIZED')
    expect(eligible).toContain("o.object_type = 'contact' AND NOT o.no_ai_usage")
    expect(eligible).toContain('o.deleted_at IS NULL')
    expect(eligible).toContain('public.contact_source_link')
    expect(eligible).not.toContain('contact_source.deleted_at')
    expect(aggregate).toContain('eligible.id = au.subject_object_ref_id')
    expect(aggregate).toContain('object_link.role IN ($5, $6, $7, $8)')
    expect(aggregate).toContain('eligible.id = object_link.object_ref_id')
    expect(aggregate).toContain("personal_subject.object_type = 'user' AND personal_subject.object_id <> $9::uuid")
    expect(parameters).toEqual([tenantId, null, null, tenantId, 'about', 'company', 'project', 'author', userId])
    expect(aggregate).toContain('count(DISTINCT unit_id)')
    expect(aggregate).toContain('ORDER BY max(observed_at) DESC, matched.object_ref_id DESC')
    await h.db.destroy()
  })
})
