import { createHash } from 'node:crypto'

/**
 * In-process cache for the contact list's per-contact mail metrics (interim step; the durable
 * answer is a maintained per-contact metrics table).
 *
 * What is cached is only the result of the mail pass: one row per contact with its inbound,
 * outbound and total message counts, the newest message time and who sent it. Sorting, view
 * filters, paging, rail counts and every clock-relative bucket ("gone quiet", "this week") are
 * still computed by the list statement on every request, from these rows.
 *
 * An entry is filled on demand, by the list request that finds nothing reusable. Nothing
 * recomputes in the background and nothing is warmed up.
 *
 * It is reused only while the sources it was computed from are provably unchanged. The list read
 * measures three revisions inside its own repeatable-read snapshot and the database itself decides
 * whether the stored rows still apply:
 *
 *  - `epoch`: the tenant's `board_query_epoch`, which a deferred trigger advances in the same
 *    transaction as any insert, update or delete of an `email_message` row of that tenant. Equal
 *    epochs mean the tenant's mail is unchanged. It also advances for unrelated work (tasks,
 *    notes, ...), so a different epoch does not by itself mean the mail changed;
 *  - `mailRevision`: row count plus a hash over exactly the columns the mail pass reads (id,
 *    message key, timestamps, sender, recipients) of exactly the messages it reads. It is only
 *    computed when the epoch moved, and tells an unrelated epoch bump or a sync that rewrote a
 *    message unchanged (reuse) from a real mail change (recompute);
 *  - `addressRevision`: a digest of every (contact, e-mail address) pair of the tenant's active
 *    contacts, so an added, removed, merged, trashed or restored contact or address recomputes.
 *
 * One entry is kept per scope. The scope key is derived from server-side identity only: tenant,
 * principal (the mailbox owner) and the principal's active mail accounts.
 */

/**
 * Time backstop: how long an entry is reused on the strength of the tenant epoch alone.
 *
 * The epoch is cheap (one primary-key read) but it is a trigger: a bulk load that runs with
 * triggers disabled would change mail without advancing it. So once an entry has not been checked
 * against the mail itself for this long, the next read does not accept an equal epoch; it hashes
 * the mail pass's inputs again and keeps the entry only if they are unchanged. The mail pass runs
 * when they differ, never because time passed: no clock-relative value is inside the cached rows,
 * so nothing in an entry becomes wrong merely by ageing. 15 minutes was the owner's upper bound
 * for the interval (2026-10-08); a shorter one would only add input hashing (~130 ms for 19,100
 * messages), a longer one would widen the only window in which a missed trigger could show.
 */
export const MAIL_METRIC_CACHE_MAX_AGE_MS = 15 * 60_000
/** One entry per (tenant, principal, mail accounts); least recently used scopes go first. */
export const MAIL_METRIC_CACHE_MAX_ENTRIES = 500
/** Bound on the serialized rows held by all entries together. */
export const MAIL_METRIC_CACHE_MAX_BYTES = 32 * 1024 * 1024
/** A single result above this is used for its own request and not kept. */
export const MAIL_METRIC_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024

export interface MailMetricCacheEntry {
  readonly epoch: string | null
  readonly mailRevision: string
  readonly addressRevision: string
  /** JSON array of the metric rows, exactly as the database produced them. */
  readonly metricsJson: string
  readonly bytes: number
  /** When the mail pass produced these rows. */
  readonly computedAt: number
  /** When the rows were last checked against the mail itself (computed, or inputs re-hashed). */
  readonly verifiedAt: number
}

/** What the revision probe returned; `metrics` is null when the database found the entry reusable. */
export interface MailMetricProbe {
  readonly epoch: string | null
  readonly mailRevision: string
  readonly addressRevision: string
  readonly metrics: readonly unknown[] | null
}

/**
 * `hit`: the tenant epoch was unchanged. `revalidated`: the epoch moved but the mail and the
 * addresses did not. `miss`: the mail pass ran. `bypass`: the cache took no part in this read.
 */
export type MailMetricCacheOutcome = 'hit' | 'revalidated' | 'miss' | 'bypass'

export interface MailMetricCacheResult {
  readonly outcome: MailMetricCacheOutcome
  /** The rows to read mail metrics from, or null to run the mail pass inline. */
  readonly metricsJson: string | null
  readonly entryBytes: number | null
  readonly computedAt: number | null
}

export interface MailMetricCacheTicket {
  /** The entry this request may reuse, if the database confirms its revisions. */
  readonly candidate: MailMetricCacheEntry | null
  /** False once the candidate is past the backstop: its inputs are then hashed again. */
  readonly trustEpoch: boolean
  /** True when this request waited for another one of the same scope to finish first. */
  readonly waited: boolean
  /** Must be called exactly once per ticket, whatever happened to the probe. */
  readonly release: () => void
}

export function mailMetricScopeKey(
  tenantId: string,
  principalId: string,
  accountIds: readonly string[],
  family: 'contacts' | 'company-mail' = 'contacts'
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        family === 'contacts' ? 'contacts.mail-metrics.v1' : 'contacts.company-mail-metrics.v1',
        tenantId,
        principalId,
        [...accountIds].sort(),
      ])
    )
    .digest('hex')
}

export class MailMetricCache {
  /** Insertion order is recency order: a used entry is re-inserted at the end. */
  private readonly entries = new Map<string, MailMetricCacheEntry>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private bytes = 0

  /**
   * Opens one read of a scope. While another read of the same scope is running its probe (and
   * possibly the mail pass), this one waits for it and then finds that read's entry, so a burst
   * of requests runs the mail pass once.
   */
  async begin(scopeKey: string, now = Date.now()): Promise<MailMetricCacheTicket> {
    const running = this.inFlight.get(scopeKey)
    if (running) {
      // The leader always resolves, also when its read failed; this read then probes on its own.
      await running
      return { ...this.offer(scopeKey, now), waited: true, release: () => undefined }
    }
    let finish: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    this.inFlight.set(scopeKey, gate)
    let released = false
    return {
      ...this.offer(scopeKey, now),
      waited: false,
      release: () => {
        if (released) return
        released = true
        if (this.inFlight.get(scopeKey) === gate) this.inFlight.delete(scopeKey)
        finish()
      },
    }
  }

  /** Applies what the database decided: reuse the candidate, or keep the freshly computed rows. */
  settle(
    scopeKey: string,
    ticket: Pick<MailMetricCacheTicket, 'candidate' | 'trustEpoch'>,
    probe: MailMetricProbe,
    now = Date.now()
  ): MailMetricCacheResult {
    const { candidate } = ticket
    if (probe.metrics === null) {
      // The database only answers "reusable" for the revisions it was handed, so this must be
      // the candidate; anything else is not a result this cache can vouch for.
      if (
        !candidate ||
        candidate.mailRevision !== probe.mailRevision ||
        candidate.addressRevision !== probe.addressRevision
      )
        return { outcome: 'bypass', metricsJson: null, entryBytes: null, computedAt: null }
      // An equal epoch only counted if this read was allowed to rely on it; otherwise the
      // database hashed the mail itself and found it unchanged.
      const sameEpoch = ticket.trustEpoch && probe.epoch !== null && probe.epoch === candidate.epoch
      if (!sameEpoch && this.entries.get(scopeKey) === candidate) {
        // Remember the epoch this check held for, so the next read of an unchanged mailbox is a
        // plain hit, and that the rows were just checked against the mail.
        this.store(scopeKey, { ...candidate, epoch: probe.epoch, verifiedAt: now })
      } else {
        this.touch(scopeKey, candidate)
      }
      return {
        outcome: sameEpoch ? 'hit' : 'revalidated',
        metricsJson: candidate.metricsJson,
        entryBytes: candidate.bytes,
        computedAt: candidate.computedAt,
      }
    }
    const metricsJson = JSON.stringify(probe.metrics)
    const bytes = Buffer.byteLength(metricsJson)
    if (bytes <= MAIL_METRIC_CACHE_MAX_ENTRY_BYTES) {
      this.store(scopeKey, {
        epoch: probe.epoch,
        mailRevision: probe.mailRevision,
        addressRevision: probe.addressRevision,
        metricsJson,
        bytes,
        computedAt: now,
        verifiedAt: now,
      })
    } else {
      this.drop(scopeKey)
    }
    return { outcome: 'miss', metricsJson, entryBytes: bytes, computedAt: now }
  }

  drop(scopeKey: string): void {
    const existing = this.entries.get(scopeKey)
    if (!existing) return
    this.bytes -= existing.bytes
    this.entries.delete(scopeKey)
  }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes }
  }

  private offer(
    scopeKey: string,
    now: number
  ): Pick<MailMetricCacheTicket, 'candidate' | 'trustEpoch'> {
    const candidate = this.entries.get(scopeKey) ?? null
    const age = candidate ? now - candidate.verifiedAt : 0
    return { candidate, trustEpoch: age >= 0 && age <= MAIL_METRIC_CACHE_MAX_AGE_MS }
  }

  private touch(scopeKey: string, entry: MailMetricCacheEntry): void {
    if (this.entries.get(scopeKey) !== entry) return
    this.entries.delete(scopeKey)
    this.entries.set(scopeKey, entry)
  }

  private store(scopeKey: string, entry: MailMetricCacheEntry): void {
    this.drop(scopeKey)
    this.entries.set(scopeKey, entry)
    this.bytes += entry.bytes
    for (const [key, oldest] of this.entries) {
      if (
        this.entries.size <= MAIL_METRIC_CACHE_MAX_ENTRIES &&
        this.bytes <= MAIL_METRIC_CACHE_MAX_BYTES
      )
        break
      if (key === scopeKey) continue
      this.bytes -= oldest.bytes
      this.entries.delete(key)
    }
  }
}

/** One cache per Core process. A second process (another environment, a worker) has its own. */
export const mailMetricCache = new MailMetricCache()

/** `CONTACTS_MAIL_METRIC_CACHE=off` makes every list read run the mail pass inline again. */
export function mailMetricCacheEnabled(): boolean {
  return process.env.CONTACTS_MAIL_METRIC_CACHE !== 'off'
}
