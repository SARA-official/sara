import { PermissionKeySchema, UuidSchema } from '@sara/plugin-contracts'

/**
 * PLAT-106 read port: the effective plugin scopes of one installation plus the permission epoch
 * they belong to.
 *
 * "Effective" is defined once, in SQL (`public.plugin_effective_grants`, PLAT-106 M2 migration):
 * declared by the active release's manifest, allowed for the installation, and not denied for the
 * installation or the requesting user -- deny wins. Scopes and epoch come from one row of one
 * statement, so they are consistent with each other; a caller binding a UI session or a dispatch
 * snapshot to them re-checks the epoch at use and treats a mismatch as "re-authenticate".
 *
 * Fails closed. A database without the M2 schema (function or relations absent) is
 * `PLUGIN_PERMISSION_STORE_UNAVAILABLE` (503), never an empty grant set; a connection whose tenant
 * context differs from the caller's claim is refused; a row that does not parse is refused.
 *
 * Wired into `runner-host/claim.ts` (`resolveClaimGrants`): a claim takes its permission epoch and
 * effective capabilities from this port and is refused when the installation has no row. Not wired
 * yet: the gateway's UI-session path (Core issues no UI session outside tests today, and resolution
 * does not re-check the epoch) -- a follow-up.
 */

export interface PermissionStoreQueryable {
  query(
    text: string,
    values: readonly unknown[]
  ): Promise<{ readonly rows: readonly Record<string, unknown>[] }>
}

export interface EffectiveGrantsRequest {
  readonly tenantId: string
  readonly installationId: string
  /** The acting user, if any. Their user-level denies apply; they can never widen a grant. */
  readonly actorId?: string | null
}

export interface EffectiveGrants {
  readonly tenant_id: string
  readonly installation_id: string
  readonly installation_state: string
  readonly active_release_id: string | null
  readonly permission_epoch: number
  readonly granted_scopes: readonly string[]
}

export const PLUGIN_PERMISSION_STORE_UNAVAILABLE = 'PLUGIN_PERMISSION_STORE_UNAVAILABLE'
export const PLUGIN_PERMISSION_AUTHORITY_MISMATCH = 'PLUGIN_PERMISSION_AUTHORITY_MISMATCH'

export class PluginPermissionStoreUnavailableError extends Error {
  readonly code = PLUGIN_PERMISSION_STORE_UNAVAILABLE
  readonly statusCode = 503

  constructor(reason: string) {
    super(`plugin permission store unavailable: ${reason}`)
    this.name = 'PluginPermissionStoreUnavailableError'
  }
}

export class PluginPermissionAuthorityError extends Error {
  readonly code = PLUGIN_PERMISSION_AUTHORITY_MISMATCH
  readonly statusCode = 403

  constructor(reason: string) {
    super(`plugin permission authority refused: ${reason}`)
    this.name = 'PluginPermissionAuthorityError'
  }
}

/** undefined_table, undefined_function, undefined_column: the M2 schema is not there. */
const ABSENT_SCHEMA_SQLSTATES = new Set(['42P01', '42883', '42703'])
const SCOPE_BEARING_STATES = new Set(['active', 'testing'])
const EPOCH_TEXT = /^[1-9][0-9]{0,15}$/u

const PREFLIGHT_SQL = `SELECT public.app_current_tenant_id()::text AS context_tenant_id,
       to_regprocedure('public.plugin_effective_grants(uuid,text)') IS NOT NULL AS store_present`

const EFFECTIVE_SQL = `SELECT tenant_id::text AS tenant_id,
       installation_id::text AS installation_id,
       installation_state,
       active_release_id::text AS active_release_id,
       permission_epoch::text AS permission_epoch,
       granted_scopes
  FROM public.plugin_effective_grants($1::uuid, $2::text)`

const sqlState = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

const runQuery = async (
  db: PermissionStoreQueryable,
  text: string,
  values: readonly unknown[]
): Promise<readonly Record<string, unknown>[]> => {
  try {
    return (await db.query(text, values)).rows
  } catch (error) {
    const code = sqlState(error)
    if (code !== undefined && ABSENT_SCHEMA_SQLSTATES.has(code)) {
      throw new PluginPermissionStoreUnavailableError(`schema absent (SQLSTATE ${code})`)
    }
    throw error
  }
}

const parseRow = (
  row: Record<string, unknown>,
  request: EffectiveGrantsRequest
): EffectiveGrants => {
  const malformed = (field: string): never => {
    throw new PluginPermissionStoreUnavailableError(`malformed effective-grants row (${field})`)
  }
  if (row.tenant_id !== request.tenantId) {
    throw new PluginPermissionAuthorityError('row tenant differs from the requested tenant')
  }
  if (row.installation_id !== request.installationId) malformed('installation_id')
  const state = row.installation_state
  if (typeof state !== 'string' || state.length === 0) return malformed('installation_state')
  const activeRelease = row.active_release_id
  if (activeRelease !== null && !UuidSchema.safeParse(activeRelease).success) {
    return malformed('active_release_id')
  }
  const epochText = row.permission_epoch
  if (typeof epochText !== 'string' || !EPOCH_TEXT.test(epochText)) {
    return malformed('permission_epoch')
  }
  const epoch = Number(epochText)
  if (!Number.isSafeInteger(epoch)) return malformed('permission_epoch')
  const scopes = row.granted_scopes
  if (!Array.isArray(scopes)) return malformed('granted_scopes')
  const parsedScopes: string[] = []
  for (const scope of scopes) {
    if (!PermissionKeySchema.safeParse(scope).success) return malformed('granted_scopes')
    parsedScopes.push(scope as string)
  }
  if (new Set(parsedScopes).size !== parsedScopes.length) return malformed('granted_scopes')
  // The SQL already empties the set outside active/testing; a non-empty set there is not trusted.
  if (!SCOPE_BEARING_STATES.has(state) && parsedScopes.length > 0) {
    return malformed('granted_scopes for a non-scope-bearing state')
  }
  return Object.freeze({
    tenant_id: request.tenantId,
    installation_id: request.installationId,
    installation_state: state,
    active_release_id: (activeRelease as string | null) ?? null,
    permission_epoch: epoch,
    granted_scopes: Object.freeze([...parsedScopes].sort()),
  })
}

/**
 * Returns the effective grants, or `null` when the installation is not visible to the caller's
 * tenant (absent, or another tenant's). `db` must already carry the request's tenant context
 * (the tenant-context pool does this); the port verifies it rather than trusting it.
 */
export const readEffectiveGrants = async (
  db: PermissionStoreQueryable,
  request: EffectiveGrantsRequest
): Promise<EffectiveGrants | null> => {
  if (!UuidSchema.safeParse(request.tenantId).success) {
    throw new PluginPermissionAuthorityError('tenant id is not a UUID')
  }
  if (!UuidSchema.safeParse(request.installationId).success) {
    throw new PluginPermissionAuthorityError('installation id is not a UUID')
  }
  const actorId = request.actorId ?? null
  if (actorId !== null && (actorId.length === 0 || actorId.length > 200)) {
    throw new PluginPermissionAuthorityError('actor id is out of range')
  }

  const [preflight] = await runQuery(db, PREFLIGHT_SQL, [])
  if (preflight?.store_present !== true) {
    throw new PluginPermissionStoreUnavailableError('plugin_effective_grants is not installed')
  }
  if (preflight.context_tenant_id !== request.tenantId) {
    throw new PluginPermissionAuthorityError('connection tenant context differs from the request')
  }

  const rows = await runQuery(db, EFFECTIVE_SQL, [request.installationId, actorId])
  if (rows.length === 0) return null
  if (rows.length > 1) {
    throw new PluginPermissionStoreUnavailableError('more than one effective-grants row')
  }
  return parseRow(rows[0] as Record<string, unknown>, request)
}
