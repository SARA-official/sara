import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { senderSignalQuery } from '../db/repositories/emailMessage'

export { senderSignalQuery }

export interface SenderSignal {
  id: string
  sender: string
  kind: string
  direction: -1 | 0 | 1
}
export interface SenderCounts {
  positive: number
  negative: number
  neutral: number
  kinds: Record<string, number>
  weight?: number
}
export interface SenderWeights {
  email: Record<string, SenderCounts>
  domain: Record<string, SenderCounts>
}
export interface SenderLearningScope {
  tenantId: string
  userId: string
}

/** No inference from free text: notes and snoozes remain visible, neutral signals. */
export function countSenderSignals(signals: SenderSignal[]): SenderWeights {
  const weights: SenderWeights = { email: {}, domain: {} }
  const seen = new Set<string>()
  for (const signal of signals) {
    const sender = signal.sender.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+$/.test(sender) || seen.has(`${signal.id}:${sender}`)) continue
    seen.add(`${signal.id}:${sender}`)
    for (const [group, key] of [
      [weights.email, sender],
      [weights.domain, sender.split('@')[1]],
    ] as const) {
      const counts = (group[key] ??= { positive: 0, negative: 0, neutral: 0, kinds: {} })
      counts[signal.direction > 0 ? 'positive' : signal.direction < 0 ? 'negative' : 'neutral']++
      counts.kinds[signal.kind] = (counts.kinds[signal.kind] ?? 0) + 1
    }
  }
  for (const counts of [...Object.values(weights.email), ...Object.values(weights.domain)]) {
    if (counts.positive + counts.negative + counts.neutral >= 3)
      counts.weight =
        Math.round(Math.max(0.2, Math.min(2, 1 + 0.2 * (counts.positive - counts.negative))) * 10) /
        10
  }
  return weights
}

export async function readSenderSignals(
  db: Kysely<Database>,
  scope: SenderLearningScope & { normalizedSenders?: readonly string[] },
  now = new Date()
) {
  const since = new Date(now.getTime() - 14 * 86400000)
  return (await senderSignalQuery(scope, since, scope.normalizedSenders).execute(db)).rows
}

export class BSenderLearningService {
  constructor(private readonly db: Kysely<Database>) {}

  async profiles(scope: SenderLearningScope, hatId: string) {
    return this.db
      .selectFrom('feed_learning_profile')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('created_by_user_id', '=', scope.userId)
      .where('hat_id', '=', hatId)
      .where('profile_type', '=', 'b_sender_weight')
      .orderBy('version', 'desc')
      .execute()
  }

  async retrain(scope: SenderLearningScope, hatId: string, autoActivate = false) {
    const signals = await readSenderSignals(this.db, scope)
    const weights = countSenderSignals(signals)
    const totals = Object.values(weights.email).reduce(
      (sum, c) => ({
        positive: sum.positive + c.positive,
        negative: sum.negative + c.negative,
        neutral: sum.neutral + c.neutral,
      }),
      { positive: 0, negative: 0, neutral: 0 }
    )
    const sourceEventCount = totals.positive + totals.negative + totals.neutral
    return this.db.transaction().execute(async (trx) => {
      // Serialize versions/activation on the existing hat row; no new lock object or table.
      await trx
        .selectFrom('hats')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', hatId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      const previous = await trx
        .selectFrom('feed_learning_profile')
        .select(['version', 'created_by_user_id', 'status'])
        .where('tenant_id', '=', scope.tenantId)
        .where('hat_id', '=', hatId)
        .where('profile_type', '=', 'b_sender_weight')
        .execute()
      const activate = autoActivate && sourceEventCount >= 20
      if (
        activate &&
        previous.some((p) => p.status === 'active' && p.created_by_user_id !== scope.userId)
      )
        throw new Error('Sender profile slot is active for another user')
      if (activate)
        await trx
          .updateTable('feed_learning_profile')
          .set({ status: 'archived' })
          .where('tenant_id', '=', scope.tenantId)
          .where('hat_id', '=', hatId)
          .where('profile_type', '=', 'b_sender_weight')
          .where('created_by_user_id', '=', scope.userId)
          .where('status', '=', 'active')
          .execute()
      return trx
        .insertInto('feed_learning_profile')
        .values({
          tenant_id: scope.tenantId,
          hat_id: hatId,
          profile_type: 'b_sender_weight',
          version: Math.max(0, ...previous.map((p) => p.version)) + 1,
          status: activate ? 'active' : 'draft',
          source_event_count: sourceEventCount,
          weights_json: weights,
          calibration_json: {
            lookback_days: 14,
            min_sender_signals: 3,
            min_activation_signals: 20,
          },
          metrics_json: totals,
          trained_at: new Date(),
          activated_at: activate ? new Date() : null,
          created_by_user_id: scope.userId,
          created_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    })
  }

  async activate(scope: SenderLearningScope, hatId: string, profileId: string) {
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('hats')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', hatId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      const profile = await trx
        .selectFrom('feed_learning_profile')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .where('hat_id', '=', hatId)
        .where('created_by_user_id', '=', scope.userId)
        .where('profile_type', '=', 'b_sender_weight')
        .where('id', '=', profileId)
        .executeTakeFirst()
      if (!profile) throw new Error('Sender learning profile not found')
      if (profile.source_event_count < 20)
        throw new Error('At least 20 owner signals required for activation')
      const active = await trx
        .selectFrom('feed_learning_profile')
        .select('created_by_user_id')
        .where('tenant_id', '=', scope.tenantId)
        .where('hat_id', '=', hatId)
        .where('profile_type', '=', 'b_sender_weight')
        .where('status', '=', 'active')
        .executeTakeFirst()
      if (active && active.created_by_user_id !== scope.userId)
        throw new Error('Sender profile slot is active for another user')
      await trx
        .updateTable('feed_learning_profile')
        .set({ status: 'archived' })
        .where('tenant_id', '=', scope.tenantId)
        .where('hat_id', '=', hatId)
        .where('created_by_user_id', '=', scope.userId)
        .where('profile_type', '=', 'b_sender_weight')
        .where('status', '=', 'active')
        .where('id', '!=', profileId)
        .execute()
      return trx
        .updateTable('feed_learning_profile')
        .set({ status: 'active', activated_at: new Date() })
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', profileId)
        .where('created_by_user_id', '=', scope.userId)
        .where('profile_type', '=', 'b_sender_weight')
        .returningAll()
        .executeTakeFirstOrThrow()
    })
  }
}

export function ownerSenderSummary(counts?: SenderCounts) {
  if (!counts) return undefined
  return `${counts.positive} positive, ${counts.negative} negative, ${counts.neutral} neutral (${Object.entries(
    counts.kinds
  )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, n]) => `${kind}: ${n}`)
    .join('; ')})`
}

/** S3 places this only on tier-2/3 lines, never in the fixed prompt prefix. */
export function ownerSenderWakeText(assessment: {
  owner_signals?: string
  sender_weight?: number
}) {
  return assessment.owner_signals || assessment.sender_weight !== undefined
    ? `Owner signals for this sender: ${assessment.owner_signals ?? 'no recent direct signals'}${assessment.sender_weight === undefined ? '' : `; weight ${assessment.sender_weight.toFixed(1)}`}.`
    : ''
}
