import type { BrokerPorts } from '@sara/plugin-runner'

import {
  PluginPermissionAuthorityError,
  readEffectiveGrants,
  type PermissionStoreQueryable,
} from './effective-grants'

/**
 * PLAT-106 x PLAT-104 S5: the runner's permission reauthorization port, answered from the
 * permission store instead of the development host's always-deny stand-in.
 *
 * The runner calls this before EVERY permission-bearing capability use (after its own fast local
 * snapshot checks), and compares the answer's tenant, installation, plugin, actor, permission and
 * epoch with the invocation it holds (`apps/plugin-runner/src/brokers/authorization.ts`). This port
 * therefore reports what the database says now, on a fresh tenant-bound read-only transaction per
 * call, and never echoes the caller's claim back as a fact:
 *
 *   - `permissionEpoch` is the installation's CURRENT epoch. A grant, revoke or deny since the
 *     dispatch snapshot advances it, the runner sees the mismatch and refuses (`stale_epoch`);
 *     the port additionally answers `deny` itself on a mismatch, so equality is required twice.
 *   - `granted` is membership in `public.plugin_effective_grants` for the acting user: declared by
 *     the active release, allowed for the installation, NOT denied for the installation or the
 *     user -- deny wins, decided in SQL, never re-derived here.
 *   - `declared` is membership in the active release manifest's permission list.
 *   - An installation that is absent or belongs to another tenant (invisible under RLS) is a
 *     denial with nothing declared or granted; so is a non-scope-bearing state or a missing active
 *     release (the SQL already returns no scopes for those).
 *
 * `revoked` stays false: a revoked allow simply leaves the effective set, and the runner's order of
 * checks turns that into `ungranted`. Anything unexpected -- store unavailable, malformed row,
 * connection tenant mismatch -- propagates and fails the capability call closed.
 */
export type PermissionReauthorizationPort = BrokerPorts['permissions']
type ReauthorizationInput = Parameters<PermissionReauthorizationPort['reauthorize']>[0]
type ReauthorizationResult = Awaited<ReturnType<PermissionReauthorizationPort['reauthorize']>>

/** Runs `body` on a connection whose transaction-local `app.tenant_id` is `tenantId`. */
export type TenantScopedReader = <T>(
  tenantId: string,
  signal: AbortSignal,
  body: (db: PermissionStoreQueryable) => Promise<T>
) => Promise<T>

export type PermissionReauthorizationReason =
  | 'allowed'
  | 'installation_not_visible'
  | 'stale_epoch'
  | 'no_active_release'
  | 'not_declared'
  | 'not_granted'

export interface PermissionReauthorizationDecision {
  readonly tenantId: string
  readonly installationId: string
  readonly permission: string
  readonly heldEpoch: number
  readonly currentEpoch: number | null
  readonly decision: 'allow' | 'deny'
  readonly reason: PermissionReauthorizationReason
}

export interface PermissionReauthorizationOptions {
  readonly withTenant: TenantScopedReader
  /** Observes every decision (audit/log). Must not throw; a throw fails the call closed. */
  readonly onDecision?: (decision: PermissionReauthorizationDecision) => void
}

const DECLARED_SQL = `SELECT permission.value->>'key' AS key
  FROM public.plugin_release AS release
  JOIN public.plugin_version AS version
    ON version.id = release.plugin_version_id AND version.plugin_id = release.plugin_id
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(version.manifest_json->'permissions') = 'array'
         THEN version.manifest_json->'permissions' ELSE '[]'::jsonb END) AS permission(value)
 WHERE release.tenant_id = $1::uuid
   AND release.installation_id = $2::uuid
   AND release.id = $3::uuid`

/** The acting user whose user-level denies apply; system and host actors have none. */
const actingUserOf = (subject: ReauthorizationInput['subject']): string | null =>
  subject.actor?.actor_type === 'user' && typeof subject.actor.actor_id === 'string'
    ? subject.actor.actor_id
    : null

export const createPermissionReauthorizationPort = (
  options: PermissionReauthorizationOptions
): PermissionReauthorizationPort => ({
  reauthorize: async (input: ReauthorizationInput): Promise<ReauthorizationResult> => {
    const { subject, permission } = input
    const answer = (
      decision: 'allow' | 'deny',
      reason: PermissionReauthorizationReason,
      currentEpoch: number | null,
      declared: boolean,
      granted: boolean
    ): ReauthorizationResult => {
      options.onDecision?.({
        tenantId: subject.tenantId,
        installationId: subject.installationId,
        permission,
        heldEpoch: subject.permissionEpoch,
        currentEpoch,
        decision,
        reason,
      })
      return {
        decision,
        tenantId: subject.tenantId,
        installationId: subject.installationId,
        pluginId: subject.pluginId,
        actor: subject.actor,
        // Never the held epoch when the store has one: the runner must see a change.
        permissionEpoch: currentEpoch ?? subject.permissionEpoch,
        permission,
        declared,
        granted,
        revoked: false,
      }
    }

    return options.withTenant(subject.tenantId, input.signal, async (db) => {
      let grants
      try {
        grants = await readEffectiveGrants(db, {
          tenantId: subject.tenantId,
          installationId: subject.installationId,
          actorId: actingUserOf(subject),
        })
      } catch (error) {
        // A malformed subject (non-UUID ids) is a denial, not an outage.
        if (error instanceof PluginPermissionAuthorityError && /not a UUID/u.test(error.message)) {
          return answer('deny', 'installation_not_visible', null, false, false)
        }
        throw error
      }
      if (grants === null) return answer('deny', 'installation_not_visible', null, false, false)
      const epoch = grants.permission_epoch
      const granted = grants.granted_scopes.includes(permission)
      if (grants.active_release_id === null) {
        return answer('deny', 'no_active_release', epoch, false, false)
      }
      const declaredRows = (
        await db.query(DECLARED_SQL, [
          subject.tenantId,
          subject.installationId,
          grants.active_release_id,
        ])
      ).rows
      const declared = declaredRows.some((row) => row.key === permission)
      if (epoch !== subject.permissionEpoch) {
        return answer('deny', 'stale_epoch', epoch, declared, granted)
      }
      if (!declared) return answer('deny', 'not_declared', epoch, false, false)
      if (!granted) return answer('deny', 'not_granted', epoch, true, false)
      return answer('allow', 'allowed', epoch, true, true)
    })
  },
})
