import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { PlatformAdminRequestError } from './platform-admin'

export type TenantStatus = 'provisioning' | 'active' | 'suspended' | 'cancelled'
export type BootstrapStatus = 'complete' | 'pending' | 'failed' | 'unknown'

export interface AdminTenantListResponse {
  items: Array<{
    id: string
    name: string
    status: TenantStatus
    owner_email: string | null
    created_at: string
    bootstrap_status: BootstrapStatus
    bootstrap_operation_id: string | null
  }>
  next_cursor: string | null
  totals: { all: number; active: number; suspended: number; bootstrap_issues: number }
}

export interface TenantBootstrapPreview {
  preview_id: string
  preview_token: string
  preview_hash: string
  expires_at: string
  normalized_input: { name: string; owner_email: string; owner_role: 'admin' }
  planned: {
    standard_team: { total: number; create: number; update: number; skip: number }
    defaults: Record<string, 'planned'>
  }
}

export interface TenantBootstrapOperation {
  id: string
  status: 'running' | 'succeeded' | 'partial' | 'failed'
  current_step: string
  tenant: { id: string; name: string } | null
  owner_email: string
  owner_role: 'admin'
  invitation_available: boolean
  invitation_claimed_at: string | null
  invitation_expires_at: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  steps: Array<{
    key: string
    status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
    message: string | null
    updated_at: string | null
  }>
  error: { code: string; message: string } | null
}

export interface TenantDeletionPreview {
  tenant: { id: string; name: string; status: TenantStatus }
  eligible: boolean
  generated_rows: Record<string, number>
  blockers: Array<{ code: string; message: string; table: string | null; count: number }>
}

export interface AdminTenantDetail {
  id: string
  name: string
  status: TenantStatus
  created_at: string
  bootstrap: {
    operation_id: string | null
    status: 'running' | 'succeeded' | 'partial' | 'failed' | 'unknown'
    completed_at: string | null
  }
  owner_invitation: {
    email: string | null
    state: 'pending' | 'accepted' | 'revoked' | 'expired' | 'unavailable'
    expires_at: string | null
    accepted_at: string | null
    link_available: boolean
    replacement_available: boolean
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function read<T>(response: Response, fallback: string): Promise<T> {
  const payload = await response.json().catch(() => null)
  if (response.ok) return payload as T
  throw new PlatformAdminRequestError(
    response.status,
    isRecord(payload) && typeof payload.code === 'string' ? payload.code : 'REQUEST_FAILED',
    isRecord(payload) && typeof payload.error === 'string' ? payload.error : fallback
  )
}

export async function listAdminTenants(input: {
  search?: string
  status?: TenantStatus | ''
  signal?: AbortSignal
}): Promise<AdminTenantListResponse> {
  const query = new URLSearchParams()
  if (input.search?.trim()) query.set('search', input.search.trim())
  if (input.status) query.set('status', input.status)
  const suffix = query.size ? `?${query.toString()}` : ''
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants${suffix}`, {
      cache: 'no-store',
      signal: input.signal,
    }),
    'Tenants could not be loaded.'
  )
}

export async function getAdminTenant(tenantId: string): Promise<AdminTenantDetail> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}`, {
      cache: 'no-store',
    }),
    'Tenant details could not be loaded.'
  )
}

export async function getTenantDeletionPreview(tenantId: string): Promise<TenantDeletionPreview> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}/deletion-preview`, {
      cache: 'no-store',
    }),
    'Tenant deletion eligibility could not be loaded.'
  )
}

export async function revealOwnerInvitation(
  tenantId: string
): Promise<{ token: string; expires_at: string }> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}/owner-invitation/reveal`, {
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({}),
    }),
    'Invitation link could not be revealed.'
  )
}

export async function replaceOwnerInvitation(
  tenantId: string,
  idempotencyKey: string
): Promise<{ token: string; expires_at: string }> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/${tenantId}/owner-invitation/replace`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({}),
    }),
    'Invitation link could not be replaced.'
  )
}

export async function deleteUnusedTenant(input: {
  tenantId: string
  expectedName: string
  internalNote?: string
  idempotencyKey: string
}): Promise<{ id: string; tenant_id: string; tenant_name: string; deleted_at: string }> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/${input.tenantId}/deletion`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify({
        expected_name: input.expectedName,
        ...(input.internalNote?.trim() ? { internal_note: input.internalNote.trim() } : {}),
      }),
    }),
    'Tenant could not be deleted.'
  )
}

export async function previewTenantBootstrap(input: {
  name: string
  ownerEmail: string
}): Promise<TenantBootstrapPreview> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/bootstrap/preview`, {
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({
        name: input.name,
        owner_email: input.ownerEmail,
        owner_role: 'admin',
      }),
    }),
    'Tenant preview failed.'
  )
}

export async function executeTenantBootstrap(input: {
  preview: TenantBootstrapPreview
  internalNote?: string
  confirmedName: string
  idempotencyKey: string
}): Promise<TenantBootstrapOperation> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenants/bootstrap`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify({
        preview_token: input.preview.preview_token,
        preview_hash: input.preview.preview_hash,
        ...(input.internalNote?.trim() ? { audit_reason: input.internalNote.trim() } : {}),
        confirmed_name: input.confirmedName,
      }),
    }),
    'Tenant bootstrap failed.'
  )
}

export async function getTenantBootstrapOperation(
  operationId: string
): Promise<TenantBootstrapOperation> {
  return read(
    await authFetch(`${getApiBaseUrl()}/api/admin/tenant-bootstrap-operations/${operationId}`, {
      cache: 'no-store',
    }),
    'Bootstrap operation could not be loaded.'
  )
}

export async function retryTenantBootstrap(
  operationId: string,
  reason: string
): Promise<TenantBootstrapOperation> {
  return read(
    await authFetch(
      `${getApiBaseUrl()}/api/admin/tenant-bootstrap-operations/${operationId}/retry`,
      { method: 'POST', cache: 'no-store', body: JSON.stringify({ reason }) }
    ),
    'Bootstrap retry failed.'
  )
}

export async function claimTenantInvitation(
  operationId: string,
  reason: string
): Promise<{ token: string; expires_at: string }> {
  return read(
    await authFetch(
      `${getApiBaseUrl()}/api/admin/tenant-bootstrap-operations/${operationId}/invitation/claim`,
      { method: 'POST', cache: 'no-store', body: JSON.stringify({ reason }) }
    ),
    'Invitation could not be claimed.'
  )
}
