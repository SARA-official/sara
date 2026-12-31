import type { ContactsV2CommunicationQuery } from '@/lib/api/contacts'

export const contactOverviewMessagesQuery = {
  section: 'messages',
  perspective: 'personal',
  limit: 25,
} as const satisfies ContactsV2CommunicationQuery

export function contactsV2DetailProbeKey(
  userId: string | undefined,
  tenantId: string | null | undefined,
  contactId: string
) {
  return ['contacts-v2-detail-probe', userId, tenantId, contactId] as const
}

export function contactsV2OverviewProbeKey(
  userId: string | undefined,
  tenantId: string | null | undefined,
  contactId: string
) {
  return ['contacts-v2-overview-probe', userId, tenantId, contactId] as const
}

export function canHydrateContactPrefetch(
  currentUserId: string | undefined,
  activeTenantId: string | null,
  prefetchedScope: { principalId: string; tenantId: string }
): boolean {
  return (
    currentUserId === prefetchedScope.principalId &&
    (!activeTenantId || activeTenantId === prefetchedScope.tenantId)
  )
}
