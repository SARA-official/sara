import { describe, expect, it, vi } from 'vitest'
import { Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import {
  decideIdentityCandidate,
  decideMemoryCandidate,
  MemoryFirewallService,
} from './MemoryFirewallService'

function transactionHarness(isTransaction: boolean) {
  const trx = { isTransaction: true } as unknown as Transaction<Database>
  const execute = async (work: (active: Transaction<Database>) => Promise<unknown>) => work(trx)
  const db = {
    isTransaction,
    transaction: () => ({ execute }),
  } as unknown as Kysely<Database>
  return { db, trx, execute }
}

describe('Memory Firewall policy', () => {
  it('opens the transaction wrapper for ordinary database callers', async () => {
    const harness = transactionHarness(false)
    const service = new MemoryFirewallService(harness.db)
    const result = await (
      service as unknown as {
        runInTransaction: <T>(work: (trx: Transaction<Database>) => Promise<T>) => Promise<T>
      }
    ).runInTransaction(async (trx) => trx === harness.trx)

    expect(result).toBe(true)
  })

  it('reuses an active transaction without opening a nested transaction', async () => {
    const harness = transactionHarness(true)
    const service = new MemoryFirewallService(harness.trx)
    const result = await (
      service as unknown as {
        runInTransaction: <T>(work: (trx: Transaction<Database>) => Promise<T>) => Promise<T>
      }
    ).runInTransaction(async (trx) => trx === harness.trx)

    expect(result).toBe(true)
  })

  it('threads a scoped cutoff through job discovery and rejects an empty tenant scope before querying', async () => {
    const where: Array<[string, string, unknown]> = []
    const builder: any = {
      selectAll() {
        return this
      },
      where(column: string, operator: string, value: unknown) {
        where.push([column, operator, value])
        return this
      },
      orderBy() {
        return this
      },
      limit() {
        return this
      },
      execute: vi.fn(async () => []),
    }
    const db = { selectFrom: vi.fn(() => builder) } as unknown as Kysely<Database>
    const service = new MemoryFirewallService(db)
    const recoverExpiredJobs = vi.spyOn(service, 'recoverExpiredJobs').mockResolvedValue(0)
    const sweepDueLifecycle = vi.spyOn(service, 'sweepDueLifecycle').mockResolvedValue(0)
    const sourceCutoff = new Date('2026-09-29T08:20:00.000Z')
    const scope = { tenantIds: ['tenant-owner'], sourceCutoff }

    await service.discoverJobs(8, scope)

    expect(recoverExpiredJobs).toHaveBeenCalledWith(scope)
    expect(sweepDueLifecycle).toHaveBeenCalledWith(50, scope)
    expect(where).toContainEqual(['tenant_id', 'in', ['tenant-owner']])
    expect(where).toContainEqual(['created_at', '>', sourceCutoff])

    const deniedService = new MemoryFirewallService({
      selectFrom: vi.fn(() => {
        throw new Error('denied scope must not query')
      }),
    } as unknown as Kysely<Database>)
    await expect(deniedService.discoverJobs(8, { tenantIds: [] })).resolves.toEqual([])
  })

  it('auto-accepts only a deterministic, scoped identity match with evidence', () => {
    expect(
      decideIdentityCandidate({
        tenant_id: 't1',
        source_ref: 'email:1',
        target_ref: 'person:2',
        tier: 'deterministic',
        score: 1,
        deterministic_key: 'provider:person:2',
        evidence_refs: ['email:1'],
      }).disposition
    ).toBe('auto_accept')
  })

  it('keeps probabilistic and contextual identity matches as candidates', () => {
    for (const tier of ['structured_match', 'contextual_link'] as const) {
      expect(
        decideIdentityCandidate({
          tenant_id: 't1',
          source_ref: 'email:1',
          target_ref: 'person:2',
          tier,
          score: 0.98,
          evidence_refs: ['email:1'],
        }).disposition
      ).toBe('review')
    }
  })

  it('rejects cross-tenant identity and memory candidates', () => {
    expect(
      decideIdentityCandidate({
        tenant_id: 't1',
        source_tenant_id: 't2',
        source_ref: 'email:1',
        target_ref: 'person:2',
        tier: 'deterministic',
        deterministic_key: 'x',
        evidence_refs: ['email:1'],
        score: 1,
      }).reason
    ).toBe('tenant_scope_mismatch')
    expect(
      decideMemoryCandidate({
        tenant_id: 't1',
        source_tenant_ids: ['t2'],
        object_ref_id: 'object:1',
        memory_type: 'fact',
        memory_text: 'A fact',
        evidence_refs: ['email:1'],
        confidence_score: 0.9,
      }).reason
    ).toBe('tenant_scope_mismatch')
  })

  it('never promotes unsupported, contradicted, or injected memory', () => {
    const base = {
      tenant_id: 't1',
      object_ref_id: 'object:1',
      memory_type: 'fact',
      memory_text: 'A fact',
      confidence_score: 0.9,
    }
    expect(decideMemoryCandidate({ ...base, evidence_refs: [] }).reason).toBe('no_evidence')
    expect(
      decideMemoryCandidate({
        ...base,
        evidence_refs: ['email:1'],
        contradiction_refs: ['email:2'],
      }).promotion_allowed
    ).toBe(false)
    expect(
      decideMemoryCandidate({
        ...base,
        evidence_refs: ['email:1'],
        prompt_injection_suspected: true,
      }).reason
    ).toBe('prompt_injection_suspected')
    expect(
      decideMemoryCandidate({
        ...base,
        evidence_refs: ['email:1'],
        secret_value_detected: true,
      }).reason
    ).toBe('credential_secret_detected')
  })

  it('requires review for sensitive memory even with evidence and confirmation', () => {
    for (const category of [
      'health',
      'financial',
      'legal',
      'credential',
      'special_category',
    ] as const) {
      const decision = decideMemoryCandidate({
        tenant_id: 't1',
        object_ref_id: 'object:1',
        memory_type: category,
        memory_text: 'Sensitive fact',
        evidence_refs: ['email:1'],
        confidence_score: 1,
        sensitive_category: category,
        explicit_user_confirmation: true,
      })
      expect(decision.requires_human_review).toBe(true)
      expect(decision.promotion_allowed).toBe(false)
    }
  })
})
