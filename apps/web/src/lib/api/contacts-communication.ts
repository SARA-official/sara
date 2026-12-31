/**
 * The contact's Communication tab: its collection pages (with what a reply needs and where a row
 * opens) and the traffic card's metrics. Everything here is computed by Core under one scope;
 * the browser only renders it.
 */
import { z } from 'zod'
import type { ContactsV2CommunicationReplyReason } from '@sara/contracts'
import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import { ContactsV2HttpError, type ContactsV2CommunicationQuery } from './contacts'

const SectionSchema = z.enum(['messages', 'threads', 'workstreams', 'cohorts', 'connections'])

const CountSchema = z.discriminatedUnion('relation', [
  z.object({ relation: z.literal('exact'), value: z.number().int().nonnegative() }),
  z.object({ relation: z.literal('lower_bound'), value: z.number().int().nonnegative() }),
  z.object({ relation: z.literal('unknown'), value: z.null() }),
])

const ScopeSchema = z.object({
  tenant_id: z.string(),
  principal_id: z.string(),
  workspace_id: z.string().nullable().optional(),
  perspective: z.literal('personal'),
  account_ids: z.array(z.string()),
  permission_revision: z.string(),
  applied_filters: z.record(z.string(), z.unknown()),
})

const CoverageSchema = z.object({
  quality: z.enum(['complete', 'partial', 'unknown']),
  reason_codes: z.array(z.string()),
  sources: z.array(
    z.object({ source: z.string(), quality: z.enum(['complete', 'partial', 'unknown']) })
  ),
})

const FreshnessSchema = z.object({
  state: z.enum(['current', 'stale', 'rebuilding']),
  source_watermark: z.string().nullable(),
  generated_at: z.string().nullable(),
})

const REPLY_REASONS = [
  'no_thread',
  'no_recipient',
  'sender_not_found',
  'sender_unsupported',
  'sender_reauth_required',
  'sender_paused',
  'sender_mail_disabled',
  'sender_send_not_permitted',
  'sender_no_address',
] as const satisfies readonly ContactsV2CommunicationReplyReason[]

/** Core's reply context for one message; an unknown reason code stays readable as `unknown`. */
export const CommunicationReplySchema = z.object({
  message_id: z.string(),
  thread_id: z.string().nullable(),
  subject: z.string().nullable(),
  to: z.array(z.string()),
  account_id: z.string(),
  available: z.boolean(),
  reason_code: z
    .enum(REPLY_REASONS)
    .or(z.string().transform(() => 'unknown' as const))
    .nullable(),
})
export type CommunicationReply = z.output<typeof CommunicationReplySchema>

export const ContactCommunicationPageSchema = z.object({
  scope: ScopeSchema.extend({
    relevance_policy: z.string().optional(),
    dedup_state: z.string().optional(),
  }),
  availability: z
    .object({ state: z.string(), reason_code: z.string().nullable().optional() })
    .optional(),
  coverage: CoverageSchema,
  freshness: FreshnessSchema,
  data: z
    .object({
      items: z.array(
        z.object({
          id: z.string(),
          kind: SectionSchema,
          occurred_at: z.string(),
          subject: z.string().nullable(),
          direction: z.enum(['inbound', 'outbound', 'other', 'unknown']),
          message_count_in_scope: z.number().int().nonnegative().optional(),
          message_count_total: z.number().int().nonnegative().nullable().optional(),
          metric_scope: z.literal('filtered').optional(),
          evidence_href: z.string().nullable().optional(),
          evidence_kind: z.enum(['message', 'latest_message', 'contact']).nullable().optional(),
          reply: CommunicationReplySchema.nullable().optional(),
        })
      ),
      count: CountSchema,
      page_info: z.object({
        mode: z.literal('cursor'),
        page_size: z.number().int().positive(),
        dataset_revision: z.string(),
        has_more: z.boolean(),
        next_cursor: z.string().nullable(),
      }),
    })
    .nullable(),
})
export type ContactCommunicationPage = z.output<typeof ContactCommunicationPageSchema>
export type ContactCommunicationItem = NonNullable<
  ContactCommunicationPage['data']
>['items'][number]

const LatencySchema = z.object({
  state: z.enum(['measured', 'insufficient_sample', 'unknown']),
  median_seconds: z.number().nonnegative().nullable(),
  sample_size: z.number().int().nonnegative().nullable(),
  reason_code: z.string().nullable(),
})
export type CommunicationLatency = z.output<typeof LatencySchema>

export const ContactCommunicationMetricsSchema = z.object({
  scope: ScopeSchema,
  coverage: CoverageSchema,
  freshness: FreshnessSchema,
  data: z
    .object({
      contact_id: z.string(),
      exchange: z.object({
        state: z.enum(['measured', 'no_exchange', 'unknown']),
        inbound: CountSchema,
        outbound: CountSchema,
        ratio_bps: z
          .object({
            inbound: z.number().int().min(0).max(10_000),
            outbound: z.number().int().min(0).max(10_000),
          })
          .nullable(),
      }),
      reply_latency: z.object({
        definition: z.string(),
        unit: z.literal('seconds'),
        min_sample: z.number().int().positive(),
        yours: LatencySchema,
        theirs: LatencySchema,
      }),
    })
    .nullable(),
})
export type ContactCommunicationMetrics = z.output<typeof ContactCommunicationMetricsSchema>

export type CommunicationFilters = Pick<
  ContactsV2CommunicationQuery,
  'account_ids' | 'address_ids' | 'from_date' | 'to_date' | 'time_zone'
>

async function communicationRead<T>(
  path: string,
  schema: { parse: (value: unknown) => T },
  options: RequestDeadlineOptions
): Promise<T> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Loading communication timed out. Try again.' },
    async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      headers.set('X-Contacts-Contract', 'sara.contacts.v2')
      const response = await fetch(`${getApiBaseUrl()}${path}`, {
        headers,
        signal,
        cache: 'no-store',
      })
      if (!response.ok) throw new ContactsV2HttpError(response.status)
      return schema.parse(await guard(response.json()))
    }
  )
}

function filterParams(params: URLSearchParams, filters: CommunicationFilters): URLSearchParams {
  for (const accountId of filters.account_ids ?? []) params.append('account_ids', accountId)
  for (const addressId of filters.address_ids ?? []) params.append('address_ids', addressId)
  if (filters.from_date) params.set('from_date', filters.from_date)
  if (filters.to_date) params.set('to_date', filters.to_date)
  if (filters.time_zone && (filters.from_date || filters.to_date))
    params.set('time_zone', filters.time_zone)
  return params
}

/** `GET /api/contacts/:id/communication`: one cursor page of one collection. */
export function getContactCommunicationPage(
  id: string,
  query: ContactsV2CommunicationQuery,
  options: RequestDeadlineOptions = {}
): Promise<ContactCommunicationPage> {
  const params = filterParams(
    new URLSearchParams({
      section: query.section,
      perspective: query.perspective,
      limit: String(query.limit ?? 25),
    }),
    query
  )
  if (query.cursor) params.set('cursor', query.cursor)
  return communicationRead(
    `/api/contacts/${encodeURIComponent(id)}/communication?${params}`,
    ContactCommunicationPageSchema,
    options
  )
}

/** `GET /api/contacts/:id/communication/metrics`: the traffic card's figures, same filters. */
export function getContactCommunicationMetrics(
  id: string,
  filters: CommunicationFilters,
  options: RequestDeadlineOptions = {}
): Promise<ContactCommunicationMetrics> {
  const params = filterParams(new URLSearchParams({ perspective: 'personal' }), filters)
  return communicationRead(
    `/api/contacts/${encodeURIComponent(id)}/communication/metrics?${params}`,
    ContactCommunicationMetricsSchema,
    options
  )
}
