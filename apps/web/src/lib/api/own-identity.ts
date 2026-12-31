/**
 * Workspace own identity ("Wer wir sind"): the workspace's own brands, domains and addresses.
 * One canonical source in Core (OwnIdentityService); SARA and every consumer read the same list.
 */
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'

export type OwnIdentitySource =
  | 'manual'
  | 'mailbox_account'
  | 'mailbox_identity'
  | 'user_email'
  | 'outbound_from'
  | 'personal_website'
  | 'hat_identity'
  | 'inbound_recipient'
export type OwnIdentityStrength = 'strong' | 'suggested'
export type OwnIdentityEntryKind = 'domain' | 'address'
/** own = ours, not_own = not ours, derived = forget the manual entry (the undo of both). */
export type OwnIdentityEntryState = 'own' | 'not_own' | 'test_sender' | 'derived'

export interface OwnIdentityEvidence {
  source: OwnIdentitySource
  messages: number | null
  evidence_messages: number | null
  sender_domains: number | null
  addresses: number | null
  first_seen: string | null
  last_seen: string | null
}

export interface OwnIdentityDomain {
  domain: string
  source: OwnIdentitySource
  strength: OwnIdentityStrength
  manual: boolean
  label: string | null
  evidence: OwnIdentityEvidence[]
  first_seen: string | null
  last_seen: string | null
}

export interface OwnIdentityAddress {
  address: string
  source: OwnIdentitySource
  strength: OwnIdentityStrength
  manual: boolean
  messages: number | null
}

export interface OwnIdentity {
  workspace_name: string | null
  domains: OwnIdentityDomain[]
  suggested: OwnIdentityDomain[]
  removed: Array<{
    kind: OwnIdentityEntryKind
    value: string
    removed_at: string
    derived_strength: OwnIdentityStrength | null
  }>
  addresses: OwnIdentityAddress[]
  suggested_addresses: OwnIdentityAddress[]
  /** Exact viewer addresses treated as external senders. */
  test_sender_addresses: string[]
  address_scope: 'viewer' | 'none'
  identity_seed_present: boolean
  below_suggestion_threshold: number
  thresholds: {
    inbound_strong_min_messages: number
    inbound_strong_min_sender_domains_per_address: number
    inbound_strong_max_age_months: number
    inbound_suggest_min_messages: number
  }
  manual_entries: number
  manual_entry_limit: number
  revision: number
  inbound_evidence_complete: boolean
  computed_at: string
  can_manage_domains: boolean
  /** Renaming writes tenant.name; the database admits platform admins only. */
  can_rename_workspace: boolean
}

export class OwnIdentityApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'OwnIdentityApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: { message: response.statusText } }))
    const error = typeof payload.error === 'string' ? { message: payload.error } : payload.error
    throw new OwnIdentityApiError(
      error?.message ?? response.statusText,
      error?.code ?? 'OWN_IDENTITY_FAILED',
      response.status
    )
  }
  return response.json() as Promise<T>
}

export function getOwnIdentity(refresh = false): Promise<OwnIdentity> {
  return request(`/api/workspace/own-identity${refresh ? '?refresh=true' : ''}`)
}

export function setOwnIdentityEntry(input: {
  kind: OwnIdentityEntryKind
  value: string
  state: OwnIdentityEntryState
  label?: string | null
}): Promise<OwnIdentity> {
  return request('/api/workspace/own-identity/entries', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function renameWorkspace(name: string): Promise<OwnIdentity> {
  return request('/api/workspace/own-identity/name', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}
