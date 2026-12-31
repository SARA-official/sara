import { z } from 'zod'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

/**
 * Reads one tenant's plugin installation through the PLAT-105 platform-admin API
 * (`GET /api/admin/plugins/tenants/:tenantId/installations/:installationId`,
 * `apps/core/src/routes/plugins-admin.ts`). In this beta the workspace owner is the platform admin,
 * so the gate the route already enforces (`requirePlatformAdmin`) is the same user; there is no
 * tenant-scoped equivalent of this read yet.
 *
 * The response mirrors `InstallationDetail` (`apps/core/src/plugins/installation/installation-admin.ts`):
 * `InstallationSummary` plus `activeVersion` (the active release's version, its `ui.surfaces` reduced
 * to `id`/`title`/`entry`/`kind` -- never the manifest's internal bundle entrypoint path -- and its
 * declared scopes; `null` without a publication) and `effectiveScopes` (PLAT-106's
 * `readEffectiveGrants`, tenant-scoped, no user). Callers still render an honest `not-wired` state
 * (`PluginSurfaceHost`) when `activeVersion` is `null` rather than inventing surfaces.
 */
export const PluginInstallationStateSchema = z.enum([
  'draft',
  'testing',
  'active',
  'disabled',
  'uninstall_pending',
  'uninstalled',
  'failed',
])

const PluginInstallationPublicationSchema = z
  .object({
    activeReleaseId: z.string(),
    generation: z.number(),
    activatedAt: z.string(),
    releaseStatus: z.string().nullable(),
    pluginVersionId: z.string().nullable(),
    version: z.string().nullable(),
  })
  .nullable()

const PluginInstallationSurfaceSchema = z.object({
  id: z.string(),
  title: z.string(),
  entry: z.string(),
  kind: z.string(),
})

const PluginInstallationActiveVersionSchema = z
  .object({
    version: z.string(),
    surfaces: z.array(PluginInstallationSurfaceSchema),
    declaredScopes: z.array(z.string()),
  })
  .nullable()

export const PluginInstallationSummarySchema = z.object({
  installationId: z.string(),
  tenantId: z.string(),
  pluginId: z.string(),
  pluginSlug: z.string().nullable(),
  pluginName: z.string().nullable(),
  publisher: z.string().nullable(),
  catalogStatus: z.string().nullable(),
  state: PluginInstallationStateSchema,
  storageSchema: z.string(),
  storageRole: z.string(),
  permissionEpoch: z.number(),
  disabledReason: z.string().nullable(),
  disabledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  publication: PluginInstallationPublicationSchema,
  activeVersion: PluginInstallationActiveVersionSchema,
  effectiveScopes: z.array(z.string()),
})

export type PluginInstallationSurface = z.infer<typeof PluginInstallationSurfaceSchema>
export type PluginInstallationSummary = z.infer<typeof PluginInstallationSummarySchema>

export class PluginInstallationRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PluginInstallationRequestError'
  }
}

/** True when the installation is simply not visible to this tenant (wrong id, or another tenant's). */
export function isPluginInstallationNotFound(error: unknown): boolean {
  return error instanceof PluginInstallationRequestError && error.status === 404
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readErrorCode(payload: unknown, status: number): string {
  const code = isRecord(payload) && typeof payload.code === 'string' ? payload.code : null
  if (code) return code
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'installation_not_found'
  return 'PLUGIN_INSTALLATION_FAILED'
}

function errorMessage(status: number, code: string): string {
  if (code === 'installation_not_found') return 'This installation could not be found.'
  if (status === 401) return 'Sign in again to view this installation.'
  if (status === 403) return 'This account cannot view plugin installation detail.'
  return 'The plugin installation could not be loaded.'
}

/** Reads one tenant's installation with its active publication, or throws a bounded error. */
export async function getPluginInstallation(
  tenantId: string,
  installationId: string,
  signal?: AbortSignal
): Promise<PluginInstallationSummary> {
  let response: Response
  try {
    response = await authFetch(
      `${getApiBaseUrl()}/api/admin/plugins/tenants/${encodeURIComponent(tenantId)}/installations/${encodeURIComponent(installationId)}`,
      { method: 'GET', cache: 'no-store', signal }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    throw new PluginInstallationRequestError(
      0,
      'PLUGIN_INSTALLATION_UNREACHABLE',
      'The plugin installation could not be reached.'
    )
  }
  const payload: unknown = await response.json().catch(() => null)

  if (!response.ok) {
    const code = readErrorCode(payload, response.status)
    throw new PluginInstallationRequestError(
      response.status,
      code,
      errorMessage(response.status, code)
    )
  }

  const parsed = PluginInstallationSummarySchema.safeParse(payload)
  if (!parsed.success) {
    throw new PluginInstallationRequestError(
      502,
      'INVALID_PLUGIN_INSTALLATION_RESPONSE',
      'The plugin installation returned an invalid response.'
    )
  }

  return parsed.data
}

const PluginInstallationStateChangeSchema = z.object({
  installationId: z.string(),
  state: PluginInstallationStateSchema,
  previousState: z.string(),
  changed: z.boolean(),
})

export type PluginInstallationStateChange = z.infer<typeof PluginInstallationStateChangeSchema>

/**
 * Enables or disables one installation through the platform-admin routes
 * (`POST …/installations/:installationId/enable|disable`, `apps/core/src/routes/plugins-admin.ts`).
 * Returns the state Core reports after the change, which is what the caller confirms to the reader.
 */
export async function setPluginInstallationEnabled(
  tenantId: string,
  installationId: string,
  enabled: boolean
): Promise<PluginInstallationStateChange> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/admin/plugins/tenants/${encodeURIComponent(tenantId)}/installations/${encodeURIComponent(installationId)}/${enabled ? 'enable' : 'disable'}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      cache: 'no-store',
    }
  )
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const code = readErrorCode(payload, response.status)
    throw new PluginInstallationRequestError(
      response.status,
      code,
      errorMessage(response.status, code)
    )
  }
  const parsed = PluginInstallationStateChangeSchema.safeParse(payload)
  if (!parsed.success) {
    throw new PluginInstallationRequestError(
      502,
      'INVALID_PLUGIN_INSTALLATION_RESPONSE',
      'The plugin installation returned an invalid response.'
    )
  }
  return parsed.data
}
