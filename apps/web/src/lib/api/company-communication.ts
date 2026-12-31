import { ContactsV2CommunicationResponseSchema } from '@sara/contracts'
import { z } from 'zod'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type CompanyCommunicationRead = z.output<typeof ContactsV2CommunicationResponseSchema>

export interface CompanyCommunicationQuery {
  cursor?: string
  limit?: 25 | 50 | 100
}

export class CompanyCommunicationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string
  ) {
    super(message)
    this.name = 'CompanyCommunicationError'
  }
}

async function readError(response: Response): Promise<CompanyCommunicationError> {
  const payload: unknown = await response.json().catch(() => null)
  const error =
    payload && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: unknown }).error
      : null
  const code =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : null
  const message =
    error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : `Company communication read failed (${response.status})`
  return new CompanyCommunicationError(response.status, code, message)
}

/** Reads one canonical cursor page of company-scoped direct messages. */
export async function getCompanyCommunication(
  companyId: string,
  query: CompanyCommunicationQuery = {},
  signal?: AbortSignal
): Promise<CompanyCommunicationRead> {
  const params = new URLSearchParams({
    section: 'messages',
    perspective: 'personal',
    limit: String(query.limit ?? 25),
  })
  if (query.cursor) params.set('cursor', query.cursor)

  const headers = new Headers(await getAuthHeaders())
  headers.set('X-Contacts-Contract', 'sara.contacts.v2')
  const response = await fetch(
    `${getApiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/communication?${params}`,
    { headers, signal, cache: 'no-store' }
  )
  if (!response.ok) throw await readError(response)
  return ContactsV2CommunicationResponseSchema.parse(await response.json())
}
