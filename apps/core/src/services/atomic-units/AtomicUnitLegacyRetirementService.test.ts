import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  DisabledAtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Decision,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import {
  AtomicUnitLegacyRetirementService,
  type AtomicUnitLegacyInventoryEntry,
  type AtomicUnitLegacyRetirementRecord,
  type AtomicUnitLegacyRetirementStore,
} from './AtomicUnitLegacyRetirementService'
import {
  ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
  ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
  ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES,
  DurableAtomicUnitLegacyRetirementEvidenceVerifier,
  atomicUnitC15EvidenceArtifactHash,
  atomicUnitC15TrustRegistryHash,
  verifyAtomicUnitC15TrustRegistry,
  type AtomicUnitC15EvidenceArtifactRow,
  type AtomicUnitLegacyRetirementEvidenceVerifier,
} from './AtomicUnitLegacyRetirementEvidence'
import {
  evaluateAtomicUnitC16Fence,
  evaluateAtomicUnitRetentionRestoreReadiness,
  type AtomicUnitRetentionRestoreReadiness,
} from './AtomicUnitAu8RecoveryService'
import { stableHash } from './AtomicUnitStore'

const now = new Date('2026-07-13T16:00:00.000Z')
const readinessNow = new Date(now.getTime() + 36 * 86_400_000)
const tenantId = '10000000-0000-4000-8000-000000000001'
const hash = (character: string) => character.repeat(64)
const buildIdentityHash = hash('b')
const producerKeys = generateKeyPairSync('ed25519')

function scope(): AtomicUnitAu7Scope {
  return {
    tenantId,
    consumerId: 'knowledge-record-reader',
    objectFamily: 'initiative',
    profileId: 'initiative-context-v1',
    labelKey: 'initiative.proposed_target_date',
    sourceClass: 'canonical_source',
    capabilityId: 'atomic-units.legacy-retirement',
    capabilityVersion: '1.0.0',
  }
}

function inventory(): AtomicUnitLegacyInventoryEntry[] {
  const kinds: AtomicUnitLegacyInventoryEntry['kind'][] = [
    'direct_reader',
    'direct_writer',
    'export',
    'deletion',
    'dashboard',
    'failure_injection',
    'fallback_restore',
  ]
  return kinds.map((kind) => ({
    id: `${kind}-1`,
    kind,
    owner: `owner:${kind}`,
    path: `apps/core/src/${kind}.ts`,
    status: 'migrated',
    directAccessCount: 0,
    parity: 'passed',
    evidenceRef: `evidence:${kind}`,
    verifiedAt: new Date(now.getTime() - 86_400_000),
    restorationAvailable: kind === 'fallback_restore',
  }))
}

function evidenceRefs(): string[] {
  return ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES.map(
    (_kind, index) => `70000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
  )
}

function passingEvidenceVerifier(
  verifiedInventory: readonly AtomicUnitLegacyInventoryEntry[] = inventory()
): AtomicUnitLegacyRetirementEvidenceVerifier {
  return {
    verify: vi.fn(async ({ retirementRevision }) => ({
      inventory: verifiedInventory,
      evidencePacketHash: hash('c'),
      buildIdentityHash,
      retirementRevision,
    })),
  }
}

function storeHarness() {
  let current: AtomicUnitLegacyRetirementRecord | null = null
  const history: AtomicUnitLegacyRetirementRecord[] = []
  const store: AtomicUnitLegacyRetirementStore = {
    get: vi.fn().mockImplementation(async () => current),
    compareAndAppend: vi.fn().mockImplementation(async ({ expectedRevision, record }) => {
      if ((current?.revision ?? 0) !== expectedRevision) return null
      current = record
      history.push(record)
      return record
    }),
  }
  return { store, history, current: () => current }
}

function enabledGate() {
  const decision: AtomicUnitAu7Decision = {
    schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
    scope: scope(),
    stage: 'default',
    enabled: true,
    decisionId: '20000000-0000-4000-8000-000000000001',
    decisionRevision: 'decision-v1',
    evidenceHash: hash('a'),
    allowedOperations: ['logical_retirement'],
    decidedBy: 'operator',
  }
  return { resolve: vi.fn().mockResolvedValue(decision) }
}

function retireInput() {
  return {
    scope: scope(),
    requestId: 'retire-request-1',
    expectedRevision: 0,
    evidenceRefs: evidenceRefs(),
    actorId: 'operator-1',
    reasonCode: 'C15_ZERO_READERS_VERIFIED',
  }
}

function trustRegistryProvider() {
  const registry = {
    schema: 'sara.atomic-unit-c15-trusted-producers.v1' as const,
    build_identity_hash: buildIdentityHash,
    producers: [
      {
        producer_id: 'c15-operator-verifier',
        key_id: 'c15-key-1',
        public_key_pem: producerKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        tenant_ids: [tenantId],
        valid_from: new Date(now.getTime() - 7 * 86_400_000).toISOString(),
        valid_until: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
        enabled: true as const,
      },
    ],
  }
  const expectedHash = atomicUnitC15TrustRegistryHash(registry)
  const verified = verifyAtomicUnitC15TrustRegistry({ value: registry, expectedHash })
  return { load: vi.fn(async () => verified) }
}

function durableEvidenceRows(): AtomicUnitC15EvidenceArtifactRow[] {
  return ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES.map((kind, index) => {
    const artifact = {
      schema: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
      evidence_class: kind,
      tenant_id: tenantId,
      object_family: scope().objectFamily,
      retirement_revision: 1,
      retirement_scope_hash: stableHash('atomic-unit-c15-retirement-scope-v1', scope()),
      build_identity_hash: buildIdentityHash,
      captured_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
      fresh_until: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
      validity: 'valid',
      superseded_by: null,
      result: {
        passed: true,
        inventory_id: `${kind}-inventory`,
        owner: `owner:${kind}`,
        path: `apps/core/src/${kind}.ts`,
        status: 'migrated',
        direct_access_count: 0,
        parity: 'passed',
        restoration_available: kind === 'fallback_restore',
      },
    }
    return signedEvidenceRow(evidenceRefs()[index]!, artifact)
  })
}

function signedEvidenceRow(id: string, artifactJson: Record<string, unknown>) {
  const artifactHash = atomicUnitC15EvidenceArtifactHash(artifactJson)
  return {
    id,
    tenantId,
    capabilityId: scope().capabilityId,
    capabilityVersion: scope().capabilityVersion,
    artifactKind: ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND,
    schemaVersion: ATOMIC_UNIT_C15_EVIDENCE_SCHEMA,
    artifactHash,
    artifactJson,
    provenanceJson: {
      schema: 'sara.atomic-unit-c15-evidence-provenance.v1',
      producer_id: 'c15-operator-verifier',
      key_id: 'c15-key-1',
      signature_algorithm: 'ed25519',
      signature_base64: sign(
        null,
        Buffer.from(artifactHash, 'hex'),
        producerKeys.privateKey
      ).toString('base64'),
    },
    createdAt: new Date(now.getTime() - 30 * 60_000),
  } satisfies AtomicUnitC15EvidenceArtifactRow
}

function mutateAndResign(
  row: AtomicUnitC15EvidenceArtifactRow,
  mutate: (artifact: Record<string, any>) => void
): AtomicUnitC15EvidenceArtifactRow {
  const artifact = structuredClone(row.artifactJson) as Record<string, any>
  mutate(artifact)
  return { ...signedEvidenceRow(row.id, artifact), createdAt: row.createdAt }
}

function durableVerifier(rows: readonly AtomicUnitC15EvidenceArtifactRow[]) {
  const store = {
    loadByRefs: vi.fn(async ({ tenantId: requestedTenant, evidenceRefs: requestedRefs }) =>
      rows.filter((row) => row.tenantId === requestedTenant && requestedRefs.includes(row.id))
    ),
  }
  const verifier = new DurableAtomicUnitLegacyRetirementEvidenceVerifier(
    store,
    trustRegistryProvider(),
    () => buildIdentityHash
  )
  return { verifier, store }
}

describe('AtomicUnitLegacyRetirementService', () => {
  it('is default-off and leaves the legacy capability untouched', async () => {
    const persistence = storeHarness()
    const evidence = passingEvidenceVerifier()
    const service = new AtomicUnitLegacyRetirementService(
      new DisabledAtomicUnitAu7GovernanceGate(),
      persistence.store,
      evidence,
      () => now
    )

    await expect(service.retire(retireInput())).rejects.toMatchObject({ code: 'AU7_DEFAULT_OFF' })
    expect(evidence.verify).not.toHaveBeenCalled()
    expect(persistence.history).toHaveLength(0)
  })

  it('logically retires a valid signed durable seven-class packet and revalidates an exact retry', async () => {
    const persistence = storeHarness()
    const evidence = durableVerifier(durableEvidenceRows())
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      evidence.verifier,
      () => now
    )

    const first = await service.retire(retireInput())
    const retry = await service.retire(retireInput())

    expect(first.record).toMatchObject({
      state: 'logically_retired',
      revision: 1,
      fallbackAvailable: true,
      physicalDeletionPerformed: false,
    })
    expect(first.record.inventory.map((entry) => entry.evidenceRef)).toEqual(evidenceRefs())
    expect(retry.exactRetry).toBe(true)
    expect(evidence.store.loadByRefs).toHaveBeenCalledTimes(2)
    expect(persistence.history).toHaveLength(1)
    await expect(service.resolveAccess({ scope: scope(), mode: 'normal' })).resolves.toBe(
      'legacy_logically_retired'
    )
    await expect(
      service.resolveAccess({ scope: scope(), mode: 'emergency_restore' })
    ).resolves.toBe('legacy_allowed')
  })

  it('fails closed when the durable verifier/store is unavailable', async () => {
    const persistence = storeHarness()
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      null as unknown as AtomicUnitLegacyRetirementEvidenceVerifier,
      () => now
    )

    await expect(service.retire(retireInput())).rejects.toThrow('verifier is unavailable')
    expect(persistence.history).toHaveLength(0)
  })

  it('rejects nonzero readers, parity gaps, and stale retirement decisions', async () => {
    for (const entries of [
      inventory().map((entry, index) => (index === 0 ? { ...entry, directAccessCount: 1 } : entry)),
      inventory().map((entry, index) =>
        index === 2 ? { ...entry, parity: 'failed' as const } : entry
      ),
    ]) {
      const persistence = storeHarness()
      const service = new AtomicUnitLegacyRetirementService(
        enabledGate(),
        persistence.store,
        passingEvidenceVerifier(entries),
        () => now
      )
      await expect(service.retire(retireInput())).rejects.toThrow('zero direct access')
      expect(persistence.history).toHaveLength(0)
    }

    const persistence = storeHarness()
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    await service.retire(retireInput())
    await expect(
      service.retire({ ...retireInput(), requestId: 'different-request', expectedRevision: 0 })
    ).rejects.toThrow('stale inventory revision')
    expect(persistence.history).toHaveLength(1)
  })

  it.each([
    {
      name: 'future timestamps',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.captured_at = new Date(now.getTime() + 60_000).toISOString()
          artifact.fresh_until = new Date(now.getTime() + 86_400_000).toISOString()
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'fake refs',
      prepare: () => ({
        rows: durableEvidenceRows(),
        input: {
          ...retireInput(),
          evidenceRefs: ['79999999-0000-4000-8000-000000000001', ...evidenceRefs().slice(1)],
        },
      }),
    },
    {
      name: 'expired freshness',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.captured_at = new Date(now.getTime() - 8 * 86_400_000).toISOString()
          artifact.fresh_until = new Date(now.getTime() - 86_400_000).toISOString()
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'wrong tenant',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.tenant_id = '90000000-0000-4000-8000-000000000001'
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'wrong object family',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.object_family = 'contact'
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'wrong retirement revision',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.retirement_revision = 2
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'wrong build',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.build_identity_hash = hash('9')
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'superseded or invalid records',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.validity = 'invalid'
          artifact.superseded_by = '70000000-0000-4000-8000-000000000099'
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'an invalid class-specific result',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = mutateAndResign(rows[0]!, (artifact) => {
          artifact.result.parity = 'failed'
        })
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'an untrusted producer signature',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = {
          ...rows[0]!,
          provenanceJson: {
            ...(rows[0]!.provenanceJson as Record<string, unknown>),
            producer_id: 'forged-producer',
          },
        }
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'a forged artifact hash',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = { ...rows[0]!, artifactHash: hash('0') }
        return { rows, input: retireInput() }
      },
    },
    {
      name: 'a forged signature',
      prepare: () => {
        const rows = durableEvidenceRows()
        rows[0] = {
          ...rows[0]!,
          provenanceJson: {
            ...(rows[0]!.provenanceJson as Record<string, unknown>),
            signature_base64: Buffer.alloc(64).toString('base64'),
          },
        }
        return { rows, input: retireInput() }
      },
    },
  ])('does not retire from $name', async ({ prepare }) => {
    const attempt = prepare()
    const persistence = storeHarness()
    const evidence = durableVerifier(attempt.rows)
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      evidence.verifier,
      () => now
    )

    await expect(service.retire(attempt.input)).rejects.toThrow()
    expect(persistence.history).toHaveLength(0)
  })

  it('binds an exact retry to the immutable governance decision revision', async () => {
    const persistence = storeHarness()
    const governance = enabledGate()
    const initialDecision = await governance.resolve(scope())
    vi.mocked(governance.resolve)
      .mockResolvedValueOnce(initialDecision)
      .mockResolvedValueOnce(initialDecision)
      .mockResolvedValueOnce({ ...initialDecision, decisionRevision: 'decision-v2' })
    const evidence = passingEvidenceVerifier()
    const service = new AtomicUnitLegacyRetirementService(
      governance,
      persistence.store,
      evidence,
      () => now
    )

    await service.retire(retireInput())
    await expect(service.retire(retireInput())).rejects.toThrow(
      'C15 logical-retirement rollout decision changed before persistence.'
    )
    expect(evidence.verify).toHaveBeenCalledTimes(2)
    expect(persistence.history).toHaveLength(1)
  })

  it('restores retained fallback state with a revision fence and no destructive rollback', async () => {
    const persistence = storeHarness()
    const gate = enabledGate()
    const service = new AtomicUnitLegacyRetirementService(
      gate,
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    await service.retire(retireInput())

    const restored = await service.restore({
      scope: scope(),
      requestId: 'restore-request-1',
      expectedRevision: 1,
      actorId: 'operator-2',
      reasonCode: 'EMERGENCY_RESTORE',
    })
    const retry = await service.restore({
      scope: scope(),
      requestId: 'restore-request-1',
      expectedRevision: 1,
      actorId: 'operator-2',
      reasonCode: 'EMERGENCY_RESTORE',
    })

    expect(restored.record).toMatchObject({
      state: 'restored',
      revision: 2,
      physicalDeletionPerformed: false,
    })
    expect(retry.exactRetry).toBe(true)
    expect(persistence.history).toHaveLength(2)
    expect(gate.resolve).toHaveBeenCalledTimes(4)
    expect(gate.resolve).toHaveBeenLastCalledWith(scope())
  })

  it('fails closed when restore has no exact default rollout decision', async () => {
    const persistence = storeHarness()
    const enabled = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    await enabled.retire(retireInput())
    const hostileResolve = vi.fn(async (requestedScope: AtomicUnitAu7Scope) => ({
      schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
      scope: requestedScope,
      stage: 'disabled' as const,
      enabled: false,
      decisionId: null,
      decisionRevision: null,
      evidenceHash: null,
      allowedOperations: [],
      decidedBy: 'policy' as const,
    }))
    const service = new AtomicUnitLegacyRetirementService(
      { resolve: hostileResolve },
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )

    await expect(
      service.restore({
        scope: scope(),
        requestId: 'restore-hostile-gate',
        expectedRevision: 1,
        actorId: 'operator-2',
        reasonCode: 'EMERGENCY_RESTORE',
      })
    ).rejects.toMatchObject({ code: 'AU7_DEFAULT_OFF' })
    expect(hostileResolve).toHaveBeenCalledOnce()
    expect(hostileResolve).toHaveBeenCalledWith(scope())
    expect(persistence.history).toHaveLength(1)
  })
})

function readiness(
  retirement: AtomicUnitLegacyRetirementRecord,
  overrides: Partial<AtomicUnitRetentionRestoreReadiness> = {}
): AtomicUnitRetentionRestoreReadiness {
  return {
    logicalRetirementRevision: retirement.revision,
    recoveryWindowDays: 30,
    backupRetentionDays: 35,
    recoveryWindowElapsedAt: new Date(now.getTime() + 30 * 86_400_000),
    exportParityVerifiedAt: new Date(readinessNow.getTime() - 50_000),
    deletionParityVerifiedAt: new Date(readinessNow.getTime() - 40_000),
    restoreRehearsedAt: new Date(readinessNow.getTime() - 30_000),
    deletionLedgerReappliedBeforeTraffic: true,
    auditDependenciesCleared: true,
    legalHold: false,
    verifiedBy: 'restore-operator',
    evidenceRefs: ['restore:evidence', 'deletion-ledger:evidence'],
    ...overrides,
  }
}

describe('AU8 retention, restore, and C16 fence', () => {
  it('keeps unknown backup and rehearsal evidence explicit and blocks C16', async () => {
    const persistence = storeHarness()
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    const retirement = (await service.retire(retireInput())).record
    const result = evaluateAtomicUnitRetentionRestoreReadiness({
      retirement,
      readiness: { sourceStatus: 'unknown', observedAt: readinessNow },
      now: readinessNow,
    })
    expect(result.ready).toBe(false)
    if (result.ready) throw new Error('unknown evidence became ready')
    expect(result.reasons).toContain('readiness_evidence_incomplete')
    expect(result.unknownChecks).toContain('backup_retention_below_35_days')
    expect(result.unknownChecks).toContain('restore_did_not_reapply_deletion_ledger')
    const early = evaluateAtomicUnitRetentionRestoreReadiness({
      retirement,
      readiness: { sourceStatus: 'unknown', observedAt: now },
      now,
    })
    expect(early.ready).toBe(false)
    if (early.ready) throw new Error('unknown evidence became ready')
    expect(early.reasons).toContain('recovery_window_not_elapsed')
    expect(early.unknownChecks).not.toContain('recovery_window_not_elapsed')
    expect(evaluateAtomicUnitC16Fence({ retirement, readiness: result })).toEqual({
      status: 'blocked',
      reason: 'retention_restore_not_ready',
    })
  })

  it('blocks readiness when the recovery window or deletion-ledger restore proof is incomplete', async () => {
    const persistence = storeHarness()
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    const retirement = (await service.retire(retireInput())).record

    const result = evaluateAtomicUnitRetentionRestoreReadiness({
      retirement,
      readiness: readiness(retirement, {
        recoveryWindowDays: 29,
        deletionLedgerReappliedBeforeTraffic: false,
      }),
      now: readinessNow,
    })

    expect(result).toEqual({
      ready: false,
      reasons: expect.arrayContaining([
        'recovery_window_below_30_days',
        'restore_did_not_reapply_deletion_ledger',
      ]),
    })
    expect(evaluateAtomicUnitC16Fence({ retirement, readiness: result, approval: null })).toEqual({
      status: 'blocked',
      reason: 'retention_restore_not_ready',
    })
  })

  it('requires a separate exact C16 approval and still executes no physical cleanup', async () => {
    const persistence = storeHarness()
    const service = new AtomicUnitLegacyRetirementService(
      enabledGate(),
      persistence.store,
      passingEvidenceVerifier(),
      () => now
    )
    const retirement = (await service.retire(retireInput())).record
    const ready = evaluateAtomicUnitRetentionRestoreReadiness({
      retirement,
      readiness: readiness(retirement),
      now: readinessNow,
    })
    expect(ready.ready).toBe(true)
    expect(evaluateAtomicUnitC16Fence({ retirement, readiness: ready })).toEqual({
      status: 'blocked',
      reason: 'separate_approval_required',
    })
    if (!ready.ready) throw new Error('Fixture readiness must pass.')

    const invalid = evaluateAtomicUnitC16Fence({
      retirement,
      readiness: ready,
      approval: {
        approvalId: retirement.operationId,
        scope: scope(),
        readinessHash: ready.readinessHash,
        authority: 'physical_cleanup_approver',
        approvedBy: 'cleanup-operator',
        approvedAt: readinessNow,
      },
    })
    expect(invalid).toEqual({ status: 'blocked', reason: 'separate_approval_invalid' })

    const approved = evaluateAtomicUnitC16Fence({
      retirement,
      readiness: ready,
      approval: {
        approvalId: 'c16-separate-approval-1',
        scope: scope(),
        readinessHash: ready.readinessHash,
        authority: 'physical_cleanup_approver',
        approvedBy: 'cleanup-operator',
        approvedAt: readinessNow,
      },
    })
    expect(approved).toEqual({
      status: 'planning_approved',
      approvalId: 'c16-separate-approval-1',
      readinessHash: ready.readinessHash,
      physicalCleanupExecuted: false,
    })
  })
})
