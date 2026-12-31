import { readAtomicReadinessRetry, appendAtomicReadiness, readAtomicReadinessHistoryPage } from '../../db/repositories/atomicUnitReadiness'
import { resolveTenantConnection } from '../../db/connection'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'
import { KyselyAtomicUnitLegacyRetirementStore } from './AtomicUnitAu7Persistence'
import { evaluateAtomicUnitRetentionRestoreReadiness } from './AtomicUnitAu8RecoveryService'
import { AtomicUnitGovernedActionError } from './AtomicUnitGovernedActionCoordinator'
import { canonicalJson, stableHash } from './AtomicUnitStore'

const evidenceSchema = z.object({
  sourceStatus: z.literal('unknown'),
  observedAt: z.coerce.date(),
  retiredAt: z.coerce.date().nullable(),
  backupVerifiedAt: z.null(),
  restoreRehearsedAt: z.null(),
})
const resultSchema = z.object({
  ready: z.literal(false),
  reasons: z.array(z.string().min(1)).min(1),
  unknownChecks: z.array(z.string().min(1)),
})
const rowSchema = z.object({
  id: z.string().uuid(),
  retirement_revision: z.coerce.number().int().positive(),
  request_id: z.string().min(1),
  actor_id: z.string().min(1),
  source_status: z.literal('unknown'),
  evidence_json: evidenceSchema,
  result_json: resultSchema,
  result_hash: z.string().regex(/^[a-f0-9]{64}$/),
  recorded_at: z.coerce.date(),
})

export interface AtomicUnitAu8ReadinessSnapshot {
  readonly id: string
  readonly retirementRevision: number
  readonly requestId: string
  readonly actorId: string
  readonly sourceStatus: 'unknown'
  readonly evidence: z.infer<typeof evidenceSchema>
  readonly result: z.infer<typeof resultSchema>
  readonly resultHash: string
  readonly recordedAt: Date
}

export interface AtomicUnitAu8ReadinessPort {
  recordUnverified(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly expectedRevision: number
    readonly requestId: string
    readonly actorId: string
  }): Promise<{ readonly snapshot: AtomicUnitAu8ReadinessSnapshot; readonly exactRetry: boolean }>
  read(scope: AtomicUnitAu7Scope): Promise<{
    readonly currentRetirementRevision: number | null
    readonly currentReadinessId: string | null
    readonly snapshots: readonly AtomicUnitAu8ReadinessSnapshot[]
  }>
}

export class KyselyAtomicUnitAu8ReadinessStore implements AtomicUnitAu8ReadinessPort {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly retirementStore: KyselyAtomicUnitLegacyRetirementStore,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async recordUnverified(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly expectedRevision: number
    readonly requestId: string
    readonly actorId: string
  }): Promise<{ readonly snapshot: AtomicUnitAu8ReadinessSnapshot; readonly exactRetry: boolean }> {
    const scopeHash = stableHash('atomic-unit-legacy-retirement-scope-v1', input.scope)
    return resolveTenantConnection(input.scope.tenantId).transaction().execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeHash}, 0))`.execute(
        transaction
      )
      const retirement = await this.retirementStore.get(input.scope, transaction)
      if (!retirement || retirement.state !== 'logically_retired') {
        throw new AtomicUnitGovernedActionError(
          'legacy_not_logically_retired',
          'AU8 readiness requires a current logical retirement.',
          409
        )
      }
      if (retirement.revision !== input.expectedRevision) {
        throw new AtomicUnitGovernedActionError(
          'retirement_revision_mismatch',
          'AU8 readiness revision is stale.',
          409
        )
      }
      const prior = await readAtomicReadinessRetry(transaction, input, scopeHash)
      if (prior.rows[0]) {
        const snapshot = parseRow(prior.rows[0])
        if (
          snapshot.retirementRevision !== input.expectedRevision ||
          snapshot.actorId !== input.actorId
        ) {
          throw new Error('AU8 readiness request ID conflicts with an earlier observation.')
        }
        return { snapshot, exactRetry: true }
      }
      const observedAt = this.clock()
      const evidence = {
        sourceStatus: 'unknown' as const,
        observedAt,
        retiredAt: retirement.retiredAt,
        backupVerifiedAt: null,
        restoreRehearsedAt: null,
      }
      const evaluated = evaluateAtomicUnitRetentionRestoreReadiness({
        retirement,
        readiness: { sourceStatus: 'unknown', observedAt },
        now: observedAt,
      })
      if (evaluated.ready || !evaluated.unknownChecks) {
        throw new Error('AU8 unknown-source evaluation did not fail closed.')
      }
      const result = {
        ready: false as const,
        reasons: [...evaluated.reasons],
        unknownChecks: [...evaluated.unknownChecks],
      }
      const resultHash = createHash('sha256')
        .update(
          canonicalJson({
            scope: input.scope,
            retirementRevision: retirement.revision,
            evidence,
            result,
          })
        )
        .digest('hex')
      const inserted = await appendAtomicReadiness(transaction, input, scopeHash, retirement.revision, randomUUID(), canonicalJson(evidence), canonicalJson(result), resultHash)
      if (inserted.rows[0]) return { snapshot: parseRow(inserted.rows[0]), exactRetry: false }
      throw new Error('AU8 readiness append was not persisted.')
    })
  }

  async read(scope: AtomicUnitAu7Scope): Promise<{
    readonly currentRetirementRevision: number | null
    readonly currentReadinessId: string | null
    readonly snapshots: readonly AtomicUnitAu8ReadinessSnapshot[]
  }> {
    const scopeHash = stableHash('atomic-unit-legacy-retirement-scope-v1', scope)
    return resolveTenantConnection(scope.tenantId).transaction().execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeHash}, 0))`.execute(
        transaction
      )
      const retirement = await this.retirementStore.get(scope, transaction)
      const snapshots: AtomicUnitAu8ReadinessSnapshot[] = []
      let after: string | null = null
      do {
        const page = await readAtomicReadinessHistoryPage(transaction, scope, scopeHash, after)
        snapshots.push(...page.rows.map(parseRow))
        after = page.next
      } while (after)
      const current =
        retirement?.state === 'logically_retired'
          ? snapshots.find((snapshot) => snapshot.retirementRevision === retirement.revision)
          : undefined
      return {
        currentRetirementRevision: retirement?.revision ?? null,
        currentReadinessId: current?.id ?? null,
        snapshots,
      }
    })
  }
}

function parseRow(value: unknown): AtomicUnitAu8ReadinessSnapshot {
  const row = rowSchema.parse(value)
  return {
    id: row.id,
    retirementRevision: row.retirement_revision,
    requestId: row.request_id,
    actorId: row.actor_id,
    sourceStatus: row.source_status,
    evidence: row.evidence_json,
    result: row.result_json,
    resultHash: row.result_hash,
    recordedAt: row.recorded_at,
  }
}
