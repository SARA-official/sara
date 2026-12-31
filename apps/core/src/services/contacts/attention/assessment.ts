import { createHash } from 'node:crypto'

export const WAITING_POLICY_VERSION = 'contacts.waiting.v1' as const
export type WaitingValue = 'us' | 'them' | 'none'
export type Quality = 'complete' | 'partial' | 'unknown'

/**
 * Who stated this assessment. `manual` is a person's own decision and always wins; `canonical` is
 * an unambiguous task/approval status; `rule_v1` is the no-cost rule assessor of decision D3,
 * which reads the conversation itself. The order below is the order of authority.
 */
export type WaitingSource = 'manual' | 'canonical' | 'rule_v1'

const SOURCE_RANK: Record<WaitingSource, number> = { manual: 0, canonical: 1, rule_v1: 2 }

export interface WaitingEvidence {
  threadId: string
  accountId: string
  sourceVersion: string
  value: WaitingValue
  reasonCode: string
  evidenceRefs: readonly string[]
  ownerRef: string | null
  waitingSince: string | null
  nextDueAt: string | null
  source: WaitingSource
  version: number
  validFrom: string
  validUntil: string | null
  assessedSourceVersion: string
}

export interface ScopedThread {
  id: string
  accountId: string
  sourceVersion: string
  lastSender: 'us' | 'them' | null // Deliberately never used to decide obligation.
}

export interface WaitingAssessment {
  value: WaitingValue | null
  quality: Quality
  counts: { us: number; them: number; none: number; unknown: number }
  bothSides: boolean
  waitingSince: string | null
  nextDueAt: string | null
  reasonCode: string | null
  evidenceRefs: string[]
  source: WaitingSource | null
  policyVersion: typeof WAITING_POLICY_VERSION
  inputVersion: string
  perspective: { kind: 'user'; actorRef: string; accountScope: readonly string[] }
}

export function assessWaiting(input: {
  principalId: string
  accountIds: readonly string[]
  threads: readonly ScopedThread[]
  evidence: readonly WaitingEvidence[]
  coverage: Quality
  evaluatedAt: string
}): WaitingAssessment {
  const accounts = [...new Set(input.accountIds)].sort()
  const eligible = new Set(accounts)
  const threads = [
    ...new Map(
      input.threads
        .filter((thread) => eligible.has(thread.accountId))
        .map((thread) => [`${thread.accountId}:${thread.id}`, thread])
    ).values(),
  ].sort((a, b) => a.accountId.localeCompare(b.accountId) || a.id.localeCompare(b.id))
  const counts = { us: 0, them: 0, none: 0, unknown: 0 }
  const accepted: WaitingEvidence[] = []
  const refs = new Set<string>()
  let stale = false
  for (const thread of threads) {
    const candidates = input.evidence.filter(
      (item) =>
        item.threadId === thread.id &&
        item.accountId === thread.accountId &&
        item.evidenceRefs.length > 0 &&
        item.validFrom <= input.evaluatedAt &&
        (item.validUntil === null || item.validUntil > input.evaluatedAt) &&
        (item.value === 'none' ||
          (item.value === 'us' && item.ownerRef === input.principalId) ||
          (item.value === 'them' && item.ownerRef !== null && item.ownerRef !== input.principalId))
    )
    // Authority first (a manual assessment always wins over a derived one), then the newest
    // version of that authority, then the most recent validity start.
    candidates.sort(
      (a, b) =>
        SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
        b.version - a.version ||
        b.validFrom.localeCompare(a.validFrom)
    )
    const chosen = candidates[0]
    if (!chosen) {
      counts.unknown++
      continue
    }
    counts[chosen.value]++
    accepted.push(chosen)
    chosen.evidenceRefs.forEach((ref) => refs.add(ref))
    if (chosen.assessedSourceVersion !== thread.sourceVersion) stale = true
  }
  const unknown = counts.unknown > 0 || input.coverage !== 'complete' || stale
  const value = counts.us ? 'us' : counts.them ? 'them' : unknown ? null : 'none'
  const quality: Quality = value === null ? 'unknown' : unknown ? 'partial' : 'complete'
  const relevant = accepted.filter((item) => item.value === value)
  const sortedDates = (values: Array<string | null>) =>
    values.filter((date): date is string => date !== null).sort()
  const inputVersion = createHash('sha256')
    .update(
      JSON.stringify([
        WAITING_POLICY_VERSION,
        input.principalId,
        accounts,
        input.coverage,
        threads.map((thread) => [thread.accountId, thread.id, thread.sourceVersion]),
        accepted.map((item) => [
          item.threadId,
          item.accountId,
          item.version,
          item.assessedSourceVersion,
        ]),
      ])
    )
    .digest('hex')
  return {
    value,
    quality,
    counts,
    bothSides: counts.us > 0 && counts.them > 0,
    waitingSince: sortedDates(relevant.map((item) => item.waitingSince))[0] ?? null,
    nextDueAt: sortedDates(relevant.map((item) => item.nextDueAt))[0] ?? null,
    reasonCode: stale
      ? 'assessment_stale'
      : value === null
        ? 'source_incomplete'
        : (relevant[0]?.reasonCode ?? null),
    evidenceRefs: [...refs].sort(),
    source: relevant.length
      ? relevant.map((item) => item.source).sort((a, b) => SOURCE_RANK[a] - SOURCE_RANK[b])[0]!
      : null,
    policyVersion: WAITING_POLICY_VERSION,
    inputVersion,
    perspective: { kind: 'user', actorRef: input.principalId, accountScope: accounts },
  }
}

export interface AttentionCandidate {
  id: string
  reason: 'due_task' | 'decision' | 'approval' | 'confirmation' | 'follow_up'
  priority: number
  ownerRef: string
  dueAt: string | null
  createdAt: string
  evidenceRefs: readonly string[]
  action: { type: string; target: string } | null
  lifecycle: 'open' | 'done' | 'cancelled'
  scope: { tenantId: string; contactId: string; principalId: string }
}

export function needsAttention(
  candidates: readonly AttentionCandidate[],
  scope: AttentionCandidate['scope']
): AttentionCandidate[] {
  return candidates
    .filter(
      (item) =>
        item.lifecycle === 'open' &&
        item.ownerRef === scope.principalId &&
        item.scope.tenantId === scope.tenantId &&
        item.scope.contactId === scope.contactId &&
        item.scope.principalId === scope.principalId &&
        item.evidenceRefs.length > 0 &&
        Boolean(item.action?.type && item.action.target) &&
        (item.reason === 'decision' ||
          item.reason === 'approval' ||
          item.reason === 'confirmation' ||
          Boolean(item.dueAt))
    )
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        (a.dueAt ?? '\uffff').localeCompare(b.dueAt ?? '\uffff') ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id)
    )
}
