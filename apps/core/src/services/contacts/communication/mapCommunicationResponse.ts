import {
  CONTACTS_V2_SCHEMA_VERSION,
  ContactsV2CommunicationMetricsResponseSchema,
  ContactsV2CommunicationResponseSchema,
} from '@sara/contracts'
import type {
  ContactCommunicationMetricsResult,
  ContactCommunicationResult,
} from './ContactCommunicationReadService'

/** The mail workspace opens one message by id; it is the only canonical mail destination. */
export function messageHref(messageId: string): string {
  return `/emails?message=${encodeURIComponent(messageId)}`
}

function wireMetadata(
  result: Pick<ContactCommunicationResult, 'scope' | 'coverage' | 'freshness'>,
  requestId: string,
  serverNow: string
) {
  return {
    schema_version: CONTACTS_V2_SCHEMA_VERSION,
    request_id: requestId,
    scope: {
      tenant_id: result.scope.tenant_id,
      workspace_id: null,
      principal_id: result.scope.principal_id,
      perspective: result.scope.perspective,
      account_ids: result.scope.account_ids,
      permission_revision: result.scope.permission_revision,
      applied_filters: result.scope.applied_filters,
    },
    availability: { state: 'ready' as const, reason_code: null, binding_wave: null },
    coverage: {
      ...result.coverage,
      from: (result.scope.applied_filters.from as string | null | undefined) ?? null,
      to: (result.scope.applied_filters.to as string | null | undefined) ?? null,
    },
    freshness: {
      ...result.freshness,
      projection_version: null,
    },
    server_now: serverNow,
  }
}

/** Preserve the service's scoped rows, counts, and continuation in the W07 wire contract. */
export function mapCommunicationResponse(
  result: ContactCommunicationResult,
  requestId: string,
  serverNow = new Date().toISOString()
) {
  return ContactsV2CommunicationResponseSchema.parse({
    ...wireMetadata(result, requestId, serverNow),
    data: result.data && {
      items: result.data.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        occurred_at: item.occurred_at,
        subject: item.subject,
        direction: item.direction,
        message_count_in_scope: item.message_count_in_scope,
        message_count_total: item.message_count_total,
        metric_scope: item.metric_scope,
        // A message opens itself; a conversation, work context or group opens its newest email
        // in this scope; a connection opens that contact.
        evidence_href:
          item.kind === 'connections'
            ? `/contacts/${encodeURIComponent(item.id)}`
            : item.latest_message_id
              ? messageHref(item.latest_message_id)
              : null,
        evidence_kind:
          item.kind === 'connections'
            ? ('contact' as const)
            : item.latest_message_id
              ? item.kind === 'messages'
                ? ('message' as const)
                : ('latest_message' as const)
              : null,
        ...(item.reply !== undefined ? { reply: item.reply } : {}),
      })),
      page_info: result.data.page_info,
      count: result.data.count,
      applied_filters: result.scope.applied_filters,
      adjustments: [],
    },
  })
}

/** The traffic card's metrics in the contacts read envelope. */
export function mapCommunicationMetricsResponse(
  result: ContactCommunicationMetricsResult,
  requestId: string,
  serverNow = new Date().toISOString()
) {
  return ContactsV2CommunicationMetricsResponseSchema.parse({
    ...wireMetadata(result, requestId, serverNow),
    data: result.data,
  })
}
