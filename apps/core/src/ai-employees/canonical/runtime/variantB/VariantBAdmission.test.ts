import { describe, expect, it } from 'vitest'
import { executeVariantBOnDemandRead, type VariantBSnapshot } from './onDemandRead'

const principal = { tenantId: 'tenant-a', userId: 'user-a', roles: ['sara'], owner: false }
const otherUser = { ...principal, userId: 'user-b' }

function canonicalSnapshot(): VariantBSnapshot {
  const revision = 'rev-canonical-1'
  return {
    state: 'ready',
    revision,
    digest: 'digest-canonical-1',
    admission: {
      reader: 'canonical_chat_memory_read',
      readerInput: { tenantId: 'tenant-a', userId: 'user-a', threadId: 'thread-a', turnId: 'turn-a', sessionId: 'session-a' },
      barriers: ['rls_tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role'],
      revision,
    },
    objects: [{
      ref: 'atomic_unit:rule-a',
      store: 'rule',
      tenantId: 'tenant-a',
      revision,
      title: 'Regel A',
      body: 'RULE_BODY_A',
      provenance: { sourceType: 'chat.stable_constraint', sourceRef: 'atomic_unit:rule-a', observedAt: '2026-12-20T10:00:00Z' },
    }],
  }
}

describe('Variant B canonical snapshot admission proof (RED first)', () => {
  it('serves objects admitted by the canonical memory read without synthetic security flags', () => {
    const result = executeVariantBOnDemandRead({
      principal,
      request: { kind: 'all', question: 'Regel?', limit: 5 },
      snapshot: canonicalSnapshot(),
    })
    expect(result.status).toBe('ready')
    expect(result.records.map(record => record.ref)).toEqual(['atomic_unit:rule-a'])
    expect(result.coverage.withheld).toBe(0)
  })

  it('fails closed for another user or an unproven snapshot instead of treating flags as absent-safe', () => {
    const other = executeVariantBOnDemandRead({
      principal: otherUser,
      request: { kind: 'all', question: 'Regel?', limit: 5 },
      snapshot: canonicalSnapshot(),
    })
    expect(other.status).toBe('ready')
    expect(other.records).toEqual([])
    expect(other.coverage.withheld).toBe(1)
    expect(other.coverage.byReason.visibility).toBe(1)
    expect(other.coverage.absenceClaimAllowed).toBe(false)

    const unproven = canonicalSnapshot()
    unproven.admission = undefined
    const unprovenResult = executeVariantBOnDemandRead({
      principal,
      request: { kind: 'all', question: 'Regel?', limit: 5 },
      snapshot: unproven,
    })
    expect(unprovenResult.records).toEqual([])
    expect(unprovenResult.coverage.withheld).toBe(1)
    expect(unprovenResult.coverage.absenceClaimAllowed).toBe(false)
  })
})
