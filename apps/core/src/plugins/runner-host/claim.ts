import { createHash, randomUUID } from 'node:crypto'

import {
  serializedJsonBytes,
  sha256CanonicalJson,
  type JsonValue,
  type PluginInvocationEnvelope,
} from '@sara/plugin-contracts'

import {
  readEffectiveGrants,
  type EffectiveGrants,
  type PermissionStoreQueryable,
} from '../permissions/effective-grants'

import type { DevelopmentPluginIdentity, DevelopmentPluginRelease } from './release-bundle'
import type { ClaimedAttempt } from './runner-ports'
import { announceStandIn } from './stub-announcement'

/** The runner enforces every one of these bindings in `assertClaimIntegrity`. */
export interface ClaimBuildInput {
  readonly release: DevelopmentPluginRelease
  readonly input: JsonValue
  readonly now: Date
  readonly runnerId: string
  readonly claimToken: string
  readonly leaseDurationMs: number
  readonly deadlineMs: number
  readonly scratchQuotaBytes: number
  readonly scratchQuotaFiles: number
  /**
   * The installation's effective grants (PLAT-106). The claim's permission epoch and effective
   * capabilities come only from here; nothing in this builder widens them.
   */
  readonly grants: EffectiveGrants
  /**
   * The acting user, if any (S5). Their user-level denies are already folded into `grants` by the
   * store; the claim names them so every broker reauthorization re-applies those denies. Absent,
   * the run is a system run, as before.
   */
  readonly actorUserId?: string | null
  /**
   * The installation's effective settings (manifest defaults overlaid by the latest admitted
   * `plugin_setting` revision). Absent, the plugin sees `{}`, as before. Never carries a secret:
   * settings admission refuses every declared secret key.
   */
  readonly settings?: Readonly<Record<string, JsonValue>>
  /**
   * T2: `'core_event'` / `'ui_request'` when the installation invocation service is asked for it;
   * else `'test'`.
   */
  readonly invocationType?: ClaimInvocationType
}

export type ClaimInvocationType = 'test' | 'core_event' | 'ui_request'

export const PLUGIN_CLAIM_GRANTS_REFUSED = 'PLUGIN_CLAIM_GRANTS_REFUSED'

/** The claim cannot be issued against these grants. Never retried into a wider grant set. */
export class PluginClaimGrantsRefusedError extends Error {
  readonly code = PLUGIN_CLAIM_GRANTS_REFUSED
  readonly statusCode = 403

  constructor(reason: string) {
    super(`plugin claim refused: ${reason}`)
    this.name = 'PluginClaimGrantsRefusedError'
  }
}

const SCOPE_BEARING_STATES = new Set(['active', 'testing'])

/**
 * Reads the effective grants a claim for `identity` is issued against. Fails closed: an
 * installation with no effective-grants row (absent, or hidden from the caller's tenant) refuses
 * the claim instead of launching with an assumed epoch. Deny-wins is decided in SQL
 * (`public.plugin_effective_grants`); the scopes returned here are already the post-deny set.
 */
export const resolveClaimGrants = async (
  db: PermissionStoreQueryable,
  identity: DevelopmentPluginIdentity,
  actorId: string | null = null
): Promise<EffectiveGrants> => {
  const grants = await readEffectiveGrants(db, {
    tenantId: identity.ids.tenant,
    installationId: identity.ids.installation,
    actorId,
  })
  if (grants === null) throw new PluginClaimGrantsRefusedError('installation has no grants row')
  return grants
}

/**
 * The grants the development host runs with when no permission store is composed: epoch 1 and no
 * scopes, which is exactly what the claim hard-coded before PLAT-106 was wired. Announced on every
 * use so it is never mistaken for a store read.
 */
export const developmentStandInGrants = (identity: DevelopmentPluginIdentity): EffectiveGrants => {
  announceStandIn(
    'Development grants used instead of the PLAT-106 permission store',
    'readEffectiveGrants against the installation row (no installation row exists for development ids)',
    { plugin_slug: identity.slug, permission_epoch: 1, granted_scopes: 0 }
  )
  return Object.freeze({
    tenant_id: identity.ids.tenant,
    installation_id: identity.ids.installation,
    installation_state: 'testing',
    active_release_id: identity.ids.release,
    permission_epoch: 1,
    granted_scopes: Object.freeze([]),
  })
}

const assertGrantsBindClaim = (
  grants: EffectiveGrants,
  identity: DevelopmentPluginIdentity
): void => {
  if (grants.tenant_id !== identity.ids.tenant) {
    throw new PluginClaimGrantsRefusedError('grants belong to another tenant')
  }
  if (grants.installation_id !== identity.ids.installation) {
    throw new PluginClaimGrantsRefusedError('grants belong to another installation')
  }
  if (!SCOPE_BEARING_STATES.has(grants.installation_state)) {
    throw new PluginClaimGrantsRefusedError(`installation is ${grants.installation_state}`)
  }
  if (grants.active_release_id !== identity.ids.release) {
    throw new PluginClaimGrantsRefusedError('grants were computed for a different release')
  }
  if (!Number.isSafeInteger(grants.permission_epoch) || grants.permission_epoch < 1) {
    throw new PluginClaimGrantsRefusedError('permission epoch is out of range')
  }
}

/**
 * Assembles the dispatch, attempt, canonical envelope and invocation for one plugin run.
 *
 * In the platform as designed, these four records are written by Core's dispatch path (PLAT-101)
 * and read back by the runner, so the runner's integrity assertions catch a repository that
 * returned something inconsistent with what Core recorded. Here the same process authors all four
 * and then asserts them against itself: the check still proves the records are internally
 * consistent and that the child is launched against the exact release digest named in the
 * authorization, but it proves nothing about a second party, because there is none.
 *
 * The launch authorization is likewise self-issued. Its permission snapshot is taken from
 * `build.grants` (PLAT-106): the epoch and effective capabilities are the installation's, the claim
 * is refused when those grants are for another tenant, installation or release, or when the
 * installation is not in a scope-bearing state. The development route composes no permission store
 * and passes `developmentStandInGrants` (epoch 1, no scopes), which is why every development plugin
 * uses only the one capability that requires no permission.
 *
 * Which plugin this is comes from `build.release.identity`: the slug, version, handler key and the
 * record identifiers all move together, so a second plugin needs no second claim builder.
 */
export const buildDevelopmentClaim = (build: ClaimBuildInput): ClaimedAttempt => {
  const { identity } = build.release
  const ids = identity.ids
  assertGrantsBindClaim(build.grants, identity)
  const permissionEpoch = build.grants.permission_epoch
  // Effective grants are a subset of the declared set by construction (SQL); the snapshot declares
  // no more than it grants, so the runner's declared-and-effective check can never widen them.
  const grantedScopes = [...build.grants.granted_scopes].sort()
  const dispatchId = randomUUID()
  const attemptId = randomUUID()
  const idempotencyKey = `${identity.slug}:${dispatchId}`
  const permissionSnapshot = {
    snapshot_id: ids.permissionSnapshot,
    permission_epoch: permissionEpoch,
    declared: grantedScopes as readonly string[],
    installation_grants_sha256: sha256CanonicalJson(grantedScopes),
    actor_scopes: [] as readonly string[],
    platform_limits_sha256: sha256CanonicalJson({}),
    effective_capabilities: grantedScopes as readonly string[],
    snapshot_sha256: sha256CanonicalJson({
      declared: grantedScopes,
      effective_capabilities: grantedScopes,
      permission_epoch: permissionEpoch,
    }),
    created_at: new Date(build.now.getTime() - 1_000).toISOString(),
  }
  const actor =
    build.actorUserId === undefined || build.actorUserId === null
      ? ({ actor_id: null, actor_type: 'system', scopes: [] } as const)
      : ({ actor_id: build.actorUserId, actor_type: 'user', scopes: [] } as const)
  const deadlineAt = new Date(build.now.getTime() + build.deadlineMs).toISOString()
  const requestHash = sha256CanonicalJson({
    handler_key: identity.handlerKey,
    installation_id: ids.installation,
    input: build.input,
  })
  const payloadSha256 = sha256CanonicalJson(build.input)
  const settings: Record<string, JsonValue> = { ...(build.settings ?? {}) }
  const invocationType: ClaimInvocationType = build.invocationType ?? 'test'

  const invocation: PluginInvocationEnvelope = {
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: dispatchId,
    attempt_id: attemptId,
    handler_key: identity.handlerKey,
    invocation_type: invocationType,
    idempotency_requirement: 'recommended',
    idempotency_key: idempotencyKey,
    deadline_at: deadlineAt,
    launch_authorization: {
      schema_version: 1,
      authorization_id: ids.authorization,
      issuer: 'sara-core',
      issued_at: new Date(build.now.getTime() - 1_000).toISOString(),
      expires_at: new Date(build.now.getTime() + build.deadlineMs + 60_000).toISOString(),
      tenant_id: ids.tenant,
      installation_id: ids.installation,
      plugin_id: ids.plugin,
      plugin_version_id: ids.pluginVersion,
      plugin_slug: identity.slug,
      plugin_version: identity.version,
      immutable_release_id: ids.release,
      bundle_sha256: build.release.bundleSha256,
      content_tree_sha256: build.release.contentTreeSha256,
      manifest_sha256: build.release.manifestSha256,
      release_verification_attestation_id: ids.attestation,
      release_verification_attestation_sha256: build.release.attestationSha256,
      backend_entrypoint: build.release.backendEntrypoint,
      backend_entrypoint_sha256: build.release.backendEntrypointSha256,
      permission_snapshot_sha256: permissionSnapshot.snapshot_sha256,
    },
    actor,
    permission_snapshot: permissionSnapshot,
    settings,
    input: build.input,
  }

  announceStandIn(
    'Core self-issued the launch authorization and dispatch records it then verifies',
    'PLAT-101 dispatch persistence and the installation/permission checks behind a real authorization',
    {
      dispatch_id: dispatchId,
      attempt_id: attemptId,
      plugin_slug: identity.slug,
      handler_key: identity.handlerKey,
      permission_epoch: permissionEpoch,
      granted_capabilities: grantedScopes.length,
    }
  )

  return {
    claimToken: build.claimToken,
    pluginId: ids.plugin,
    dispatch: {
      id: dispatchId,
      tenant_id: ids.tenant,
      actor_id: actor.actor_id,
      installation_id: ids.installation,
      immutable_release_id: ids.release,
      plugin_version_id: ids.pluginVersion,
      handler: identity.handlerKey,
      invocation_type: invocationType,
      state: 'claimed',
      idempotency_requirement: 'recommended',
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      payload_sha256: payloadSha256,
      payload_bytes: serializedJsonBytes(build.input),
      capability_snapshot_sha256: permissionSnapshot.snapshot_sha256,
      permission_epoch: permissionEpoch,
      retry_policy: {
        max_attempts: 1,
        backoff: 'exponential',
        base_delay_ms: 100,
        max_delay_ms: 1_000,
      },
      attempts_started: 1,
      next_attempt_at: null,
      created_at: new Date(build.now.getTime() - 1_000).toISOString(),
      available_at: new Date(build.now.getTime() - 1_000).toISOString(),
      updated_at: build.now.toISOString(),
      terminal_at: null,
      reconciliation: null,
      dead_letter: null,
    },
    attempt: {
      id: attemptId,
      dispatch_id: dispatchId,
      attempt: 1,
      state: 'claimed',
      claim_owner_id: build.runnerId,
      claim_token_sha256: createHash('sha256').update(build.claimToken, 'utf8').digest('hex'),
      claimed_at: build.now.toISOString(),
      lease_expires_at: new Date(build.now.getTime() + build.leaseDurationMs).toISOString(),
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
      dispatch_id: dispatchId,
      tenant_id: ids.tenant,
      actor,
      installation_id: ids.installation,
      immutable_release_id: ids.release,
      plugin_version_id: ids.pluginVersion,
      permission_epoch: permissionEpoch,
      capability_scope: permissionSnapshot,
      handler: identity.handlerKey,
      invocation_type: invocationType,
      idempotency_requirement: 'recommended',
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      input: build.input,
      input_sha256: payloadSha256,
      enqueued_at: new Date(build.now.getTime() - 1_000).toISOString(),
      deadline_at: deadlineAt,
    },
    invocation,
    settingsSha256: sha256CanonicalJson(settings),
    installationMaximumConcurrent: 1,
    handlerConcurrencyKey: identity.slug,
    scratchQuotaBytes: build.scratchQuotaBytes,
    scratchQuotaFiles: build.scratchQuotaFiles,
  }
}
