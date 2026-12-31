/**
 * Distribution and acknowledgement: what was sent, what arrived, and what was actually applied.
 *
 * The distinction this module exists to keep is **delivered is not applied**. A system that folds
 * the two together reports success at the moment of transmission, which is the moment it knows
 * least: the host may have received the command and rejected it, crashed applying it, or applied
 * half of it. Every roll-up here therefore counts `applied` and `delivered` separately, and no path
 * promotes one to the other.
 *
 * A **waiver** is the third outcome, and it is deliberately not a kind of success. It records that a
 * human decided this host does not have to apply this distribution, with a reason and an author.
 * Folding waivers into `applied` would make "we gave up on that host" and "that host is running the
 * new configuration" the same number, which is exactly the number an operator is reading to decide
 * whether it is safe to proceed.
 *
 * Retries are deterministic: the backoff is a function of the attempt number, with no jitter. Jitter
 * is for thundering herds against a shared service; a distribution to a known set of hosts gains
 * nothing from it and loses the ability to say when the next attempt is due — which is the thing an
 * operator asks when a host is stuck.
 *
 * Nothing here reads a clock or performs I/O.
 */

export type HostDistributionState =
  /** Not yet delivered to this host. */
  | 'pending'
  /** Reached the host. Says nothing about whether it took effect. */
  | 'delivered'
  /** The host reported that it applied it. */
  | 'applied'
  /** A human excused this host. Not a success. */
  | 'waived'
  /** The host reported a failure, or the attempts ran out. */
  | 'failed'

export interface Distribution {
  readonly id: string
  readonly commandType: string
  readonly payloadSha256: string
  readonly targets: readonly string[]
  /** When false, delivery completes the distribution and no apply report is expected. */
  readonly requiresAck: boolean
  /** When false, `validateWaiver` refuses every waiver for it. */
  readonly waivable: boolean
  readonly issuedAtMs: number
  readonly maxAttempts: number
  readonly baseBackoffMs: number
}

export interface DeliveryReceipt {
  readonly distributionId: string
  readonly hostId: string
  readonly attempt: number
  readonly deliveredAtMs: number
}

export interface ApplyReport {
  readonly distributionId: string
  readonly hostId: string
  readonly outcome: 'applied' | 'failed'
  readonly atMs: number
  readonly detail?: string
}

export interface Waiver {
  readonly distributionId: string
  readonly hostId: string
  readonly waivedBy: string
  readonly reason: string
  readonly atMs: number
}

export interface DistributionCoverage {
  readonly byHost: ReadonlyMap<string, HostDistributionState>
  readonly deliveredCount: number
  readonly appliedCount: number
  readonly waivedCount: number
  readonly failedCount: number
  /** Hosts that have neither applied nor been waived. The list an operator acts on. */
  readonly outstanding: readonly string[]
  /** True only when every target applied or was waived — or, for an ack-free distribution, arrived. */
  readonly complete: boolean
}

const lastFor = <T extends { readonly hostId: string; readonly atMs?: number }>(
  entries: readonly T[],
  hostId: string
): T | undefined => {
  // Deliberately not `.at(-1)`: the repository compiles against lib ES2020, where it does not exist.
  const mine = entries.filter((entry) => entry.hostId === hostId)
  return mine.length === 0 ? undefined : mine[mine.length - 1]
}

/**
 * Rolls up one distribution.
 *
 * The order of precedence is failure, waiver, apply, delivery. A failure outranks a later delivery
 * because re-delivering something that failed does not unfail it, and a waiver outranks an apply
 * report only in the sense that both close the host — they are counted apart, never merged.
 */
export const distributionCoverage = (
  distribution: Distribution,
  receipts: readonly DeliveryReceipt[],
  reports: readonly ApplyReport[],
  waivers: readonly Waiver[]
): DistributionCoverage => {
  const mine = <T extends { readonly distributionId: string }>(entries: readonly T[]): T[] =>
    entries.filter((entry) => entry.distributionId === distribution.id)
  const myReceipts = mine(receipts)
  const myReports = mine(reports)
  const myWaivers = mine(waivers)

  const byHost = new Map<string, HostDistributionState>()
  for (const hostId of distribution.targets) {
    const report = lastFor(myReports, hostId)
    const waiver = myWaivers.find((entry) => entry.hostId === hostId)
    const hostReceipts = myReceipts.filter((entry) => entry.hostId === hostId)
    const receipt = hostReceipts.length === 0 ? undefined : hostReceipts[hostReceipts.length - 1]
    const attempts = hostReceipts.length

    if (report?.outcome === 'failed') {
      byHost.set(hostId, 'failed')
      continue
    }
    if (waiver !== undefined) {
      byHost.set(hostId, 'waived')
      continue
    }
    if (report?.outcome === 'applied') {
      byHost.set(hostId, 'applied')
      continue
    }
    // An ack is still owed and the retry budget is spent: no later delivery is coming, so this is
    // a failure, not a permanently `delivered` (or, with no receipt at all, `pending`) host.
    if (distribution.requiresAck && attempts >= distribution.maxAttempts) {
      byHost.set(hostId, 'failed')
      continue
    }
    if (receipt !== undefined) {
      // Delivered and, for an ack-free distribution, that is all there is to know.
      byHost.set(hostId, distribution.requiresAck ? 'delivered' : 'applied')
      continue
    }
    byHost.set(hostId, 'pending')
  }

  const states = [...byHost.values()]
  const count = (state: HostDistributionState): number =>
    states.filter((entry) => entry === state).length
  const outstanding = [...byHost.entries()]
    .filter(([, state]) => state !== 'applied' && state !== 'waived')
    .map(([hostId]) => hostId)

  return {
    byHost,
    deliveredCount: count('delivered'),
    appliedCount: count('applied'),
    waivedCount: count('waived'),
    failedCount: count('failed'),
    outstanding,
    complete: outstanding.length === 0,
  }
}

export type WaiverRefusal = 'NOT_WAIVABLE' | 'REASON_REQUIRED' | 'NOT_A_TARGET' | 'ALREADY_APPLIED'

/**
 * Decides whether a waiver may be recorded.
 *
 * A waiver on a host that already applied is refused rather than accepted as a no-op: it would
 * overwrite a fact with an excuse, and someone reading the record later cannot tell which happened.
 */
export const validateWaiver = (
  distribution: Distribution,
  waiver: Waiver,
  reports: readonly ApplyReport[]
): WaiverRefusal | null => {
  if (!distribution.waivable) return 'NOT_WAIVABLE'
  if (waiver.reason.trim().length === 0) return 'REASON_REQUIRED'
  if (!distribution.targets.includes(waiver.hostId)) return 'NOT_A_TARGET'
  const applied = reports.some(
    (report) =>
      report.distributionId === distribution.id &&
      report.hostId === waiver.hostId &&
      report.outcome === 'applied'
  )
  return applied ? 'ALREADY_APPLIED' : null
}

/**
 * When the next attempt is due, or `null` when the attempts are spent.
 *
 * Exponential on the attempt number and nothing else, so two observers computing it from the same
 * record agree — including the one deciding whether a host is late.
 */
export const nextAttemptAtMs = (
  distribution: Distribution,
  lastAttempt: number,
  lastAttemptAtMs: number
): number | null =>
  lastAttempt >= distribution.maxAttempts
    ? null
    : lastAttemptAtMs + distribution.baseBackoffMs * 2 ** (lastAttempt - 1)
