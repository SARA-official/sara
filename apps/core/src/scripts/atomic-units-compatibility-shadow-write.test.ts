import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitCompatibilityProjectionService } from '../services/atomic-units/AtomicUnitCompatibilityProjectionService'
import type { AtomicUnitProjectionWriterControl } from '../services/atomic-units/AtomicUnitProjectionContracts'
import {
  ATOMIC_UNIT_PROJECTION_WRITER_STAGES,
  ATOMIC_UNIT_STAGE_ADMIN_URL_ENV,
  buildCompatibilityProjectionRequest,
  isAllowedWriterStageTransition,
  LOCK_HEAD_COUNT_NOT_MEASURED,
  parseCompatibilityShadowWriteArgs,
  parseStageTransitionArgs,
  readLockedHeadCount,
  runCompatibilityShadowWrite,
  runWriterStageTransition,
  WRITER_CONTROL_STAGE_TRANSITION_SQL,
  type CompatibilityShadowWriteContext,
  type StageTransitionArgs,
  type WriterControlStageRow,
} from './atomic-units-compatibility-shadow-write'

const tenantId = '00000000-0000-4000-8000-000000000001'
const contactId = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const objectRefId = '99999999-9999-4999-8999-999999999999'

function control(
  stage: AtomicUnitProjectionWriterControl['stage']
): AtomicUnitProjectionWriterControl {
  return {
    objectFamily: 'contact',
    capabilityId: 'atomic-units.compatibility.contact',
    capabilityVersion: '1.0.0',
    stage,
    decisionId: '44444444-4444-4444-8444-444444444444',
    decisionRevision: 'legacy-baseline-1',
    controlVersion: 1,
  }
}

function context(
  stage: AtomicUnitProjectionWriterControl['stage'] = 'shadow',
  visibleUnitHeads = 12,
  lockedUnitHeads: CompatibilityShadowWriteContext['lockedUnitHeads'] = {
    measured: true,
    count: visibleUnitHeads,
  }
): CompatibilityShadowWriteContext {
  return {
    objectRefId,
    control: control(stage),
    visibleUnitHeads,
    lockedUnitHeads,
    wikiHead: { projectionId: '88888888-8888-4888-8888-888888888888', unitCount: 30 },
  }
}

const args = parseCompatibilityShadowWriteArgs([
  'node',
  'script',
  '--tenant',
  tenantId,
  '--contact-id',
  contactId,
  '--title',
  'Contact rollup',
])

const projection = new AtomicUnitCompatibilityProjectionService(
  '0123456789abcdef0123456789abcdef',
  {
    now: () => new Date('2026-09-07T10:00:00.000Z'),
  }
).build({
  tenant_scope_hash: 'tenant-hash',
  record_type: 'contact_rollup',
  primary_entity_type: 'contact',
  primary_entity_id_hash: 'entity-hash',
  projection_contract_version: '1.0.0',
  selection_revision: 'selection-1',
  language: 'en',
  label_registry_version: '1.0.0',
  renderer_version: '1.0.0',
  model: null,
  prompt_version: null,
  title: 'Contact rollup',
  availability: 'current',
  stale_after: null,
  coverage: { status: 'complete', limitations: [] },
  omissions: { count: 0, reasons: [], continuation_ref: null },
  selected_units: [
    {
      unit_id: '11111111-1111-4111-8111-111111111111',
      semantic_fingerprint: 'semantic-1',
      source_set_hash: 'source-1',
      evidence_set_hash: 'evidence-1',
      source_origin: 'current_typed_evidence',
      source_current: true,
      label_key: 'contact.fact',
      label_schema_version: '1',
      lifecycle_state: 'active',
      contradiction_group_id: null,
      section: 'fact',
      rendered_value: 'Prefers email over calls.',
      stale_after: null,
    },
  ],
  legacy_fallback_record_id: null,
})

function collector() {
  const lines: string[] = []
  return { lines, write: (line: string) => lines.push(line) }
}

describe('atomic-units-compatibility-shadow-write', () => {
  it('builds a projection request that carries no legacy summary field (AC2)', () => {
    const request = buildCompatibilityProjectionRequest(
      args,
      context(),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    )

    expect(Object.keys(request).filter((key) => /summary/iu.test(key))).toEqual([])
    expect(JSON.stringify(request)).not.toMatch(/summary/iu)
    expect(request.projectionType).toBe('knowledge_compatibility')
    expect(request.recordType).toBe('contact_rollup')
    expect(request.mode).toBe('shadow')
    expect(request.expectedDecisionRevision).toBe('legacy-baseline-1')
  })

  it('caps the selection at the renderer limit and discloses the omission it plans', () => {
    const request = buildCompatibilityProjectionRequest(
      args,
      context('shadow', 100),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    )

    expect(request.omissions).toEqual({
      count: 36,
      reasons: ['selection_cap'],
      continuationRef: null,
    })
    expect(request.coverage.status).toBe('partial')
  })

  it('writes nothing in the default dry run and names every number it did not measure', async () => {
    const runtime = vi.fn()
    const out = collector()

    const exitCode = await runCompatibilityShadowWrite(
      {
        readContext: async () => context('legacy_primary'),
        runtime: runtime as never,
        operationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        write: out.write,
      },
      args
    )
    const report = out.lines.join('')

    expect(exitCode).toBe(0)
    expect(runtime).not.toHaveBeenCalled()
    expect(report).toContain('legacy_primary')
    expect(report).toContain('ATOMIC_UNIT_PROJECTION_DISABLED')
    expect(report).toContain('heads_selection_would_lock')
    expect(report).toContain('heads_visible_to_this_connection')
    expect(report).toContain('request.summary_* fields')
    expect(report).toContain('0 (none)')
    expect(report).toMatch(
      /record\.summary_long\.length\s+NOT MEASURED\s+not measured in --dry-run/u
    )
    expect(report).toContain('dry run: no projection materialized, no record written')
  })

  it('materializes and then writes under --apply, reporting the record numbers', async () => {
    const materialize = vi.fn().mockResolvedValue({
      projectionId: '77777777-7777-4777-8777-777777777777',
      projection,
      selectionRevision: 'selection-1',
      exactRetry: false,
    })
    const write = vi.fn().mockResolvedValue({ record: { id: 'record-1' } })
    const out = collector()

    const exitCode = await runCompatibilityShadowWrite(
      {
        readContext: async () => context('compatibility_primary'),
        runtime: () => ({ projection: { materialize }, compatibilityWriter: { write } }),
        operationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        write: out.write,
      },
      { ...args, apply: true }
    )
    const report = out.lines.join('')

    expect(exitCode).toBe(0)
    expect(materialize).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        primaryEntityId: contactId,
        capabilityId: 'atomic-units.compatibility.contact',
        expectedDecisionRevision: 'legacy-baseline-1',
      })
    )
    expect(report).toContain('record.id')
    expect(report).toContain('record-1')
    expect(report).toContain('fact=1')
    expect(report).toContain('record.included_unit_ids.length')
    expect(report).not.toContain('NOT MEASURED')
  })

  it('prints the refusal instead of swallowing it and exits non-zero', async () => {
    const out = collector()
    const refusal = Object.assign(new Error('Compatibility writing is disabled.'), {
      code: 'COMPATIBILITY_WRITER_DISABLED',
    })

    const exitCode = await runCompatibilityShadowWrite(
      {
        readContext: async () => context('shadow'),
        runtime: () => ({
          projection: {
            materialize: async () => ({
              projectionId: '77777777-7777-4777-8777-777777777777',
              projection,
              selectionRevision: 'selection-1',
              exactRetry: false,
            }),
          },
          compatibilityWriter: {
            write: async () => {
              throw refusal
            },
          },
        }),
        operationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        write: out.write,
      },
      { ...args, apply: true }
    )

    expect(exitCode).toBe(1)
    expect(out.lines.join('')).toContain('REFUSED COMPATIBILITY_WRITER_DISABLED')
  })

  // Issue 0907. The measured case on the proof contact (object_ref 1825afaa) was: the selection
  // function would lock 2 heads, the script printed 1, and the one number it printed was labelled
  // as the lock preview. These are two numbers and the report must say which is which.
  it('reports the locked count and the RLS-narrowed visible count as two separate rows', async () => {
    const out = collector()

    const exitCode = await runCompatibilityShadowWrite(
      {
        readContext: async () => context('shadow', 1, { measured: true, count: 2 }),
        runtime: vi.fn() as never,
        operationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        write: out.write,
      },
      args
    )
    const report = out.lines.join('')

    expect(exitCode).toBe(0)
    expect(report).toMatch(/^heads_selection_would_lock\s+2\s+\S/mu)
    expect(report).toMatch(/^heads_visible_to_this_connection\s+1\s+\S/mu)
    // The rows must not be collapsed back into one number under either name.
    expect(report).not.toMatch(/^heads_selection_would_lock\s+1\s/mu)
    expect(report).not.toMatch(/^heads_visible_to_this_connection\s+2\s/mu)
    // Each row says, on its own line, why the two can differ.
    expect(report).toMatch(
      /^heads_selection_would_lock\s+2\s+public\.atomic_unit_projection_lock_heads_v1 \(SECURITY DEFINER/mu
    )
    expect(report).toMatch(
      /^heads_visible_to_this_connection\s+1\s+atomic_unit_head \(SELECT as sara_app; policy sara_app_atomic_unit_select narrows on three predicates/mu
    )
    // All three narrowing predicates are named, not just the unit one: the proof contact's second
    // head drops out on the object_ref check, which a single-cause sentence would misattribute.
    expect(report).toContain('atomic_unit_object_ref_visible_v1 for the subject object_ref')
    expect(report).toContain('primary scope object_ref')
    expect(report).toContain('no_ai_usage = FALSE')
    expect(report).toContain('atomic_unit_visible_v1 for the current unit')
    // The renderer includes what this connection can see, not what the function locks.
    expect(report).toMatch(/^planned_included_unit_ids\.length\s+1\s/mu)
    // No row claims the removed label of an object that cannot be looked up as a relation.
    expect(report).not.toContain('candidate_unit_heads')
    expect(report).not.toContain('same predicate as')
  })

  it('prints the lock count as NOT MEASURED with its reason instead of substituting the visible count', async () => {
    const out = collector()
    const reason = `${LOCK_HEAD_COUNT_NOT_MEASURED} (55P03: canceling statement due to lock timeout)`

    await runCompatibilityShadowWrite(
      {
        readContext: async () => context('shadow', 1, { measured: false, reason }),
        runtime: vi.fn() as never,
        operationId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        write: out.write,
      },
      args
    )
    const report = out.lines.join('')

    expect(report).toMatch(
      /^heads_selection_would_lock\s+NOT MEASURED\s+not measured: public\.atomic_unit_projection_lock_heads_v1 could not be counted as sara_app \(55P03: canceling statement due to lock timeout\)/mu
    )
    expect(report).toMatch(/^heads_visible_to_this_connection\s+1\s/mu)
    expect(report).not.toMatch(/^heads_selection_would_lock\s+1\s/mu)
  })

  it('turns a failed lock-head count into a reported reason rather than a number or a crash', async () => {
    const failure = Object.assign(new Error('permission denied for function'), { code: '42501' })

    await expect(
      readLockedHeadCount(async () => {
        throw failure
      })
    ).resolves.toEqual({
      measured: false,
      reason: `${LOCK_HEAD_COUNT_NOT_MEASURED} (42501: permission denied for function)`,
    })
    await expect(readLockedHeadCount(async () => 2)).resolves.toEqual({ measured: true, count: 2 })
  })

  it('counts the locked heads through the granted selection function under a lock timeout', () => {
    const source = readFileSync(
      resolve(__dirname, 'atomic-units-compatibility-shadow-write.ts'),
      'utf8'
    )

    expect(source).toContain('FROM public.atomic_unit_projection_lock_heads_v1(')
    expect(source).toContain("SET LOCAL lock_timeout = '2s'")
  })
})

describe('writer control stage transition', () => {
  const promoteArgs = (overrides: Partial<StageTransitionArgs> = {}): StageTransitionArgs => ({
    tenantId,
    objectFamily: 'contact',
    targetStage: 'shadow',
    reason: 'AU6 consumer-migration slice 2 proof',
    apply: false,
    ...overrides,
  })

  const collector = () => {
    const lines: string[] = []
    return { lines, write: (line: string) => void lines.push(line) }
  }

  const observed = (
    stage: WriterControlStageRow['stage'],
    controlVersion: number
  ): WriterControlStageRow => ({ stage, controlVersion, reason: 'baseline' })

  it('admits exactly the edges the fencing migration grants, read from the migration itself', () => {
    // The trigger is the authority, so the expected edge set is PARSED from its source rather than
    // restated here: a migration that widens or narrows the fence fails this test instead of
    // silently disagreeing with the pre-flight.
    const migration = readFileSync(
      resolve(__dirname, '../../../../database/archive/core-ts-chain-2026-05/migrations/20260714_atomic_unit_projection_fencing_v1.ts'),
      'utf8'
    )
    const guard = migration.slice(
      migration.indexOf('IF NEW.stage <> OLD.stage AND NOT ('),
      migration.indexOf("RAISE EXCEPTION 'Invalid projection writer control transition")
    )
    expect(guard).not.toBe('')

    const forwardEdges = [...guard.matchAll(/OLD\.stage = '(\w+)' AND NEW\.stage = '(\w+)'/gu)].map(
      (match) => [match[1], match[2]] as const
    )
    expect(forwardEdges.length).toBeGreaterThan(0)
    // The unconditional escape hatch, stated in the same guard without an OLD.stage predicate.
    const unconditional = /NEW\.stage = '(\w+)'\s*$/mu.exec(guard.split('OR (')[0] ?? '')?.[1]
    expect(unconditional).toBe('legacy_primary')

    const allowedByMigration = new Set<string>([
      ...forwardEdges.map(([from, to]) => `${from}->${to}`),
      ...ATOMIC_UNIT_PROJECTION_WRITER_STAGES.map((from) => `${from}->${unconditional}`),
      ...ATOMIC_UNIT_PROJECTION_WRITER_STAGES.map((stage) => `${stage}->${stage}`),
    ])

    for (const from of ATOMIC_UNIT_PROJECTION_WRITER_STAGES) {
      for (const to of ATOMIC_UNIT_PROJECTION_WRITER_STAGES) {
        expect([from, to, isAllowedWriterStageTransition(from, to)]).toEqual([
          from,
          to,
          allowedByMigration.has(`${from}->${to}`),
        ])
      }
    }
  })

  it('requires a stage the fence knows and a reason, because the column is NOT NULL', () => {
    expect(() =>
      parseStageTransitionArgs(['--promote-to', 'shadow', '--tenant', tenantId])
    ).toThrow(/--reason/u)
    expect(() =>
      parseStageTransitionArgs(['--promote-to', 'canary', '--tenant', tenantId, '--reason', 'x'])
    ).toThrow(/--promote-to must be one of/u)
    expect(
      parseStageTransitionArgs([
        '--promote-to',
        'legacy_primary',
        '--tenant',
        tenantId,
        '--reason',
        'restore',
        '--apply',
      ])
    ).toEqual({
      tenantId,
      objectFamily: 'contact',
      targetStage: 'legacy_primary',
      reason: 'restore',
      apply: true,
    })
  })

  it('issues no UPDATE in the default dry run and says the version is unchanged', async () => {
    const out = collector()
    const applyTransition = vi.fn()

    const code = await runWriterStageTransition(
      {
        readControl: async () => observed('legacy_primary', 6),
        applyTransition: applyTransition as never,
        write: out.write,
      },
      promoteArgs()
    )

    expect(code).toBe(0)
    expect(applyTransition).not.toHaveBeenCalled()
    const report = out.lines.join('')
    expect(report).toMatch(/^stage_before\s+legacy_primary\s/mu)
    expect(report).toMatch(/^control_version_before\s+6\s/mu)
    expect(report).toMatch(/^control_version_after\s+NOT MEASURED: dry run issued no UPDATE\s/mu)
    expect(report).toContain('dry run: no UPDATE issued, control_version unchanged')
  })

  it('reports control_version on both sides of an applied flip and swaps on the observed row', async () => {
    const out = collector()
    const applyTransition = vi.fn(
      async (_args: StageTransitionArgs, from: WriterControlStageRow) => ({
        stage: 'shadow' as const,
        controlVersion: from.controlVersion + 1,
        reason: 'AU6 consumer-migration slice 2 proof',
      })
    )

    const code = await runWriterStageTransition(
      { readControl: async () => observed('legacy_primary', 6), applyTransition, write: out.write },
      promoteArgs({ apply: true })
    )

    expect(code).toBe(0)
    expect(applyTransition).toHaveBeenCalledWith(
      expect.objectContaining({ targetStage: 'shadow' }),
      expect.objectContaining({ stage: 'legacy_primary', controlVersion: 6 })
    )
    const report = out.lines.join('')
    expect(report).toMatch(/^control_version_before\s+6\s/mu)
    expect(report).toMatch(/^control_version_after\s+7\s/mu)
    expect(report).toMatch(/^stage_after\s+shadow\s/mu)
    // The rollback is printed with every flip, because it is the whole safety argument.
    expect(report).toMatch(/^rollback\s+--promote-to legacy_primary\s/mu)
  })

  it('refuses a transition the trigger would reject without opening the privileged path', async () => {
    const out = collector()
    const applyTransition = vi.fn()

    const code = await runWriterStageTransition(
      {
        readControl: async () => observed('shadow', 7),
        applyTransition: applyTransition as never,
        write: out.write,
      },
      promoteArgs({ targetStage: 'writer_freeze', apply: true })
    )

    expect(code).toBe(1)
    expect(applyTransition).not.toHaveBeenCalled()
    expect(out.lines.join('')).toMatch(/^transition_allowed\s+no\s/mu)
  })

  it('treats a compare-and-swap that matched no row as a failure, not a silent success', async () => {
    const out = collector()

    const code = await runWriterStageTransition(
      {
        readControl: async () => observed('legacy_primary', 6),
        applyTransition: async () => null,
        write: out.write,
      },
      promoteArgs({ apply: true })
    )

    expect(code).toBe(1)
    const report = out.lines.join('')
    expect(report).toMatch(
      /^control_version_after\s+NOT MEASURED: the compare-and-swap matched no row\s/mu
    )
    expect(report).toContain('Nothing was changed')
  })

  it('exits non-zero when the family has no control row at all', async () => {
    const out = collector()

    const code = await runWriterStageTransition(
      { readControl: async () => null, applyTransition: async () => null, write: out.write },
      promoteArgs({ objectFamily: 'initiative', apply: true })
    )

    expect(code).toBe(1)
    expect(out.lines.join('')).toContain('Nothing to promote')
  })

  it('increments control_version by exactly one and fences on the observed stage and version', () => {
    // The trigger raises 40001 for any other increment, so this is not a style choice.
    expect(WRITER_CONTROL_STAGE_TRANSITION_SQL).toContain('control_version = control_version + 1')
    expect(WRITER_CONTROL_STAGE_TRANSITION_SQL).toContain(
      'WHERE tenant_id = $3::uuid AND object_family = $4 AND stage = $5 AND control_version = $6'
    )
    expect(WRITER_CONTROL_STAGE_TRANSITION_SQL).toContain(
      'RETURNING stage, control_version, reason'
    )
  })

  it('names its own privileged connection variable rather than reusing DATABASE_URL', () => {
    expect(ATOMIC_UNIT_STAGE_ADMIN_URL_ENV).toBe('SARA_AU6_STAGE_ADMIN_DATABASE_URL')
    const source = readFileSync(
      resolve(__dirname, 'atomic-units-compatibility-shadow-write.ts'),
      'utf8'
    )
    const connect = source.slice(source.indexOf('async function connectStageAdminClient'))
    expect(connect).not.toContain('DATABASE_URL?')
    expect(connect).toContain('ATOMIC_UNIT_STAGE_ADMIN_URL_ENV')
  })
})
