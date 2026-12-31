import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

export interface CompanyProfileAddress {
  id: string
  company_id: string
  value_raw: string
  line_1: string | null
  line_2: string | null
  locality: string | null
  region: string | null
  postal_code: string | null
  country_code: string | null
  label: string | null
  primary: boolean
  valid_from: string
  valid_to: string | null
  current_fingerprint: string
}

export interface CompanyProfilePhone {
  id: string
  company_id: string
  contact_point_id: string
  type: 'phone'
  value_raw: string
  value_norm: string
  label: string | null
  primary: boolean
  verified: boolean | null
  ambiguous: boolean
  valid_from: string
  valid_to: string | null
  current_fingerprint: string
}

export interface CompanyProfile {
  addresses: CompanyProfileAddress[]
  phones: CompanyProfilePhone[]
  logo_asset_id: string | null
  logo_asset: null | {
    id: string
    mime: string
    status: string
    size_bytes: string | number | null
    current_version: number
    original_filename: string
  }
}

export class CompanyProfileApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'CompanyProfileApiError'
  }
}

async function writeProfile<T>(companyId: string, suffix: string, method: 'POST' | 'PATCH', body: unknown): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/${suffix}`,
      { method, headers, cache: 'no-store', body: JSON.stringify(body) }
    )
  } catch (error) {
    throw new CompanyProfileApiError(0, 'network', error instanceof Error ? error.message : 'Network error')
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const details =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: Record<string, unknown> }).error
        : null
    throw new CompanyProfileApiError(
      response.status,
      typeof details?.code === 'string' ? details.code : `http_${response.status}`,
      typeof details?.message === 'string' ? details.message : response.statusText
    )
  }
  return payload as T
}

export interface CompanyAddressBody {
  line_1: string | null
  line_2?: string | null
  postal_code?: string | null
  locality?: string | null
  region?: string | null
  country_code?: string | null
  label?: string | null
  primary?: boolean
  expected_current_fingerprint?: string
  expected_version?: number
}

export interface CompanyPhoneBody {
  value: string
  label?: string | null
  primary?: boolean
  verified?: boolean | null
}

export interface CompanyPhoneUpdateBody {
  label?: string | null
  primary?: true
  verified?: boolean | null
  expected_current_fingerprint: string
  expected_version?: number
}

export function addCompanyAddress(companyId: string, body: CompanyAddressBody) {
  return writeProfile<{ id: string }>(companyId, 'postal-addresses', 'POST', body)
}

export function updateCompanyAddress(companyId: string, addressId: string, body: CompanyAddressBody) {
  return writeProfile<{ id: string }>(
    companyId,
    `postal-addresses/${encodeURIComponent(addressId)}`,
    'PATCH',
    body
  )
}

export function endCompanyAddress(companyId: string, addressId: string) {
  return writeProfile<{ id: string }>(
    companyId,
    `postal-addresses/${encodeURIComponent(addressId)}/end`,
    'POST',
    {}
  )
}

export function addCompanyPhone(companyId: string, body: CompanyPhoneBody) {
  return writeProfile<{ id: string }>(companyId, 'phones', 'POST', body)
}

export function updateCompanyPhone(companyId: string, channelId: string, body: CompanyPhoneUpdateBody) {
  return writeProfile<{ id: string }>(
    companyId,
    `phones/${encodeURIComponent(channelId)}`,
    'PATCH',
    body
  )
}

export function endCompanyPhone(companyId: string, channelId: string) {
  return writeProfile<{ id: string }>(
    companyId,
    `phones/${encodeURIComponent(channelId)}/end`,
    'POST',
    {}
  )
}

export async function uploadCompanyLogo(
  companyId: string,
  file: File,
  expectedCurrentAssetId: string | null
): Promise<{ id: string; width: number; height: number }> {
  const headers = new Headers(await getAuthHeaders())
  headers.delete('Content-Type')
  const body = new FormData()
  body.append('expected_current_asset_id', expectedCurrentAssetId ?? '')
  body.append('file', file)
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/logo`,
      { method: 'POST', headers, cache: 'no-store', body }
    )
  } catch (error) {
    throw new CompanyProfileApiError(0, 'network', error instanceof Error ? error.message : 'Network error')
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
    const nestedError =
      body?.error && typeof body.error === 'object' && !Array.isArray(body.error)
        ? (body.error as Record<string, unknown>)
        : null
    const message = [
      nestedError?.message,
      body?.message,
      typeof body?.error === 'string' ? body.error : null,
      response.statusText,
    ].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0
    )
    throw new CompanyProfileApiError(
      response.status,
      typeof nestedError?.code === 'string'
        ? nestedError.code
        : typeof body?.code === 'string'
          ? body.code
          : `http_${response.status}`,
      message ?? `Company logo upload failed (${response.status}).`
    )
  }
  return payload as { id: string; width: number; height: number }
}
