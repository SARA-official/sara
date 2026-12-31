import { z } from 'zod'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'

export const BUSINESS_RELATIONSHIPS = ['customer', 'supplier', 'partner', 'private', 'unclear'] as const
const readSchema = z.object({
  scope: z.object({ tenant_id: z.string(), principal_id: z.string() }),
  business_relationship: z.enum(BUSINESS_RELATIONSHIPS).nullable(),
  record_version: z.number().int().nonnegative(),
  can_write: z.boolean(),
})
export type BusinessRelationship = typeof BUSINESS_RELATIONSHIPS[number]
export type BusinessRelationshipRead = z.infer<typeof readSchema>

export class BusinessRelationshipError extends Error {
  constructor(readonly status: number) { super('Contact relationship request failed') }
}

export function contactBusinessRelationship(
  contactId: string,
  options: RequestDeadlineOptions = {},
  change?: { business_relationship: BusinessRelationship | null; expected_version: number },
): Promise<BusinessRelationshipRead> {
  return runWithRequestDeadline({ ...options, timeoutMessage: 'Loading the contact relationship timed out. Try again.' }, async ({ signal, guard }) => {
    const headers = new Headers(await guard(getAuthHeaders()))
    if (change) headers.set('Content-Type', 'application/json')
    const response = await fetch(`${getApiBaseUrl()}/api/contacts/${encodeURIComponent(contactId)}/business-relationship`, {
      method: change ? 'PATCH' : 'GET', headers, signal, cache: 'no-store',
      ...(change ? { body: JSON.stringify(change) } : {}),
    })
    if (!response.ok) throw new BusinessRelationshipError(response.status)
    return readSchema.parse(await response.json())
  })
}

export function businessRelationshipLabel(value: unknown, locale: string): string {
  const de = locale.startsWith('de')
  const labels: Record<string, string> = de
    ? { customer: 'Kunde', supplier: 'Lieferant', partner: 'Partner', private: 'privat', unclear: 'unklar' }
    : { customer: 'Customer', supplier: 'Supplier', partner: 'Partner', private: 'Private', unclear: 'Unclear' }
  return typeof value === 'string' && labels[value] ? labels[value] : de ? 'Nicht hinterlegt' : 'Not recorded'
}
