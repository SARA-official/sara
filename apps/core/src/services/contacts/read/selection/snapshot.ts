import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsV2ListQuerySchema } from '@sara/contracts'
import type { Database } from '../../../../config/database'
import { buildContactListPredicate, resolveAuthorizedContactListScope } from './predicate'
import { ContactListReadService } from '../list/ContactListReadService'

export class ContactSelectionError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'invalid_selection'
      | 'expired_selection'
      | 'request_conflict'
      | 'unavailable'
      | 'unknown_membership'
  ) {
    super(code)
  }
}

interface SnapshotRow {
  id: string
  request_hash: string
  query_hash: string
  mode: 'current_page' | 'entire_query'
  target_count: string | number
  expires_at: Date
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function secret(): Buffer {
  const material = process.env.CONTACTS_SELECTION_SECRET ?? process.env.JWT_SECRET
  if (!material || material.length < 32) throw new ContactSelectionError('unavailable')
  return Buffer.from(material)
}

function sign(payload: string): string {
  const encoded = Buffer.from(payload).toString('base64url')
  return `${encoded}.${createHmac('sha256', secret()).update(encoded).digest('base64url')}`
}

function verify(token: string): string {
  const [encoded, signature, extra] = token.split('.')
  if (!encoded || !signature || extra || token.length > 1024)
    throw new ContactSelectionError('invalid_selection')
  const actual = Buffer.from(signature, 'base64url')
  const expected = createHmac('sha256', secret()).update(encoded).digest()
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new ContactSelectionError('invalid_selection')
  return Buffer.from(encoded, 'base64url').toString('utf8')
}

export interface SelectionInput {
  requestKey: string
  mode: 'current_page' | 'entire_query'
  query: unknown
  contactIds?: readonly string[]
}

export class ContactSelectionService {
  constructor(private readonly db: Kysely<Database>) {}

  async create(request: FastifyRequest, input: SelectionInput) {
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    const parsed = ContactsV2ListQuerySchema.safeParse(input.query)
    const trashDomain = parsed.success && parsed.data.record_domain === 'trash'
    if (
      !parsed.success ||
      (parsed.data.record_domain !== 'active' && !trashDomain) ||
      // The trash is one unfiltered domain (its restore list); it takes no view or filter.
      (trashDomain &&
        ((parsed.data.activity !== undefined && parsed.data.activity !== 'active') ||
          (parsed.data.view !== undefined && parsed.data.view !== 'all') ||
          parsed.data.search ||
          parsed.data.company_ids?.length ||
          parsed.data.initiative_ids?.length ||
          parsed.data.hat_ids?.length ||
          parsed.data.label_ids?.length ||
          parsed.data.tags?.length ||
          parsed.data.formality ||
          parsed.data.introduced_by)) ||
      parsed.data.cursor ||
      parsed.data.label_ids?.length === 0 ||
      (input.mode === 'current_page' &&
        (!input.contactIds?.length || input.contactIds.length > 100)) ||
      (input.mode === 'entire_query' && input.contactIds !== undefined)
    ) {
      throw new ContactSelectionError('invalid_selection')
    }
    const query = parsed.data
    const ids = [...new Set(input.contactIds ?? [])].sort()
    const viewed = !trashDomain && query.view !== undefined && query.view !== 'all'
    if (input.mode === 'current_page' && !trashDomain) {
      // The page is read with its view, so every selected row is one the principal was shown.
      const page = await new ContactListReadService(this.db).read(request, query)
      if (page.availability.state !== 'ready' || !page.data)
        throw new ContactSelectionError('unavailable')
      const pageIds = new Set(page.data.items.map((item) => item.id))
      if (ids.some((id) => !pageIds.has(id))) throw new ContactSelectionError('invalid_selection')
    }
    // A whole view is frozen from the list reader's own candidate set and view predicate. A view
    // whose membership is unknown on the available sources is refused, never frozen partially.
    let viewIds: string[] | null = null
    if (input.mode === 'entire_query' && viewed) {
      const targets = await new ContactListReadService(this.db).selectionTargets(request, query)
      if (targets.membershipUnknown) throw new ContactSelectionError('unknown_membership')
      viewIds = targets.ids
    }
    const requestHash = digest([input.mode, query, ids])
    const queryHash = digest([scope.fingerprint, query])
    const row = await this.db.transaction().execute(async (trx) => {
      // The request key is a durable retry key; a different payload cannot reuse it.
      const existing = (
        await sql<SnapshotRow>`select id, request_hash, query_hash, mode,
        target_count, expires_at from public.contact_selection_snapshot
        where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
          and request_key = ${input.requestKey}`.execute(trx)
      ).rows[0]
      if (existing) {
        if (existing.request_hash !== requestHash)
          throw new ContactSelectionError('request_conflict')
        return existing
      }
      if (query.label_ids?.length) {
        const labels = (
          await sql<{ id: string }>`select id from public.contact_label
          where tenant_id = ${scope.tenantId}::uuid and id in
            (${sql.join(query.label_ids.map((id) => sql`${id}::uuid`))}) and archived_at is null`.execute(
            trx
          )
        ).rows
        if (labels.length !== new Set(query.label_ids).size)
          throw new ContactSelectionError('invalid_selection')
      }
      const created = (
        await sql<SnapshotRow>`insert into public.contact_selection_snapshot
        (tenant_id, user_id, request_key, request_hash, query_hash, mode)
        values (${scope.tenantId}::uuid, ${scope.principalId}::uuid, ${input.requestKey},
          ${requestHash}, ${queryHash}, ${input.mode})
        on conflict (tenant_id, user_id, request_key) do nothing
        returning id, request_hash, query_hash, mode, target_count, expires_at`.execute(trx)
      ).rows[0]
      if (!created) {
        const raced = (
          await sql<SnapshotRow>`select id, request_hash, query_hash, mode,
          target_count, expires_at from public.contact_selection_snapshot
          where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
            and request_key = ${input.requestKey}`.execute(trx)
        ).rows[0]
        if (!raced || raced.request_hash !== requestHash)
          throw new ContactSelectionError('request_conflict')
        return raced
      }
      const predicate = trashDomain
        ? sql`p.tenant_id = ${scope.tenantId}::uuid and p.deleted_at is not null
            and not exists (select 1 from public.contact_merge_redirect merged_away
              where merged_away.tenant_id = p.tenant_id and merged_away.source_id = p.id)`
        : buildContactListPredicate(scope, query)
      const selected =
        input.mode === 'current_page'
          ? sql`and p.id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})`
          : viewIds
            ? viewIds.length
              ? sql`and p.id = any(${`{${viewIds.join(',')}}`}::uuid[])`
              : sql`and false`
            : sql`and true`
      const inserted = await sql`insert into public.contact_selection_target
        (tenant_id, snapshot_id, contact_id)
        select ${scope.tenantId}::uuid, ${created.id}::uuid, p.id
        from public.contact p where ${predicate} ${selected}
        on conflict do nothing`.execute(trx)
      const count = Number(inserted.numAffectedRows ?? 0)
      if (input.mode === 'current_page' && count !== ids.length)
        throw new ContactSelectionError('invalid_selection')
      return (
        await sql<SnapshotRow>`update public.contact_selection_snapshot
        set target_count = ${count} where tenant_id = ${scope.tenantId}::uuid and id = ${created.id}::uuid
        returning id, request_hash, query_hash, mode, target_count, expires_at`.execute(trx)
      ).rows[0]!
    })
    return {
      token: sign(JSON.stringify([scope.tenantId, scope.principalId, row.id])),
      target_count: Number(row.target_count),
      expires_at: row.expires_at.toISOString(),
      query_hash: row.query_hash,
      mode: row.mode,
    }
  }

  async resolve(request: FastifyRequest, token: string) {
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    let tuple: unknown
    try {
      tuple = JSON.parse(verify(token))
    } catch (error) {
      if (error instanceof ContactSelectionError) throw error
      throw new ContactSelectionError('invalid_selection')
    }
    if (
      !Array.isArray(tuple) ||
      tuple.length !== 3 ||
      tuple[0] !== scope.tenantId ||
      tuple[1] !== scope.principalId ||
      typeof tuple[2] !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(tuple[2])
    )
      throw new ContactSelectionError('invalid_selection')
    const snapshot = (
      await sql<SnapshotRow>`select id, request_hash, query_hash, mode,
      target_count, expires_at from public.contact_selection_snapshot
      where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
        and id = ${tuple[2]}::uuid`.execute(this.db)
    ).rows[0]
    if (!snapshot) throw new ContactSelectionError('invalid_selection')
    if (snapshot.expires_at.getTime() <= Date.now())
      throw new ContactSelectionError('expired_selection')
    return { scope, snapshot }
  }
}
