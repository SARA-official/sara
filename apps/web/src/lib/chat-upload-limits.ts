import { getApiBaseUrl } from '@/lib/api-config'
import type { CurrentTenant } from '@/lib/api/current-tenant'
import { authFetch } from '@/lib/auth-utils'

/**
 * The workspace's limit for one chat file that is not a recording
 * (`GET /api/settings/limits/chat-upload`, `effective.maxFileBytes`). The read needs the
 * workspace limits capability; for anyone without it this answers `null` and the caller falls back
 * to the product ceiling (`chatFileLimitBytes` in `chat-upload.ts`).
 */
export async function getChatFileLimitBytes(): Promise<number | null> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/limits/chat-upload`)
  if (!response.ok) return null
  const body = (await response.json().catch(() => null)) as {
    effective?: { maxFileBytes?: unknown }
  } | null
  const value = body?.effective?.maxFileBytes
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * True for someone who can open Settings → Prozesse. The same rule as `isWorkspaceAdminTenant` in
 * `components/settings/settings-route-policy.ts`, stated here because a feature may not import
 * from `components/`.
 */
export function canOpenProcessSettings(tenant: CurrentTenant | null | undefined): boolean {
  return Boolean(tenant && (tenant.role === 'admin' || tenant.is_platform_admin === true))
}
