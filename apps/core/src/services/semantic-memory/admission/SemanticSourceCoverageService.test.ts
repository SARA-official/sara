import { mailDiscoveryFailureCode, summarizeMailKnowledgeCatchUp } from './SemanticMemorySettingsProgress'
import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createSemanticSourceCoverageService,
  SemanticSourceCoverageService,
  type SemanticSourceRequirementAggregate,
} from './SemanticSourceCoverageService'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { classifyDatabaseQuery } from '../../../config/database-query-access'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { SemanticSourceOutcomeStore } from './SemanticSourceOutcomeStore'

describe('V1 current coverage query', () => {
  it('keeps coverage caveats and three queries while using a classified tenant-scoped checkpoint read', async () => {
    const checkpoint = { source_family: 'chat', coverage_state: 'partial' as const, control_state: 'paused' as const }
    const aggregate = { hasNonTerminal: false, hasRetryable: false, hasStale: false, hasLegacyUnversioned: false, truncated: false }
    const expected = await new SemanticSourceCoverageService({
      readRequirementAggregate: async () => aggregate,
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [{ sourceFamily: checkpoint.source_family, coverageState: checkpoint.coverage_state,
        controlState: checkpoint.control_state }],
    }).readTenant({ tenantId: 'owner-tenant' })
    const { db, queries } = createRecordingKysely(index => index === 0 ? [{
      has_non_terminal: false, has_retryable: false, has_stale: false, has_legacy_unversioned: false,
    }] : index === 1 ? [] : [checkpoint])
    const classifications: ReturnType<typeof classifyDatabaseQuery>[] = []
    const observed = db.withPlugin({
      transformQuery(args) {
        classifications.push(classifyDatabaseQuery({ query: args.node, sql: '', parameters: [] }))
        return args.node
      },
      async transformResult(args) { return args.result },
    })
    const actual = await createSemanticSourceCoverageService(observed).readTenant({ tenantId: 'owner-tenant' })
    expect(actual).toEqual(expected)
    expect(queries).toHaveLength(3)
    expect(queries[2].parameters).toEqual(['owner-tenant', '00000000-0000-0000-0000-000000000000', 'chat'])
    expect(queries[2].sql).toContain('where "tenant_id" = $1 and "workspace_key" = $2 and "owner_user_id" is null')
    expect(queries[2].sql).toContain('"owner_user_id" is null')
    expect(classifications[2]).toEqual({ readOnly: true, kind: 'read_select' })
    await db.destroy()
  })
})

describe('durable stranded mail coverage', () => {
  it.each([1, 0])('projects %d open gaps into the private settings status', async open => {
    const tenantId = randomUUID()
    const policyHash = 'a'.repeat(64)
    const { db, queries } = createRecordingKysely((index): readonly unknown[] => {
      const statement = queries[index]!.sql
      if (statement.includes('WITH eligible_mail AS')) return [{ is_total: 1, last_unit_at: null }]
      if (statement.includes('"semantic_source_admission_checkpoint"')) return [{
        source_family: 'email_message', coverage_state: 'partial',
        gap_codes: ['source_requirement_obsolete'], admission_policy_hash: policyHash,
      }]
      if (statement.includes('AS observed')) return [{ observed: '1', open: String(open) }]
      return [{ count: '0' }]
    })
    const runtime = await createSemanticSourceCoverageService(db).readSettingsRuntime({
      tenantId, historyStartAt: null, excludedContainers: [],
    })
    expect(runtime.limitationDetails?.filter(detail => detail.code === 'SOURCE_COVERAGE_PARTIAL'))
      .toEqual(open ? [{ code: 'SOURCE_COVERAGE_PARTIAL', source_family: 'email_message', count: open }] : [])
    const proof = queries.find(query => query.sql.includes('AS observed'))!
    expect(proof.parameters).toEqual(expect.arrayContaining([tenantId, policyHash, 'SOURCE_REQUIREMENT_OBSOLETE']))
    expect(proof.sql).toContain('successor.event_order > latest_gap.event_order')
    expect(proof.sql).toContain('requirement.is_current AND requirement.policy_status')
    expect(proof.sql).toContain('job.id = successor.prepared_job_id')
    expect(proof.sql).toContain('job.requirement_id = requirement.id')
    expect(proof.sql).toContain('IS DISTINCT FROM (latest_gap.source_hash, latest_gap.source_version, latest_gap.policy_hash)')
    await db.destroy()
  })

  it('deduplicates an exact stranded generation under the outcome lock and rejects another tenant', async () => {
    const tenantId = randomUUID()
    const sourceId = randomUUID()
    const policyHash = 'b'.repeat(64)
    const { db, queries } = createRecordingKysely(index => index === 1 ? [{ present: true }] : [])
    const outcomes = new SemanticSourceOutcomeStore(db)
    const generation = { sourceId, sourceHash: 'exact-source', sourceVersion: '2' }
    await outcomes.record({
      tenantId, sourceFamily: 'email_message', ...generation, cursorAt: new Date(), policyHash,
      outcome: 'superseded', reason: 'SOURCE_REQUIREMENT_OBSOLETE',
    })
    expect(queries).toHaveLength(2)
    expect(queries[0]!.sql).toContain('pg_advisory_xact_lock')
    expect(queries[1]!.parameters).toEqual(expect.arrayContaining([
      tenantId, sourceId, policyHash, generation.sourceHash, generation.sourceVersion,
    ]))
    await expect(runWithDatabaseTenantContext({ tenantId: randomUUID() }, () =>
      outcomes.hasOpenStrandedMail({ tenantId, policyHash, ...generation })
    )).rejects.toThrow('SOURCE_OUTCOME_TENANT_MISMATCH')
    expect(queries).toHaveLength(2)
    await db.destroy()
  })

  it('holds coverage when a checkpoint marker lacks readable ledger evidence', async () => {
    const { db } = createRecordingKysely(() => [{ observed: '0', open: '0' }])
    await expect(new SemanticSourceOutcomeStore(db).countOpenStrandedMail({
      tenantId: randomUUID(), policyHash: 'b'.repeat(64),
    })).rejects.toThrow('SOURCE_DISCOVERY_GAP_EVIDENCE_MISSING')
    await db.destroy()
  })
})

describe('settings mail processing status', () => {
  it('uses the newest processed mail outcome for the last unit timestamp', async () => {
    const tenantId = randomUUID()
    const { db, queries } = createRecordingKysely((index): readonly unknown[] => {
      const statement = queries[index]!.sql
      if (statement.includes('WITH eligible_mail AS')) return [{ is_total: 1, last_unit_at: null }]
      if (statement.includes('"semantic_source_admission_checkpoint"') || statement.includes('WITH latest AS')) return []
      return [{ count: '0' }]
    })

    await createSemanticSourceCoverageService(db).readSettingsRuntime({
      tenantId, historyStartAt: null, excludedContainers: [],
    })

    const query = queries[0]!
    const timestampExpression = query.sql.match(/bulk_band,\s+(\(SELECT[\s\S]*?\))\s+AS last_unit_at/)?.[1]
    expect(timestampExpression).toContain('max(outcome.created_at) FROM semantic_source_outcome')
    expect(timestampExpression).toContain("outcome.source_family = 'email_message'")
    expect(timestampExpression).toContain("outcome.outcome_kind = 'processed'")
    expect(timestampExpression).not.toContain('atomic_unit_evidence')
    const tenantParameter = timestampExpression?.match(/outcome\.tenant_id = \$(\d+)/)?.[1]
    expect(query.parameters[Number(tenantParameter) - 1]).toBe(tenantId)
    await db.destroy()
  })
})

describe('mail discovery failure settings codes', () => {
  it.each([
    ['EMAIL_MESSAGE_ADMISSION_SOURCE_ALREADY_SCHEDULED','SOURCE_DISCOVERY_ALREADY_SCHEDULED'],
    ['EMAIL_ATTACHMENT_SOURCE_INVALID','SOURCE_DISCOVERY_ATTACHMENT_INVALID'],
    ['EMAIL_ATTACHMENT_EXTRACTED_TEXT_UNAVAILABLE','SOURCE_DISCOVERY_TEXT_UNAVAILABLE'],
    ['SOURCE_INFRASTRUCTURE_UNAVAILABLE','SOURCE_DISCOVERY_INFRASTRUCTURE_UNAVAILABLE'],
    ['UNRECOGNIZED_CODE','SOURCE_DISCOVERY_FAILED'],
  ])('maps %s to a fixed display code', (input, expected) => {
    expect(mailDiscoveryFailureCode(input)).toBe(expected)
  })
})

describe('SemanticSourceCoverageService', () => {
  it('returns no limitation only for current active coverage', async () => {
    const service = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
      ],
    })
    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: false,
      stale: false,
      limitations: [],
    })
  })

  it('reports expansion and reprocess state without leaking checkpoint internals', async () => {
    const expansion = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        {
          sourceFamily: 'chat',
          coverageState: 'coverage_expanding',
          controlState: 'active',
        },
      ],
    })
    await expect(expansion.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['SOURCE_COVERAGE_EXPANDING'],
    })

    const stale = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        {
          sourceFamily: 'chat',
          coverageState: 'stale_reprocess_required',
          controlState: 'active',
        },
      ],
    })
    await expect(stale.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: true,
      limitations: ['SOURCE_REPROCESS_REQUIRED'],
    })
  })

  it('reports invalidation, control state, and a missing checkpoint explicitly', async () => {
    const invalidating = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        {
          sourceFamily: 'chat',
          coverageState: 'invalidating',
          controlState: 'active',
        },
      ],
    })
    await expect(invalidating.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: true,
      limitations: ['SOURCE_POLICY_INVALIDATING'],
    })

    const paused = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'paused' },
      ],
    })
    await expect(paused.readTenant({ tenantId: randomUUID() })).resolves.toMatchObject({
      forcePartial: true,
      limitations: ['SOURCE_COVERAGE_PAUSED'],
    })

    const missing = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [],
    })
    await expect(missing.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['SOURCE_COVERAGE_UNKNOWN'],
    })
  })

  it('expects registered email coverage only for a current enabled include policy', async () => {
    const off = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
      ],
    })
    await expect(off.readTenant({ tenantId: randomUUID() })).resolves.toMatchObject({
      forcePartial: false,
      limitations: [],
    })

    const enabledMissingRuntime = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => ['email_message'],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
      ],
    })
    await expect(
      enabledMissingRuntime.readTenant({ tenantId: randomUUID() })
    ).resolves.toMatchObject({
      forcePartial: true,
      limitations: ['SOURCE_COVERAGE_UNKNOWN'],
    })
  })

  it('stays exactly at today behaviour for a repository without the requirement aggregate', async () => {
    const service = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
      ],
    })

    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: false,
      stale: false,
      limitations: [],
    })
  })

  it('folds open, retrying, stale, and legacy requirement work into the snapshot', async () => {
    const service = coverageService({
      hasNonTerminal: true,
      hasRetryable: true,
      hasStale: true,
      hasLegacyUnversioned: true,
      truncated: false,
    })

    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: true,
      limitations: [
        'LEGACY_UNVERSIONED_LINEAGE',
        'REQUIREMENT_GENERATION_STALE',
        'REQUIREMENT_WORK_OPEN',
        'REQUIREMENT_WORK_RETRYING',
      ],
    })
  })

  it('reports each requirement condition independently and stays silent when none holds', async () => {
    const open = coverageService({
      hasNonTerminal: true,
      hasRetryable: false,
      hasStale: false,
      hasLegacyUnversioned: false,
      truncated: false,
    })
    await expect(open.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['REQUIREMENT_WORK_OPEN'],
    })

    const retrying = coverageService({
      hasNonTerminal: false,
      hasRetryable: true,
      hasStale: false,
      hasLegacyUnversioned: false,
      truncated: false,
    })
    await expect(retrying.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['REQUIREMENT_WORK_RETRYING'],
    })

    const stale = coverageService({
      hasNonTerminal: false,
      hasRetryable: false,
      hasStale: true,
      hasLegacyUnversioned: false,
      truncated: false,
    })
    await expect(stale.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: true,
      limitations: ['REQUIREMENT_GENERATION_STALE'],
    })

    const legacy = coverageService({
      hasNonTerminal: false,
      hasRetryable: false,
      hasStale: false,
      hasLegacyUnversioned: true,
      truncated: false,
    })
    await expect(legacy.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['LEGACY_UNVERSIONED_LINEAGE'],
    })

    const clean = coverageService({
      hasNonTerminal: false,
      hasRetryable: false,
      hasStale: false,
      hasLegacyUnversioned: false,
      truncated: false,
    })
    await expect(clean.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: false,
      stale: false,
      limitations: [],
    })
  })

  it('fails closed instead of reporting clean coverage when the aggregate read breaks', async () => {
    const service = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [
        { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
      ],
      readRequirementAggregate: async () => {
        throw new Error('aggregate unavailable')
      },
    })

    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['REQUIREMENT_AGGREGATE_UNAVAILABLE'],
    })
  })

  it('reports requirement work next to family coverage without either hiding the other', async () => {
    const service = new SemanticSourceCoverageService({
      readCurrentEnabledIncludeFamilies: async () => [],
      readCurrent: async () => [],
      readRequirementAggregate: async () => ({
        hasNonTerminal: true,
        hasRetryable: false,
        hasStale: false,
        hasLegacyUnversioned: false,
        truncated: false,
      }),
    })

    await expect(service.readTenant({ tenantId: randomUUID() })).resolves.toEqual({
      forcePartial: true,
      stale: false,
      limitations: ['REQUIREMENT_WORK_OPEN', 'SOURCE_COVERAGE_UNKNOWN'],
    })
  })
})

function coverageService(
  aggregate: SemanticSourceRequirementAggregate
): SemanticSourceCoverageService {
  return new SemanticSourceCoverageService({
    readCurrentEnabledIncludeFamilies: async () => [],
    readCurrent: async () => [
      { sourceFamily: 'chat', coverageState: 'current', controlState: 'active' },
    ],
    readRequirementAggregate: async () => aggregate,
  })
}

describe('mail knowledge catch-up denominator', () => {
  it('counts only canonically admitted incoming work and outbound mail, with refusals separate', () => {
    const rows = [
      {
        total: '10',
        completed: '6',
        failed: '2',
        is_total: 0,
        admitted: true,
        direction: 'inbound',
        gate_state: 'done',
        gate_decision: 'keep_normal',
        bulk_band: null,
      },
      {
        total: '5',
        completed: '4',
        failed: '0',
        is_total: 0,
        admitted: true,
        direction: 'outbound',
        gate_state: null,
        gate_decision: null,
        bulk_band: null,
      },
      {
        total: '17',
        completed: '3',
        failed: '1',
        is_total: 0,
        admitted: true,
        direction: 'inbound',
        gate_state: 'done',
        gate_decision: 'keep_low',
        bulk_band: 'bulk',
      },
      {
        total: '3',
        completed: '0',
        failed: '0',
        is_total: 0,
        admitted: true,
        direction: 'inbound',
        gate_state: 'done',
        gate_decision: 'drop',
        bulk_band: null,
      },
      {
        total: '1',
        completed: '0',
        failed: '0',
        is_total: 0,
        admitted: true,
        direction: 'inbound',
        gate_state: 'pending',
        gate_decision: null,
        bulk_band: null,
      },
      {
        total: '7',
        completed: '5',
        failed: '1',
        is_total: 0,
        admitted: false,
        direction: 'inbound',
        gate_state: 'done',
        gate_decision: 'keep_normal',
        bulk_band: null,
      },
      {
        total: '43',
        completed: '18',
        failed: '4',
        is_total: 31,
        admitted: false,
        direction: null,
        gate_state: null,
        gate_decision: null,
        bulk_band: null,
      },
    ]
    expect(summarizeMailKnowledgeCatchUp(rows)).toEqual({
      total: 15,
      completed: 10,
      failed: 2,
      admission_excluded_count: 7,
      gate_counts: {
        keep: 10,
        not_applicable: 5,
        bulk: 17,
        drop: 3,
        pending: 1,
        quarantine: 0,
        review_fallback: 0,
      },
    })
  })

  it('has no job denominator for gate-refused mail and does not count its old jobs as progress', () => {
    expect(
      summarizeMailKnowledgeCatchUp([
        {
          total: 2,
          completed: 1,
          failed: 1,
          is_total: 0,
          admitted: true,
          direction: 'inbound',
          gate_state: 'done',
          gate_decision: 'quarantine',
          bulk_band: null,
        },
        {
          total: 4,
          completed: 0,
          failed: 0,
          is_total: 0,
          admitted: true,
          direction: 'inbound',
          gate_state: 'done',
          gate_decision: 'review_fallback',
          bulk_band: null,
        },
      ])
    ).toEqual({
      total: 0,
      completed: 0,
      failed: 0,
      admission_excluded_count: 0,
      gate_counts: {
        keep: 0,
        not_applicable: 0,
        bulk: 0,
        drop: 0,
        pending: 0,
        quarantine: 2,
        review_fallback: 4,
      },
    })
  })
})
