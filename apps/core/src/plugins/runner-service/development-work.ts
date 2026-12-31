import { randomUUID } from 'node:crypto'

import type { JsonValue } from '@sara/plugin-contracts'
import { SystemClock } from '@sara/plugin-runner'

import { createDevelopmentBrokerPorts } from '../runner-host/broker-ports'
import {
  buildDevelopmentClaim,
  developmentStandInGrants,
  resolveClaimGrants,
} from '../runner-host/claim'
import type { DevelopmentPluginRunOptions } from '../runner-host/index'
import {
  loadDevelopmentPluginRelease,
  type DevelopmentPluginIdentity,
  type DevelopmentPluginRelease,
} from '../runner-host/release-bundle'

import type { InMemoryRunnerWorkQueue, RunnerOffer, RunnerWorkSettlement } from './work-queue'

const INVOCATION_DEADLINE_MS = 30_000
const SCRATCH_QUOTA_BYTES = 8 * 1024 * 1024
const SCRATCH_QUOTA_FILES = 256

export interface EnqueuedDevelopmentRun {
  readonly workId: string
  /** The release the runner resolves locally (release resolution is runner-local, D5). */
  readonly release: DevelopmentPluginRelease
  /** Resolves when a runner commits the outcome, or when its lease is lost. */
  readonly settled: Promise<RunnerWorkSettlement>
}

/**
 * Offers one development plugin run to a runner over RPC -- the same claim, grants and Core-side
 * broker authority `runDevelopmentPluginOnce` composes in process, but pulled by a runner through
 * `claims/next` instead of handed to an in-process supervisor.
 *
 * Grants are read now (a refused installation throws here, before anything is queued); the claim
 * itself is built when a runner pulls it, because only then does Core know the claim token, the
 * runner id and the lease it grants.
 */
export const enqueueDevelopmentPluginRun = async (
  queue: InMemoryRunnerWorkQueue,
  identity: DevelopmentPluginIdentity,
  input: JsonValue,
  options: DevelopmentPluginRunOptions = {}
): Promise<EnqueuedDevelopmentRun> => {
  const permissionStore =
    options.permissionStore ?? options.installation?.permissionStoreFor(identity.ids.tenant)
  const grants =
    permissionStore === undefined
      ? developmentStandInGrants(identity)
      : await resolveClaimGrants(permissionStore, identity, options.actorId ?? null)
  const release = await loadDevelopmentPluginRelease(identity)
  const clock = new SystemClock()
  const broker = createDevelopmentBrokerPorts(clock, {
    storage: options.storage ?? options.installation?.storage,
    permissions: options.installation?.permissionReauthorization,
  })
  let settle!: (settlement: RunnerWorkSettlement) => void
  const settled = new Promise<RunnerWorkSettlement>((resolve) => {
    settle = resolve
  })
  const item: RunnerOffer = {
    id: randomUUID(),
    build: ({ claimToken, now, runnerId, leaseDurationMs }) =>
      buildDevelopmentClaim({
        release,
        input,
        now,
        runnerId,
        claimToken,
        leaseDurationMs,
        deadlineMs: INVOCATION_DEADLINE_MS,
        scratchQuotaBytes: SCRATCH_QUOTA_BYTES,
        scratchQuotaFiles: SCRATCH_QUOTA_FILES,
        grants,
        actorUserId: options.actorId ?? null,
      }),
    brokers: {
      permissions: broker.permissions,
      storageScopes: broker.storageScopes,
      storage: broker.storage,
      secrets: broker.secrets,
      core: broker.core,
    },
    releaseAttestation: release.attestation,
    settle: (settlement) => settle(settlement),
  }
  queue.enqueue(item)
  return { workId: item.id, release, settled }
}
