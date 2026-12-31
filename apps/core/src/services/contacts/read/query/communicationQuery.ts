import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { sql, type RawBuilder } from 'kysely'
import type { AuthorizedContactScope } from '../scope/AuthorizedContactScope'

export type CommunicationSection =
  | 'messages'
  | 'threads'
  | 'workstreams'
  | 'cohorts'
  | 'connections'
export type CommunicationDirectionFilter = 'inbound' | 'outbound' | 'other'
export interface CommunicationQuery {
  section: CommunicationSection
  from?: string
  to?: string
  limit: 25 | 50 | 100
  cursor?: string
  /** Messages only; the same direction `scopedMessageDirection` reports for each row. */
  direction?: CommunicationDirectionFilter
}
export interface NormalizedCommunicationQuery extends Omit<CommunicationQuery, 'from' | 'to'> {
  from: string | null
  to: string | null
  sort: 'occurred_at_desc_id_desc'
  relevance: 'address_participation'
}
export class CommunicationQueryError extends Error {
  constructor(readonly code: 'invalid_query' | 'invalid_cursor' | 'stale_cursor') {
    super(code)
  }
}

export function normalizeCommunicationQuery(
  query: CommunicationQuery
): NormalizedCommunicationQuery {
  if (
    !['messages', 'threads', 'workstreams', 'cohorts', 'connections'].includes(query.section) ||
    ![25, 50, 100].includes(query.limit) ||
    (query.direction !== undefined &&
      (query.section !== 'messages' || !['inbound', 'outbound', 'other'].includes(query.direction)))
  )
    throw new CommunicationQueryError('invalid_query')
  if (
    [query.from, query.to].some(
      (value) => value !== undefined && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    )
  )
    throw new CommunicationQueryError('invalid_query')
  const from = query.from === undefined ? null : new Date(query.from)
  const to = query.to === undefined ? null : new Date(query.to)
  if (
    (from && !Number.isFinite(from.getTime())) ||
    (to && !Number.isFinite(to.getTime())) ||
    (from && to && from >= to)
  )
    throw new CommunicationQueryError('invalid_query')
  return {
    ...query,
    from: from?.toISOString() ?? null,
    to: to?.toISOString() ?? null,
    sort: 'occurred_at_desc_id_desc',
    relevance: 'address_participation',
  }
}

export function communicationQueryFingerprint(
  scope: AuthorizedContactScope,
  query: NormalizedCommunicationQuery
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.fingerprint,
        scope.principalId,
        query.section,
        query.from,
        query.to,
        query.limit,
        query.sort,
        query.relevance,
        // Appended only when set, so unfiltered fingerprints (and live cursors) stay unchanged.
        ...(query.direction ? [query.direction] : []),
      ])
    )
    .digest('hex')
}

function contactAddressMatch(scope: AuthorizedContactScope, column: string): RawBuilder<boolean> {
  const addresses = sql.join(scope.addresses.map((address) => sql`${address}`))
  return sql<boolean>`exists (
    select 1 from jsonb_array_elements(coalesce(${sql.ref(`em.${column}`)}::jsonb, '[]'::jsonb)) as recipient(value)
    where lower(coalesce(recipient.value->>'email', trim(both '"' from recipient.value::text))) in (${addresses})
  )`
}

/** Direction is relative to this contact; CC/BCC is participation, not direct mail. */
export function scopedMessageDirection(scope: AuthorizedContactScope): RawBuilder<string> {
  const addresses = sql.join(scope.addresses.map((address) => sql`${address}`))
  return sql<string>`case
    when em.from_email_norm in (${addresses}) then 'inbound'
    when ${contactAddressMatch(scope, 'to_addrs')} or ${contactAddressMatch(scope, 'to_emails_norm')} then 'outbound'
    else 'other' end`
}

/** One predicate feeds both count and rows; every message must belong to this user and one selected mailbox. */
export function scopedMessagePredicate(
  scope: AuthorizedContactScope,
  query: NormalizedCommunicationQuery
): RawBuilder<boolean> {
  if (!scope.sourceKnown || scope.accountIds.length === 0 || scope.addresses.length === 0) {
    return sql<boolean>`false`
  }
  const accounts = sql.join(scope.accountIds.map((id) => sql`${id}::uuid`))
  const addresses = sql.join(scope.addresses.map((address) => sql`${address}`))
  const matched = sql<boolean>`(
    em.from_email_norm in (${addresses}) or ${contactAddressMatch(scope, 'to_addrs')} or
    ${contactAddressMatch(scope, 'to_emails_norm')} or ${contactAddressMatch(scope, 'cc_addrs')} or
    ${contactAddressMatch(scope, 'cc_emails_norm')} or ${contactAddressMatch(scope, 'bcc_addrs')} or
    ${contactAddressMatch(scope, 'bcc_emails_norm')}
  )`
  return sql<boolean>`em.tenant_id = ${scope.tenantId}::uuid
    and em.user_id = ${scope.principalId}::uuid
    and em.source_account_id in (${accounts}) and em.deleted_at is null
    and coalesce(em.sent_at, em.received_at) is not null
    and ${matched}
    and (${query.from}::timestamptz is null or coalesce(em.sent_at, em.received_at) >= ${query.from}::timestamptz)
    and (${query.to}::timestamptz is null or coalesce(em.sent_at, em.received_at) < ${query.to}::timestamptz)`
}

interface CursorPayload {
  v: 1
  fingerprint: string
  revision: string
  sort: 'occurred_at_desc_id_desc'
  at: string
  id: string
  expires: number
}

export function encodeCommunicationCursor(
  binding: { fingerprint: string; revision: string; at: string; id: string },
  secret: Buffer,
  now = Date.now()
): string {
  if (secret.length < 32) throw new Error('Communication cursor secret must be at least 32 bytes')
  const payload: CursorPayload = {
    v: 1,
    ...binding,
    sort: 'occurred_at_desc_id_desc',
    expires: now + 15 * 60_000,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

export function decodeCommunicationCursor(
  token: string,
  expected: { fingerprint: string; revision: string },
  secret: Buffer,
  now = Date.now()
): { at: string; id: string } {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra || body.length > 2048 || secret.length < 32)
    throw new CommunicationQueryError('invalid_cursor')
  const supplied = Buffer.from(signature, 'base64url')
  const actual = createHmac('sha256', secret).update(body).digest()
  if (supplied.length !== actual.length || !timingSafeEqual(supplied, actual))
    throw new CommunicationQueryError('invalid_cursor')
  let payload: CursorPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload
  } catch {
    throw new CommunicationQueryError('invalid_cursor')
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    payload.v !== 1 ||
    payload.sort !== 'occurred_at_desc_id_desc' ||
    payload.fingerprint !== expected.fingerprint ||
    !Number.isFinite(payload.expires) ||
    payload.expires <= now ||
    !Number.isFinite(Date.parse(payload.at)) ||
    !/^[0-9a-f-]{36}$/i.test(payload.id)
  )
    throw new CommunicationQueryError('invalid_cursor')
  if (payload.revision !== expected.revision) throw new CommunicationQueryError('stale_cursor')
  return { at: payload.at, id: payload.id }
}
