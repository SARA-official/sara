import { describe, expect, it, vi } from 'vitest'
import {
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitHeadKey,
  type AtomicUnitHydratedAssertion,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type CurrentContextPage,
  type CurrentContextRow,
  type HistoricalContextPage,
} from './AtomicUnitStoreDomain'
import { AtomicUnitViewService } from './AtomicUnitViewService'

const hash = (value: number) => value.toString(16).padStart(2, '0').repeat(32)

function key(id: string, cursor = hash(Number(id) || 1)): AtomicUnitHeadKey {
  const subject = {
    objectRefId: `00000000-0000-4000-8000-${id.padStart(12, '0')}`,
    objectType: 'initiative' as const,
    objectId: `initiative-${id}`,
  }
  return {
    tenantId: 'tenant-1',
    workspaceKey: TENANT_WORKSPACE_KEY,
    subject,
    primaryScope: subject,
    labelKey: 'initiative.observed_target_date',
    labelMajorVersion: 1,
    cardinalityKey: 'singleton',
    headKeyHash: cursor,
  }
}

function source(id: string): AtomicUnitSourceAddress {
  return {
    object: {
      objectRefId: `10000000-0000-4000-8000-${id.padStart(12, '0')}`,
      objectType: 'email_message',
      objectId: `message-${id}`,
    },
    sourceVersion: '1',
    sourceHash: hash(40 + Number(id)),
    addressHash: hash(80 + Number(id)),
    role: 'origin',
    policyVersion: 1,
    sensitivity: 'internal',
    observedAt: new Date('2026-07-12T10:00:00.000Z'),
    policySnapshot: { policy_version: 1, no_ai_usage: false },
    noAiUsage: false,
  }
}

function evidence(id: string): AtomicUnitEvidenceAddress {
  return {
    ...source(id),
    object: {
      objectRefId: `20000000-0000-4000-8000-${id.padStart(12, '0')}`,
      objectType: 'document',
      objectId: `document-${id}`,
    },
    addressHash: hash(120 + Number(id)),
    role: 'supporting',
    locatorType: 'text_span',
    locator: { start: 10, end: 20, raw_text: 'must not reach canonical API output' },
    visibilityScope: 'tenant',
    trustTier: 'source_explicit',
  }
}

function unit(id: string, headKey = key(id)): AtomicUnitRecord {
  return {
    id: `30000000-0000-4000-8000-${id.padStart(12, '0')}`,
    tenantId: 'tenant-1',
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    semanticFingerprint: hash(160 + Number(id)),
    canonicalMeaningHash: hash(180 + Number(id)),
    subject: headKey.subject,
    primaryScope: headKey.primaryScope,
    unitType: 'observation',
    labelKey: headKey.labelKey,
    labelSchemaVersion: 1,
    valueType: 'date',
    value: '2026-08-01',
    qualifierSchemaVersion: 1,
    qualifiers: {},
    fingerprintContractVersion: 1,
    originKind: 'candidate',
    originRef: `candidate-${id}`,
    creationOperationId: `40000000-0000-4000-8000-${id.padStart(12, '0')}`,
    sensitivity: 'internal',
    retentionClass: 'object_bound',
    observedAt: new Date('2026-07-12T10:00:00.000Z'),
    createdAt: new Date('2026-07-12T12:00:00.000Z'),
  }
}

function assessment(id: string, record = unit(id)): AtomicUnitAssessmentRecord {
  return {
    id: `50000000-0000-4000-8000-${id.padStart(12, '0')}`,
    unitId: record.id,
    tenantId: record.tenantId,
    workspaceKey: record.workspaceKey,
    supportState: 'supported',
    confirmationState: 'unreviewed',
    authorityClass: 'source_explicit',
    confidenceKind: 'deterministic',
    limitations: [],
    sourceSetHash: hash(200 + Number(id)),
    evidenceSetHash: hash(220 + Number(id)),
    authorityPolicyVersion: 'authority-v1',
    labelPolicyVersion: 'label-v1',
    assessorKind: 'deterministic_runtime',
    assessorVersion: 'v1',
    operationId: `60000000-0000-4000-8000-${id.padStart(12, '0')}`,
    createdAt: record.createdAt,
  }
}

function assertion(id: string, headKey = key(id)): AtomicUnitHydratedAssertion {
  const record = unit(id, headKey)
  return {
    unit: record,
    assessment: assessment(id, record),
    sources: [source(id)],
    evidence: [evidence(id)],
  }
}

function activeRow(id: string, cursor = hash(Number(id))): CurrentContextRow {
  const headKey = key(id, cursor)
  const hydrated = assertion(id, headKey)
  return {
    head: {
      key: headKey,
      currentUnitId: hydrated.unit.id,
      currentAssessmentId: hydrated.assessment.id,
      exposureState: 'active',
      headVersion: 1,
      winningOperationId: hydrated.unit.creationOperationId,
      updatedAt: hydrated.unit.createdAt,
    },
    unit: hydrated.unit,
    assessment: hydrated.assessment,
    sources: hydrated.sources,
    evidence: hydrated.evidence,
    contestedUnits: [],
    lineagePolicyState: 'current',
  }
}

function contestedRow(): CurrentContextRow {
  const headKey = key('9', hash(9))
  const left = assertion('91', headKey)
  const right = assertion('92', headKey)
  return {
    head: {
      key: headKey,
      contradictionGroupId: '70000000-0000-4000-8000-000000000009',
      exposureState: 'contested',
      headVersion: 3,
      winningOperationId: '80000000-0000-4000-8000-000000000009',
      updatedAt: new Date('2026-07-12T13:00:00.000Z'),
    },
    sources: [],
    evidence: [],
    contestedAssertions: [left, right],
    contestedUnits: [left.unit, right.unit],
    contestedOmittedCount: 1,
    lineagePolicyState: 'current',
  }
}

function createService(input: {
  rows?: readonly CurrentContextRow[]
  pages?: (query: { after?: string }) => CurrentContextPage
  history?: HistoricalContextPage
  policy?: AtomicUnitPersistenceAdapter['readSourcePolicy']
}) {
  const adapter: AtomicUnitPersistenceAdapter = {
    transaction: vi.fn(),
    readCurrentContext: vi.fn().mockResolvedValue(input.rows ?? []),
    readCurrentContextPage: input.pages
      ? vi.fn().mockImplementation(async (query) => input.pages!(query))
      : undefined,
    readHistoricalContextPage: input.history
      ? vi.fn().mockResolvedValue(input.history)
      : undefined,
    listDependentUnitIds: vi.fn(),
    readSourcePolicy:
      input.policy ??
      vi.fn().mockImplementation(async (_tenant, _workspace, lineage) => ({
        exists: true,
        visible: true,
        deleted: false,
        noAiUsage: false,
        policyVersion: lineage.policyVersion,
        sourceVersion: lineage.sourceVersion,
        sourceHash: lineage.sourceHash,
      })),
  }
  return { view: new AtomicUnitViewService(new AtomicUnitStore(adapter)), adapter }
}

describe('AtomicUnitViewService', () => {
  it('uses hash cursors and fills the visible page after policy omissions', async () => {
    const linkedScope = { unitIds: ['linked-unit'], groupIds: ['linked-group'] }
    const rows = [activeRow('2', hash(2)), activeRow('3', hash(3)), activeRow('4', hash(4))]
    const { view, adapter } = createService({
      pages: ({ after }) => {
        if (!after) {
          return {
            linkedScope,
            entries: [
              { cursor: hash(1), omissionReason: 'SOURCE_POLICY_FILTERED' },
              { cursor: hash(2), row: rows[0] },
            ],
            exhausted: false,
          }
        }
        if (after === hash(2)) {
          return {
            entries: [
              { cursor: hash(3), row: rows[1] },
              { cursor: hash(4), row: rows[2] },
            ],
            exhausted: true,
          }
        }
        return { entries: [], exhausted: true }
      },
    })

    const result = await view.currentContext({
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [key('2').subject],
      limit: 2,
    })

    expect(result.units.map((entry) => entry.unit?.id)).toEqual([
      rows[0].unit?.id,
      rows[1].unit?.id,
    ])
    expect(result.continuationRef).toBe(hash(3))
    expect(result.omittedCount).toBe(1)
    expect(result.coverage).toMatchObject({
      scannedHeadCount: 4,
      returnedHeadCount: 2,
      sourcePolicyFilteredCount: 1,
      lineageBoundExceededCount: 0,
      state: 'partial',
    })
    expect(adapter.readCurrentContextPage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ after: hash(2), linkedScope })
    )
    await view.currentContext({ tenantId: 'tenant-1', workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [key('2').subject], limit: 2 })
    expect(adapter.readCurrentContextPage).toHaveBeenNthCalledWith(
      3, expect.objectContaining({ after: undefined, linkedScope: undefined })
    )
  })

  it('checks the final source beyond the former lineage cap on every read', async () => {
    const row = activeRow('1')
    row.authorizationSnapshotHash = hash(10)
    delete row.lineagePolicyState
    row.sources = Array.from({ length: 130 }, (_, index) => source(String(index + 1)))
    row.evidence = []
    let revoked = false
    const policy = vi.fn().mockImplementation(async (_tenant, _workspace, lineage) => ({
      exists: true,
      visible: true,
      deleted: false,
      noAiUsage: revoked && lineage.object.objectId === 'message-130',
      policyVersion: lineage.policyVersion,
      sourceVersion: lineage.sourceVersion,
      sourceHash: lineage.sourceHash,
    }))
    const { view } = createService({ rows: [row], policy })
    const request = {
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [row.head.key.subject],
      limit: 1,
    }
    const first = await view.currentContext(request)
    expect(first.units[0]?.sources).toHaveLength(130)
    expect(first.units[0]?.authorizationSnapshotHash).toBe(hash(10))
    expect(policy).toHaveBeenCalledTimes(130)
    revoked = true
    const second = await view.currentContext(request)
    expect(second.units).toEqual([])
    expect(second.coverage.sourcePolicyFilteredCount).toBe(1)
    expect(policy).toHaveBeenCalledTimes(260)
  })

  it('fails closed when current lineage policy is missing, deleted, or no-AI blocked', async () => {
    const first = activeRow('1', hash(1))
    const second = activeRow('2', hash(2))
    delete first.lineagePolicyState
    delete second.lineagePolicyState
    const { view } = createService({
      rows: [first, second],
      policy: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({
        exists: true,
        visible: true,
        deleted: false,
        noAiUsage: true,
        policyVersion: 1,
        sourceVersion: second.sources[0].sourceVersion,
        sourceHash: second.sources[0].sourceHash,
      }),
    })

    const result = await view.currentContext({
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [key('1').subject],
    })

    expect(result.units).toEqual([])
    expect(result.omittedCount).toBe(2)
    expect(result.limitations).toEqual(['SOURCE_POLICY_FILTERED'])
    expect(result.missingSourceState).toBe('none')
  })

  it('returns concrete contested assertions and reports bounded nested omissions', async () => {
    const contested = contestedRow()
    const { view } = createService({ rows: [contested] })

    const result = await view.currentContext({
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [contested.head.key.subject],
    })

    expect(result.units).toHaveLength(1)
    expect(result.units[0].contestedAssertions).toHaveLength(2)
    expect(result.units[0].contestedAssertions.map((item) => item.unit.id)).toEqual(
      contested.contestedUnits?.map((item) => item.id)
    )
    expect(result.coverage.contestedAssertionOmittedCount).toBe(1)
    expect(result.omittedCount).toBe(1)
    expect(result.limitations).toContain('CONTRADICTION_ASSERTIONS_OMITTED')
  })

  it('does not charge nested omissions from the look-ahead unit to the current page', async () => {
    const first = activeRow('1', hash(1))
    const lookAhead = contestedRow()
    const { view } = createService({ rows: [first, lookAhead] })

    const result = await view.currentContext({
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [first.head.key.subject],
      limit: 1,
    })

    expect(result.units.map((entry) => entry.unit?.id)).toEqual([first.unit?.id])
    expect(result.continuationRef).toBe(hash(1))
    expect(result.coverage.contestedAssertionOmittedCount).toBe(0)
    expect(result.omittedCount).toBe(0)
    expect(result.limitations).not.toContain('CONTRADICTION_ASSERTIONS_OMITTED')
  })

  it('scopes opposite-state heads before counting them and advances past them once', async () => {
    const active = activeRow('1')
    const inactive = { ...activeRow('2'), sourceState: 'inactive' as const }
    const denied = { ...activeRow('3'), sourceState: 'inactive' as const }
    const next = activeRow('4')
    const rows = [active, inactive, denied, next]
    const { view, adapter } = createService({
      pages: ({ after }) => ({
        entries: rows
          .filter((row) => !after || row.head.key.headKeyHash > after)
          .map((row) => ({ cursor: row.head.key.headKeyHash, row })),
        exhausted: true,
      }),
    })
    const request = {
      tenantId: 'tenant-1',
      userId: 'actor',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [active.head.key.subject],
      limit: 1,
      scopePage: async () => (assertion: AtomicUnitHydratedAssertion) =>
        assertion.unit.id === denied.unit?.id ? 'OUTSIDE_MAILBOX' : undefined,
    }

    const result = await view.currentContext(request)
    expect(result.units.map((entry) => entry.unit?.id)).toEqual([active.unit?.id])
    expect(result.coverage.otherSourceStateCount).toBe(1)
    expect(result.omittedCount).toBe(1)
    expect(result.limitations).toContain('OUTSIDE_MAILBOX')
    expect(result.continuationRef).toBe(hash(3))
    expect(adapter.readCurrentContextPage).toHaveBeenCalledWith(
      expect.objectContaining({ sourceState: 'all', userId: 'actor' })
    )

    const continued = await view.currentContext({ ...request, after: result.continuationRef })
    expect(continued.units.map((entry) => entry.unit?.id)).toEqual([next.unit?.id])
    expect(continued.coverage.otherSourceStateCount).toBe(0)
    expect(continued.omittedCount).toBe(0)

    const secondStage = await view.currentContext({ ...request, sourceState: 'inactive' })
    expect(secondStage.units.map((entry) => entry.unit?.id)).toEqual([inactive.unit?.id])
    expect(secondStage.coverage.otherSourceStateCount).toBe(2)
    expect(secondStage.omittedCount).toBe(1)
  })

  it('keeps mixed contradictions readable per state and withholds a group with one authorized side', async () => {
    const contested = contestedRow()
    const [active, right] = contested.contestedAssertions!
    const inactive = { ...right!, sourceState: 'inactive' as const }
    const row = { ...contested, contestedAssertions: [active!, inactive], contestedOmittedCount: 0 }
    const { view } = createService({ rows: [row] })
    const request = {
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [row.head.key.subject],
    }

    const activeStage = await view.currentContext(request)
    expect(activeStage.units[0]).toMatchObject({
      contestedAssertions: [active],
      contestedOmittedCount: 0,
      inactiveAssertionCount: 1,
    })
    const inactiveStage = await view.currentContext({ ...request, sourceState: 'inactive' })
    expect(inactiveStage.units[0]).toMatchObject({
      contestedAssertions: [inactive],
      contestedOmittedCount: 0,
      activeAssertionCount: 1,
    })
    expect(inactiveStage.coverage.otherSourceStateCount).toBe(0)
    const all = await view.currentContext({ ...request, sourceState: 'all' })
    expect(all.units[0]?.contestedAssertions).toEqual([active, inactive])

    for (const sourceState of ['active', 'inactive', 'all'] as const) {
      const denied = await view.currentContext({
        ...request,
        sourceState,
        scopePage: async () => (assertion) =>
          assertion.unit.id === inactive.unit.id ? 'OUTSIDE_MAILBOX' : undefined,
      })
      expect(denied.units).toEqual([])
      expect(denied.coverage.otherSourceStateCount).toBe(0)
      expect(denied.omittedCount).toBe(1)
      expect(denied.limitations).toContain('OUTSIDE_MAILBOX')
    }
  })

  it('counts an unauthorized contradiction side as omitted without changing the visible set hash', async () => {
    const contested = contestedRow()
    const readable = { ...contested, contestedOmittedCount: 0 }
    const denied = {
      ...assertion('93', contested.head.key),
      sourceState: 'inactive' as const,
    }
    const { view } = createService({
      rows: [{ ...readable, contestedAssertions: [...readable.contestedAssertions!, denied] }],
    })
    const request = {
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [contested.head.key.subject],
    }

    const result = await view.currentContext({
      ...request,
      scopePage: async () => (assertion) =>
        assertion.unit.id === denied.unit.id ? 'OUTSIDE_MAILBOX' : undefined,
    })
    const baseline = await createService({ rows: [readable] }).view.currentContext(request)

    expect(result.units[0]?.contestedAssertions).toEqual(readable.contestedAssertions)
    expect(result.units[0]?.inactiveAssertionCount).toBe(0)
    expect(result.coverage.otherSourceStateCount).toBe(0)
    expect(result.omittedCount).toBe(1)
    expect(result.unitSetHash).toBe(baseline.unitSetHash)
  })

  it('prioritizes an exact assertion beyond the normal contradiction response bound', async () => {
    const contested = contestedRow()
    const assertions = Array.from({ length: 21 }, (_, index) =>
      assertion(String(index + 1), contested.head.key)
    )
    const { view } = createService({
      rows: [{ ...contested, contestedAssertions: assertions, contestedOmittedCount: 0 }],
    })
    const request = {
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [contested.head.key.subject],
    }
    const exact = assertions[20]!

    const ordinary = await view.currentContext(request)
    expect(ordinary.units[0]?.contestedAssertions).toEqual(assertions.slice(0, 20))
    expect(ordinary.omittedCount).toBe(1)
    const requested = await view.currentContext({
      ...request,
      sourceState: 'all',
      exactUnitIds: [exact.unit.id],
    })
    expect(requested.units[0]?.contestedAssertions).toEqual([exact, ...assertions.slice(0, 19)])
    expect(requested.omittedCount).toBe(1)
  })

  it('counts inactive history separately only after actor scoping', async () => {
    const active = assertion('1')
    const inactive = { ...assertion('2'), sourceState: 'inactive' as const }
    const denied = { ...assertion('3'), sourceState: 'inactive' as const }
    const { view } = createService({
      history: {
        entries: [active, inactive, denied].map((assertion, index) => ({
          cursor: String(index),
          row: { assertion },
        })),
        exhausted: true,
      },
    })
    const request = {
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [active.unit.subject],
      scopePage: async () => (assertion: AtomicUnitHydratedAssertion) =>
        assertion.unit.id === denied.unit.id ? 'OUTSIDE_MAILBOX' : undefined,
    }

    const first = await view.historicalEvents(request)
    expect(first.events.map((event) => event.assertion)).toEqual([active])
    expect(first.omittedCount).toBe(1)
    expect(first.coverage.otherSourceStateCount).toBe(1)
    expect(first.limitations).toContain('OUTSIDE_MAILBOX')
    const second = await view.historicalEvents({ ...request, sourceState: 'inactive' })
    expect(second.events.map((event) => event.assertion)).toEqual([inactive])
    expect(second.omittedCount).toBe(1)
    expect(second.coverage.otherSourceStateCount).toBe(1)
  })

  it('rejects serialized JSON and other non-hash continuation values before persistence', async () => {
    const { view, adapter } = createService({ rows: [] })

    await expect(
      view.currentContext({
        tenantId: 'tenant-1',
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [key('1').subject],
        after: JSON.stringify(key('1')),
      })
    ).rejects.toThrow('32-byte hexadecimal hash')
    expect(adapter.readCurrentContext).not.toHaveBeenCalled()
  })

  it('enforces the one-subject and subject-count bounds', async () => {
    const rows = Array.from({ length: 101 }, (_, index) =>
      activeRow(String(index + 1), hash(index + 1))
    )
    const { view } = createService({ rows })
    const bounded = await view.currentContext({
      tenantId: 'tenant-1',
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [key('1').subject],
      limit: 500,
    })
    expect(bounded.units).toHaveLength(100)
    expect(bounded.continuationRef).toBe(hash(100))

    await expect(
      view.currentContext({
        tenantId: 'tenant-1',
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: Array.from({ length: 21 }, (_, index) => key(String(index + 1)).subject),
      })
    ).rejects.toThrow('at most 20 subjects')
  })
})
