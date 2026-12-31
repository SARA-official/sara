import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, opendir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type {
  CapabilityRpcResponse,
  CoreReleaseVerificationAttestation,
  JsonValue,
  PluginInvocationEnvelope,
} from '@sara/plugin-contracts'
import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  CoreReleaseVerificationAttestationSchema,
  sha256BundleSignaturePayloadV1,
  sha256CanonicalJson,
  sha256CoreReleaseVerificationAttestationV1,
  serializedJsonBytes,
} from '@sara/plugin-contracts'

import type { BrokerPorts } from '../src/brokers/types'
import { SystemClock } from '../src/clock'
import { RunnerFault } from '../src/fault'
import { DetachedNodeProcess } from '../src/node-process'
import type {
  AttemptCompletion,
  AttemptLogPort,
  AtomicOutcomePort,
  AuditPort,
  CapabilityBrokerPort,
  ClaimedAttempt,
  DispatchAttemptRepositoryPort,
  HardQuotaScratchPort,
  RunnerConcurrencyLease,
  ScratchDirectory,
  ScratchUsage,
} from '../src/ports'
import { RunnerSupervisor } from '../src/supervisor'
import { contextInput, createPorts, type FakeBrokerState } from './brokers/helpers'

export { compiledFixture } from './fixture-build'

export const IDS = {
  dispatch: '00000000-0000-4000-8000-000000000001',
  attempt: '00000000-0000-4000-8000-000000000002',
  tenant: '00000000-0000-4000-8000-000000000003',
  installation: '00000000-0000-4000-8000-000000000004',
  plugin: '00000000-0000-4000-8000-000000000005',
  version: '00000000-0000-4000-8000-000000000006',
  release: '00000000-0000-4000-8000-000000000007',
  authorization: '00000000-0000-4000-8000-000000000008',
  snapshot: '00000000-0000-4000-8000-000000000009',
  attestation: '00000000-0000-4000-8000-000000000011',
  issuer: '00000000-0000-4000-8000-000000000012',
  publication: '00000000-0000-4000-8000-000000000013',
} as const

export const HASH_A = 'a'.repeat(64)
export const HASH_B = 'b'.repeat(64)
export const HASH_C = 'c'.repeat(64)
const HASH_D = 'd'.repeat(64)
const HASH_E = 'e'.repeat(64)
export const PLUGIN_SLUG = 'fixture-plugin'
export const PLUGIN_VERSION = '1.2.3'

const detachedSignaturePayload = {
  signature_payload_version: 1,
  signature_context: 'sara.plugin-bundle.v1',
  signature_algorithm: 'ed25519',
  key_id: 'fixture-publisher-key',
  plugin_slug: PLUGIN_SLUG,
  plugin_version: PLUGIN_VERSION,
  manifest_sha256: HASH_E,
  content_tree_sha256: HASH_B,
  bundle_sha256: HASH_A,
  runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
} as const

export const releaseVerificationAttestation: CoreReleaseVerificationAttestation =
  CoreReleaseVerificationAttestationSchema.parse({
    attestation_version: 1,
    attestation_type: 'sara.core.release-verification',
    attestation_id: IDS.attestation,
    issuer: 'sara-core',
    issuer_instance_id: IDS.issuer,
    release_id: IDS.release,
    plugin_id: IDS.plugin,
    plugin_version_id: IDS.version,
    plugin_slug: PLUGIN_SLUG,
    plugin_version: PLUGIN_VERSION,
    bundle_sha256: HASH_A,
    content_tree_sha256: HASH_B,
    manifest_sha256: HASH_E,
    sbom_sha256: HASH_B,
    build_report_sha256: HASH_A,
    detached_bundle_signature: {
      signature_format: 'sara.detached-ed25519.v1',
      payload: detachedSignaturePayload,
      payload_sha256: sha256BundleSignaturePayloadV1(detachedSignaturePayload),
      signature_base64: Buffer.alloc(64, 1).toString('base64'),
    },
    publisher_signature_signed_at: '2026-08-14T09:59:00.000Z',
    verification: {
      outcome: 'verified',
      verified_at: '2026-08-14T10:00:00.000Z',
      bundle_integrity_verified: true,
      signature_verified: true,
      sbom_verified: true,
      build_provenance_verified: true,
      trust_store: {
        store_id: 'fixture-publisher-trust',
        revision: '42',
        root_sha256: HASH_A,
        key_record_sha256: HASH_B,
      },
    },
    publication: {
      ui_content_root: `sha256/${HASH_B}`,
      ui_content_sha256: HASH_B,
      immutable: true,
      atomic: true,
      in_place_mutation: false,
      publication_id: IDS.publication,
      publisher_instance_id: IDS.issuer,
      published_at: '2026-08-14T10:01:00.000Z',
      atomic_switch_sha256: HASH_A,
    },
    produced_at: '2026-08-14T10:02:00.000Z',
  })

export const invocation = (
  deadlineAt: Date,
  input: JsonValue = { fixture: true },
  permissions: readonly string[] = []
): PluginInvocationEnvelope => ({
  schema_version: 1,
  runtime_api_version: 1,
  dispatch_id: IDS.dispatch,
  attempt_id: IDS.attempt,
  handler_key: 'fixture.run',
  invocation_type: 'test',
  idempotency_requirement: 'recommended',
  idempotency_key: null,
  deadline_at: deadlineAt.toISOString(),
  launch_authorization: {
    schema_version: 1,
    authorization_id: IDS.authorization,
    issuer: 'sara-core',
    issued_at: new Date(Date.now() - 1_000).toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    tenant_id: IDS.tenant,
    installation_id: IDS.installation,
    plugin_id: IDS.plugin,
    plugin_version_id: IDS.version,
    plugin_slug: PLUGIN_SLUG,
    plugin_version: PLUGIN_VERSION,
    immutable_release_id: IDS.release,
    bundle_sha256: HASH_A,
    content_tree_sha256: HASH_B,
    manifest_sha256: HASH_E,
    release_verification_attestation_id: IDS.attestation,
    release_verification_attestation_sha256: sha256CoreReleaseVerificationAttestationV1(
      releaseVerificationAttestation
    ),
    backend_entrypoint: 'backend/index.mjs',
    backend_entrypoint_sha256: HASH_C,
    permission_snapshot_sha256: HASH_D,
  },
  actor: { actor_id: null, actor_type: 'system', scopes: [] },
  permission_snapshot: {
    snapshot_id: IDS.snapshot,
    permission_epoch: 1,
    declared: permissions,
    installation_grants_sha256: HASH_A,
    actor_scopes: [],
    platform_limits_sha256: HASH_B,
    effective_capabilities: permissions,
    snapshot_sha256: HASH_D,
    created_at: new Date(Date.now() - 1_000).toISOString(),
  },
  settings: {},
  input,
})

export const fixturePath = (name: string): string => resolve(__dirname, 'fixtures', name)

const isDirectChild = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate)
  return path.length > 0 && !path.startsWith('..') && !isAbsolute(path) && !path.includes('/')
}

const measureTestTree = async (
  root: string,
  quotaBytes: number,
  quotaFiles: number
): Promise<ScratchUsage> => {
  let bytes = 0
  let files = 0
  const pending = [root]
  while (pending.length > 0) {
    const directory = pending.pop()
    if (directory === undefined) break
    const entries = await opendir(directory)
    for await (const entry of entries) {
      const path = join(directory, entry.name)
      const stat = await lstat(path)
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        throw new RunnerFault(
          'PLUGIN_SECURITY_VIOLATION',
          'Test scratch contains an unsupported file type.',
          false
        )
      }
      if (stat.isDirectory()) pending.push(path)
      else {
        files += 1
        bytes += stat.size
        if (bytes > quotaBytes || files > quotaFiles) {
          throw new RunnerFault(
            'PLUGIN_SECURITY_VIOLATION',
            'Test scratch defense-in-depth quota exceeded.',
            false
          )
        }
      }
    }
  }
  return { bytes, files }
}

/** Test-only allocator; production must inject a hard-quota implementation. */
export class TestFilesystemScratchSpace implements HardQuotaScratchPort {
  private readonly live = new Set<string>()

  constructor(private readonly configuredRoot: string) {}

  async allocateEnforced(input: {
    readonly attemptId: string
    readonly quotaBytes: number
    readonly quotaFiles: number
  }): Promise<ScratchDirectory> {
    await mkdir(this.configuredRoot, { recursive: true, mode: 0o700 })
    const root = await realpath(this.configuredRoot)
    const safeAttempt = input.attemptId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 80)
    const path = await mkdtemp(join(root, `${safeAttempt}-`))
    if (!isDirectChild(root, path)) throw new Error('Test scratch escaped configured root.')
    this.live.add(path)
    let cleaned = false
    return {
      path,
      measureUsage: () => measureTestTree(path, input.quotaBytes, input.quotaFiles),
      cleanup: async (): Promise<void> => {
        if (cleaned) return
        if (!this.live.has(path)) throw new Error('Test scratch is not owned by this allocator.')
        await rm(path, { recursive: true, force: true })
        this.live.delete(path)
        cleaned = true
      },
    }
  }
}

export const executionPorts = (): {
  readonly process: DetachedNodeProcess
  readonly clock: SystemClock
  readonly broker: CapabilityBrokerPort
  readonly audit: AuditPort
  readonly logs: AttemptLogPort
  readonly auditEvents: string[]
  readonly logRecords: Array<{ utf8: string; truncated: boolean }>
} => {
  const auditEvents: string[] = []
  const logRecords: Array<{ utf8: string; truncated: boolean }> = []
  return {
    process: new DetachedNodeProcess(process.execPath),
    clock: new SystemClock(),
    broker: {
      handle: async (request) => ({
        response: {
          v: 1,
          id: request.id,
          ok: true,
          result: null,
        } satisfies CapabilityRpcResponse,
        sensitiveValues: [],
      }),
    },
    audit: {
      record: async (event): Promise<void> => {
        auditEvents.push(event.type)
      },
    },
    logs: {
      writeRedacted: async ({ utf8, truncated }): Promise<void> => {
        logRecords.push({ utf8, truncated })
      },
    },
    auditEvents,
    logRecords,
  }
}

export const RUNNER_ID = '00000000-0000-4000-8000-000000000010'

export type RunnerSupervisorPorts = ConstructorParameters<typeof RunnerSupervisor>[1]

export const supervisorTemporaryPaths: string[] = []

export const drainSupervisorTemporaryPaths = async (): Promise<void> => {
  await Promise.all(
    supervisorTemporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
}

export const fixtureClaim = async (
  fixtureName: string,
  options: {
    readonly input?: JsonValue
    readonly permissions?: readonly string[]
    readonly idempotencyKey?: string | null
    readonly deadlineMs?: number
    readonly scratchQuotaBytes?: number
    readonly scratchQuotaFiles?: number
  } = {}
): Promise<ClaimedAttempt> => {
  const now = new Date()
  const input = options.input ?? { fixture: true }
  const entrypointHash = createHash('sha256')
    .update(await readFile(fixturePath(fixtureName)))
    .digest('hex')
  const baseInvocation = invocation(
    new Date(now.getTime() + (options.deadlineMs ?? 5_000)),
    input,
    options.permissions
  )
  const pluginInvocation = {
    ...baseInvocation,
    idempotency_key: options.idempotencyKey ?? null,
  } as const
  const launchAuthorization = {
    ...pluginInvocation.launch_authorization,
    backend_entrypoint: fixtureName,
    backend_entrypoint_sha256: entrypointHash,
  }
  const payloadSha256 = sha256CanonicalJson(input)
  const claimToken = 'opaque-claim-token'
  return {
    claimToken,
    pluginId: IDS.plugin,
    dispatch: {
      id: IDS.dispatch,
      tenant_id: IDS.tenant,
      actor_id: null,
      installation_id: IDS.installation,
      immutable_release_id: IDS.release,
      plugin_version_id: IDS.version,
      handler: 'fixture.run',
      invocation_type: 'test',
      state: 'claimed',
      idempotency_requirement: 'recommended',
      idempotency_key: pluginInvocation.idempotency_key,
      request_hash: HASH_A,
      payload_sha256: payloadSha256,
      payload_bytes: serializedJsonBytes(input),
      capability_snapshot_sha256: pluginInvocation.permission_snapshot.snapshot_sha256,
      permission_epoch: 1,
      retry_policy: {
        max_attempts: 3,
        backoff: 'exponential',
        base_delay_ms: 100,
        max_delay_ms: 1_000,
      },
      attempts_started: 1,
      next_attempt_at: null,
      created_at: new Date(now.getTime() - 1_000).toISOString(),
      available_at: new Date(now.getTime() - 1_000).toISOString(),
      updated_at: now.toISOString(),
      terminal_at: null,
      reconciliation: null,
      dead_letter: null,
    },
    attempt: {
      id: IDS.attempt,
      dispatch_id: IDS.dispatch,
      attempt: 1,
      state: 'claimed',
      claim_owner_id: RUNNER_ID,
      claim_token_sha256: createHash('sha256').update(claimToken).digest('hex'),
      claimed_at: now.toISOString(),
      lease_expires_at: new Date(now.getTime() + 10_000).toISOString(),
      lease_renewed_at: null,
      lease_renewal_count: 0,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      exit_code: null,
      termination_signal: null,
      result: null,
      result_sha256: null,
      result_bytes: null,
      error: null,
      cancellation_reason: null,
      retry_scheduled_at: null,
      reconciliation: null,
    },
    dispatchEnvelope: {
      schema_version: 1,
      dispatch_id: IDS.dispatch,
      tenant_id: IDS.tenant,
      actor: pluginInvocation.actor,
      installation_id: IDS.installation,
      immutable_release_id: IDS.release,
      plugin_version_id: IDS.version,
      permission_epoch: 1,
      capability_scope: pluginInvocation.permission_snapshot,
      handler: 'fixture.run',
      invocation_type: 'test',
      idempotency_requirement: 'recommended',
      idempotency_key: pluginInvocation.idempotency_key,
      request_hash: HASH_A,
      input,
      input_sha256: payloadSha256,
      enqueued_at: new Date(now.getTime() - 1_000).toISOString(),
      deadline_at: pluginInvocation.deadline_at,
    },
    invocation: { ...pluginInvocation, launch_authorization: launchAuthorization },
    settingsSha256: sha256CanonicalJson(pluginInvocation.settings),
    installationMaximumConcurrent: 2,
    handlerConcurrencyKey: 'fixture',
    scratchQuotaBytes: options.scratchQuotaBytes ?? 64 * 1024,
    scratchQuotaFiles: options.scratchQuotaFiles ?? 64,
  }
}

export interface Harness {
  readonly ports: RunnerSupervisorPorts
  readonly scratchRoot: string
  readonly auditEvents: string[]
  readonly logRecords: Array<{ readonly utf8: string; readonly truncated: boolean }>
  readonly brokerState: FakeBrokerState
  readonly completion: () => AttemptCompletion | null
  readonly setMarkRunning: (
    value: Awaited<ReturnType<DispatchAttemptRepositoryPort['markRunning']>>
  ) => void
  readonly setRenewLease: (value: DispatchAttemptRepositoryPort['renewLease']) => void
  readonly setOutcome: (port: AtomicOutcomePort) => void
  readonly released: () => boolean
}

export const harness = async (
  claim: ClaimedAttempt,
  brokerOverrides: Partial<BrokerPorts> = {}
): Promise<Harness> => {
  const scratchRoot = await mkdtemp(join(tmpdir(), 'plugin-supervisor-scratch-'))
  supervisorTemporaryPaths.push(scratchRoot)
  let storedCompletion: AttemptCompletion | null = null
  let markRunning: Awaited<ReturnType<DispatchAttemptRepositoryPort['markRunning']>> = {
    status: 'running',
  }
  let renewLease: DispatchAttemptRepositoryPort['renewLease'] = async ({ leaseExpiresAt }) => ({
    status: 'renewed',
    leaseExpiresAt,
  })
  let released = false
  let outcomePort: AtomicOutcomePort = {
    commit: async (input) => {
      storedCompletion = input.proposedCompletion
      return { status: 'committed', completion: input.proposedCompletion }
    },
  }
  const repository: DispatchAttemptRepositoryPort = {
    claimNext: async () => claim,
    deferForConcurrency: async () => undefined,
    markRunning: async () => markRunning,
    renewLease: (input) => renewLease(input),
  }
  const concurrencyLease: RunnerConcurrencyLease = {
    id: 'concurrency-lease',
    renew: async () => true,
    release: async () => {
      released = true
    },
  }
  const execution = executionPorts()
  const brokerContext = contextInput({
    tenantId: claim.invocation.launch_authorization.tenant_id,
    installationId: claim.invocation.launch_authorization.installation_id,
    pluginId: claim.invocation.launch_authorization.plugin_id,
    pluginSlug: claim.invocation.launch_authorization.plugin_slug,
    actor: claim.invocation.actor,
    declared: claim.invocation.permission_snapshot.declared,
    effective: claim.invocation.permission_snapshot.effective_capabilities,
    epoch: claim.invocation.permission_snapshot.permission_epoch,
    dispatchId: claim.invocation.dispatch_id,
    attemptId: claim.invocation.attempt_id,
    idempotencyKey: claim.invocation.idempotency_key,
    deadlineAt: claim.invocation.deadline_at,
  })
  const broker = createPorts(brokerContext, {
    clock: { now: () => execution.clock.now() },
    ...brokerOverrides,
  })
  return {
    scratchRoot,
    auditEvents: execution.auditEvents,
    logRecords: execution.logRecords,
    brokerState: broker.state,
    completion: () => storedCompletion,
    setMarkRunning: (value) => {
      markRunning = value
    },
    setRenewLease: (value) => {
      renewLease = value
    },
    setOutcome: (value) => {
      outcomePort = value
    },
    released: () => released,
    ports: {
      repository,
      releases: {
        resolve: async (authorization) => ({
          rootPath: dirname(fixturePath(basename(authorization.backend_entrypoint))),
          immutableReleaseId: authorization.immutable_release_id,
          bundleSha256: authorization.bundle_sha256,
          contentTreeSha256: authorization.content_tree_sha256,
          manifestSha256: authorization.manifest_sha256,
          releaseVerificationAttestation,
          backendEntrypoint: authorization.backend_entrypoint,
          backendEntrypointSha256: authorization.backend_entrypoint_sha256,
          reviewed: true,
          signatureVerified: true,
          integrityVerified: true,
          immutable: true,
        }),
      },
      concurrency: { acquire: async () => concurrencyLease },
      broker: broker.ports,
      audit: execution.audit,
      outcomes: { commit: (input) => outcomePort.commit(input) },
      logs: execution.logs,
      clock: new SystemClock(),
      process: new DetachedNodeProcess(process.execPath),
      scratch: new TestFilesystemScratchSpace(scratchRoot),
    },
  }
}

export const supervisorConfig = {
  runnerId: RUNNER_ID,
  nodeExecutable: process.execPath,
  leaseDurationMs: 5_000,
  leaseRenewalMs: 1_000,
  scratchCleanupAttempts: 3,
  scratchCleanupDelayMs: 1,
} as const
