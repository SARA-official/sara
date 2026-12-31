import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import type { PluginActorContext, RunnerClaimCredential } from '@sara/plugin-contracts'

import type { RunnerOffer } from './work-queue'

/**
 * TD-046 S2: Core's registry of the attempts it handed to a runner over RPC.
 *
 * The runner authenticates as a PROCESS with the service credential; what it may do is decided per
 * attempt, here. At claim time Core mints a 32-byte `claim_token`, gives it to the runner once and
 * keeps only its SHA-256, together with the subject it issued the claim for. Every later RPC names
 * `attempt_id` + `claim_token` + `fence`, and Core answers from this entry -- a request never
 * supplies authority, it only proves it holds the claim.
 *
 * - The fence is a Core-wide monotonic counter assigned per claim: a second claim of the same work
 *   (after a deferral or a lost lease) gets a higher fence, and the older holder's calls stop
 *   matching even if it still knows its token.
 * - The lease is Core's: the runner asks for an expiry and Core clamps it to `maxLeaseMs` from now.
 * - The token dies on the terminal commit, on deferral, and when the lease has expired. A dead
 *   entry is kept (bounded) so a late call is refused as "claim rejected", never mistaken for an
 *   unknown attempt that could be re-registered.
 *
 * In memory: like the in-process host this replaces nothing durable (PLAT-101 dispatch rows are
 * still unbuilt). A Core restart forgets every claim, which fails every runner call closed.
 */
export interface RunnerClaimSubject {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly pluginSlug: string
  readonly actor: PluginActorContext
  readonly permissionEpoch: number
  readonly dispatchId: string
  readonly attemptId: string
}

export type RunnerClaimState = 'claimed' | 'running' | 'terminal' | 'lost'

export type RunnerRuntimeCancellationReason =
  | 'user_requested'
  | 'release_revoked'
  | 'installation_disabled'
  | 'system_shutdown'

export interface RunnerClaimEntry {
  readonly subject: RunnerClaimSubject
  readonly runnerId: string
  readonly fence: number
  readonly work: RunnerOffer
  leaseExpiresAt: Date
  state: RunnerClaimState
  cancellation: RunnerRuntimeCancellationReason | null
  /**
   * TD-046 S3: the terminal commit this claim ended with -- the canonical digest of the request and
   * the answer Core gave -- so a runner that retries a commit whose answer it never received gets
   * the same answer again instead of a refusal. Null until committed (and forever after a defer).
   */
  committed: { readonly requestSha256: string; readonly response: unknown } | null
}

export type RunnerClaimRefusal =
  | 'unknown_attempt'
  | 'token_mismatch'
  | 'fence_mismatch'
  | 'claim_terminal'
  | 'lease_expired'

export type RunnerClaimAuthentication =
  | { readonly ok: true; readonly entry: RunnerClaimEntry }
  | { readonly ok: false; readonly reason: RunnerClaimRefusal; readonly attemptId: string }

interface StoredClaim {
  readonly entry: RunnerClaimEntry
  readonly tokenSha256: Buffer
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Dead entries retained so a late call is still recognisably a claim that ended. */
const MAX_RETAINED_ENTRIES = 10_000

export interface RunnerSessionRegistryOptions {
  readonly maxLeaseMs: number
  /** Called once when an entry turns `lost` (lease expiry observed on a call or by the sweep). */
  readonly onLost?: (entry: RunnerClaimEntry) => void
}

export class RunnerSessionRegistry {
  private readonly claims = new Map<string, StoredClaim>()

  private fenceCounter = 0

  constructor(private readonly options: RunnerSessionRegistryOptions) {
    if (!Number.isSafeInteger(options.maxLeaseMs) || options.maxLeaseMs < 1) {
      throw new Error('Runner session registry needs a positive maximum lease.')
    }
  }

  /** The lease Core grants: the requested expiry, never earlier than now, never beyond the cap. */
  clampLease(requested: Date, now: Date): Date {
    const ceiling = now.getTime() + this.options.maxLeaseMs
    const asked = Number.isFinite(requested.getTime()) ? requested.getTime() : ceiling
    return new Date(Math.min(Math.max(asked, now.getTime()), ceiling))
  }

  nextFence(): number {
    this.fenceCounter += 1
    return this.fenceCounter
  }

  /** A fresh claim token: 32 random bytes, lowercase hex. The caller hands it out exactly once. */
  mintClaimToken(): string {
    return randomBytes(32).toString('hex')
  }

  register(input: {
    readonly subject: RunnerClaimSubject
    readonly runnerId: string
    readonly fence: number
    readonly claimToken: string
    readonly leaseExpiresAt: Date
    readonly work: RunnerOffer
  }): RunnerClaimEntry {
    if (this.claims.has(input.subject.attemptId)) {
      throw new Error('Attempt is already registered.')
    }
    const entry: RunnerClaimEntry = {
      subject: Object.freeze({ ...input.subject }),
      runnerId: input.runnerId,
      fence: input.fence,
      work: input.work,
      leaseExpiresAt: input.leaseExpiresAt,
      state: 'claimed',
      cancellation: null,
      committed: null,
    }
    this.claims.set(input.subject.attemptId, {
      entry,
      tokenSha256: sha256(input.claimToken),
    })
    this.evictDead()
    return entry
  }

  /**
   * Checks the presented credential against the entry. The token is compared as a SHA-256 digest
   * with `timingSafeEqual`; the fence exactly. A live entry whose lease has passed turns `lost`
   * here, which is the moment its token dies.
   */
  authenticate(credential: RunnerClaimCredential, now: Date): RunnerClaimAuthentication {
    const attemptId = credential.attempt_id
    const stored = this.claims.get(attemptId)
    const presented = sha256(credential.claim_token)
    if (stored === undefined) {
      // Same work on the refusal path as on the found path.
      timingSafeEqual(presented, presented)
      return { ok: false, reason: 'unknown_attempt', attemptId }
    }
    if (!timingSafeEqual(presented, stored.tokenSha256)) {
      return { ok: false, reason: 'token_mismatch', attemptId }
    }
    const { entry } = stored
    if (credential.fence !== entry.fence) return { ok: false, reason: 'fence_mismatch', attemptId }
    if (entry.state === 'terminal') return { ok: false, reason: 'claim_terminal', attemptId }
    if (entry.state === 'lost') return { ok: false, reason: 'lease_expired', attemptId }
    if (now.getTime() >= entry.leaseExpiresAt.getTime()) {
      entry.state = 'lost'
      this.options.onLost?.(entry)
      return { ok: false, reason: 'lease_expired', attemptId }
    }
    return { ok: true, entry }
  }

  /**
   * A retried terminal commit: the SAME credential (token and fence) of an entry that is already
   * terminal through a commit. Anything else -- unknown, wrong token, wrong fence, live, lost,
   * deferred -- is null, and the caller refuses as before.
   */
  committedEntryFor(credential: RunnerClaimCredential): RunnerClaimEntry | null {
    const stored = this.claims.get(credential.attempt_id)
    if (stored === undefined) return null
    if (!timingSafeEqual(sha256(credential.claim_token), stored.tokenSha256)) return null
    const { entry } = stored
    if (credential.fence !== entry.fence) return null
    return entry.state === 'terminal' && entry.committed !== null ? entry : null
  }

  /**
   * TD-046 S3: turns every live claim whose lease has passed into `lost`. A runner process that died
   * never calls again, so a loss observed only on the next call would never be observed at all;
   * Core's owner of the registry calls this on a timer. Returns the entries it settled.
   */
  sweepExpired(now: Date): RunnerClaimEntry[] {
    const lost: RunnerClaimEntry[] = []
    for (const { entry } of this.claims.values()) {
      if (entry.state !== 'claimed' && entry.state !== 'running') continue
      if (now.getTime() < entry.leaseExpiresAt.getTime()) continue
      entry.state = 'lost'
      this.options.onLost?.(entry)
      lost.push(entry)
    }
    return lost
  }

  /** Terminal: the token is dead from here on. */
  settle(entry: RunnerClaimEntry, state: 'terminal' | 'lost'): void {
    entry.state = state
  }

  /** Requests cancellation of a live claim; the runner learns it on its next renewal. */
  cancel(dispatchId: string, reason: RunnerRuntimeCancellationReason): boolean {
    for (const { entry } of this.claims.values()) {
      if (
        entry.subject.dispatchId === dispatchId &&
        (entry.state === 'claimed' || entry.state === 'running')
      ) {
        entry.cancellation = reason
        return true
      }
    }
    return false
  }

  get(attemptId: string): RunnerClaimEntry | null {
    return this.claims.get(attemptId)?.entry ?? null
  }

  private evictDead(): void {
    if (this.claims.size <= MAX_RETAINED_ENTRIES) return
    for (const [attemptId, { entry }] of this.claims) {
      if (this.claims.size <= MAX_RETAINED_ENTRIES) return
      if (entry.state === 'terminal' || entry.state === 'lost') this.claims.delete(attemptId)
    }
  }
}
