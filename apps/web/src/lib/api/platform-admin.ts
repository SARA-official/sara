import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export interface PlatformAdminCapability {
  platformAdmin: boolean
}

export interface PlatformAdminTenantOption {
  id: string
  name: string
}

export class PlatformAdminRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PlatformAdminRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readResponse(response: Response, fallbackMessage: string): Promise<unknown> {
  const payload = await response.json().catch(() => null)
  if (response.ok) return payload

  const code =
    isRecord(payload) && typeof payload.code === 'string' ? payload.code : 'REQUEST_FAILED'
  const message =
    isRecord(payload) && typeof payload.error === 'string' ? payload.error : fallbackMessage
  throw new PlatformAdminRequestError(response.status, code, message)
}

export async function getPlatformAdminCapability(
  signal?: AbortSignal
): Promise<PlatformAdminCapability> {
  const response = await authFetch(`${getApiBaseUrl()}/api/me`, {
    cache: 'no-store',
    signal,
  })
  const payload = await readResponse(response, 'Platform access could not be verified.')

  if (!isRecord(payload) || typeof payload.platform_admin !== 'boolean') {
    throw new PlatformAdminRequestError(
      502,
      'INVALID_ME_RESPONSE',
      'The current account returned an invalid authorization response.'
    )
  }

  return { platformAdmin: payload.platform_admin }
}

export async function listPlatformAdminTenants(
  signal?: AbortSignal
): Promise<PlatformAdminTenantOption[]> {
  const response = await authFetch(`${getApiBaseUrl()}/api/admin/tenants/selector`, {
    cache: 'no-store',
    signal,
  })
  const payload = await readResponse(response, 'Authorized workspaces could not be loaded.')

  if (!Array.isArray(payload)) {
    throw new PlatformAdminRequestError(
      502,
      'INVALID_TENANT_RESPONSE',
      'The workspace list returned an invalid response.'
    )
  }

  return payload.flatMap((tenant): PlatformAdminTenantOption[] => {
    if (
      !isRecord(tenant) ||
      typeof tenant.id !== 'string' ||
      tenant.id.trim().length === 0 ||
      typeof tenant.name !== 'string' ||
      tenant.name.trim().length === 0
    ) {
      return []
    }

    return [{ id: tenant.id, name: tenant.name }]
  })
}
