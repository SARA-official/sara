import { sql, type Kysely } from 'kysely'
import type { ContactsHatCandidate, ContactsHatCandidatePage } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { knownCandidateAddress } from '../read/contactAddress'
import { ContactLifecycleService } from '../lifecycle/service'

/**
 * The hat-scoped sent-contact candidates, read across every hat of the tenant for the Contacts
 * review surface.
 *
 * The rows, their lifecycle and every decision stay with the hat owner
 * (`SentContactIntelligenceService`, routes under `/api/hats/:id/sent-contact-candidates`): this
 * service only reads them, so the review links the existing queue instead of duplicating it. No
 * mail subject or snippet leaves this read; the review decides from address, name and volume.
 */

const STATUSES = ['pending', 'accepted', 'rejected', 'merged'] as const
export type HatCandidateStatus = (typeof STATUSES)[number]

interface CandidateRow {
  id: string
  hat_id: string
  hat_name: string | null
  user_id: string
  email_norm: string
  display_name: string | null
  company_name: string | null
  outbound_count: number
  inbound_count: number
  status: string
  updated_at: Date
  suggested_contact_id: string | null
  source_json: Record<string, unknown> | null
}

interface MatchRow {
  id: string
  email: string
  deleted_at: Date | null
  target_id: string | null
  display_name: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function nameParse(sourceJson: Record<string, unknown>): ContactsHatCandidate['name_parse'] {
  const parse = asRecord(sourceJson.name_parse)
  if (!Object.keys(parse).length) return null
  return {
    title_before: text(parse.title_before),
    first_name: text(parse.first_name),
    last_name: text(parse.last_name),
    title_after: text(parse.title_after),
    requires_review: typeof parse.requires_review === 'boolean' ? parse.requires_review : null,
  }
}

export class HatContactCandidateReadService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly lifecycle = new ContactLifecycleService(db)
  ) {}

  /** People found in the actor's own sent mail, as in SentContactIntelligenceService. */
  async list(input: {
    tenantId: string
    actorId: string
    status: HatCandidateStatus | 'all'
    page: number
    pageSize: number
    search?: string
    hatId?: string
  }): Promise<ContactsHatCandidatePage> {
    const { tenantId, page, pageSize } = input
    const search = input.search?.trim() ? `%${input.search.trim()}%` : null
    const statusFilter = input.status === 'all' ? sql`` : sql`and c.status = ${input.status}`
    const hatFilter = input.hatId ? sql`and c.hat_id = ${input.hatId}::uuid` : sql``
    const searchFilter = search
      ? sql`and (c.email_norm ilike ${search} or c.display_name ilike ${search}
          or c.company_name ilike ${search})`
      : sql``
    const offset = Math.max(0, (page - 1) * pageSize)

    const unlinked = sql`and (c.status <> 'pending' OR NOT ${knownCandidateAddress(tenantId, 'c')})`
    const [rows, totals, statusCounts, hats] = await Promise.all([
      sql<CandidateRow>`
        select c.id, c.hat_id, h.name as hat_name, c.user_id, c.email_norm, c.display_name,
          c.company_name, c.outbound_count, c.inbound_count, c.status, c.updated_at,
          c.suggested_contact_id, c.source_json
        from public.contact_candidate c
        left join public.hats h on h.id = c.hat_id and h.tenant_id = c.tenant_id
        where c.tenant_id = ${tenantId}::uuid and c.user_id = ${input.actorId}::uuid ${unlinked} ${statusFilter} ${hatFilter} ${searchFilter}
        order by c.outbound_count desc, c.updated_at desc, c.id desc
        limit ${pageSize} offset ${offset}
      `.execute(this.db),
      sql<{ total: string }>`
        select count(*)::text as total from public.contact_candidate c
        where c.tenant_id = ${tenantId}::uuid and c.user_id = ${input.actorId}::uuid ${unlinked} ${statusFilter} ${hatFilter} ${searchFilter}
      `.execute(this.db),
      sql<{ status: string; count: string }>`
        select status, count(*)::text as count from public.contact_candidate c
        where tenant_id = ${tenantId}::uuid and user_id = ${input.actorId}::uuid ${unlinked} group by status
      `.execute(this.db),
      sql<{ id: string; name: string | null; pending: string }>`
        select c.hat_id as id, max(h.name) as name,
          count(*) filter (where c.status = 'pending')::text as pending
        from public.contact_candidate c
        left join public.hats h on h.id = c.hat_id and h.tenant_id = c.tenant_id
        where c.tenant_id = ${tenantId}::uuid and c.user_id = ${input.actorId}::uuid ${unlinked}
        group by c.hat_id order by max(h.name) nulls last, c.hat_id
      `.execute(this.db),
    ])

    const items = await this.withContacts(tenantId, input.actorId, rows.rows)
    return {
      items,
      total: Number(totals.rows[0]?.total ?? 0),
      page,
      page_size: pageSize,
      status_counts: Object.fromEntries(
        STATUSES.map((status) => [
          status,
          Number(statusCounts.rows.find((row) => row.status === status)?.count ?? 0),
        ])
      ) as ContactsHatCandidatePage['status_counts'],
      hats: hats.rows.map((row) => ({ id: row.id, name: row.name, pending: Number(row.pending) })),
    }
  }

  /**
   * Which contact an acceptance would attach to, resolved the way `acceptCandidate` resolves it:
   * a named suggestion wins, otherwise the contacts that carry this address as their primary one.
   * A merged-away match follows its redirect; a trashed one is reported as trashed, because Core
   * refuses the acceptance until it is restored.
   */
  private async withContacts(
    tenantId: string,
    actorId: string,
    rows: CandidateRow[]
  ): Promise<ContactsHatCandidate[]> {
    const emails = [...new Set(rows.map((row) => row.email_norm).filter(Boolean))]
    const suggestedIds = [
      ...new Set(rows.map((row) => row.suggested_contact_id).filter((id): id is string => !!id)),
    ]
    const matches = emails.length
      ? (
          await sql<MatchRow>`
            select p.id, lower(coalesce(p.contacts->>'email', '')) as email, p.deleted_at,
              r.target_id, coalesce(
                nullif(btrim(concat_ws(' ', nullif(btrim(p.first_name), ''),
                  nullif(btrim(p.last_name), ''))), ''),
                nullif(btrim(p.nickname), ''),
                nullif(btrim(p.contacts->>'email'), ''),
                nullif(btrim(p.contacts->>'phone'), '')
              ) as display_name
            from public.contact p
            left join public.contact_merge_redirect r
              on r.tenant_id = p.tenant_id and r.source_id = p.id
            where p.tenant_id = ${tenantId}::uuid
              and lower(coalesce(p.contacts->>'email', '')) = any(${emails}::text[])
            order by p.id
          `.execute(this.db)
        ).rows
      : []
    const suggested = suggestedIds.length
      ? (
          await sql<MatchRow>`
            select p.id, lower(coalesce(p.contacts->>'email', '')) as email, p.deleted_at,
              r.target_id, coalesce(
                nullif(btrim(concat_ws(' ', nullif(btrim(p.first_name), ''),
                  nullif(btrim(p.last_name), ''))), ''),
                nullif(btrim(p.nickname), ''),
                nullif(btrim(p.contacts->>'email'), ''),
                nullif(btrim(p.contacts->>'phone'), '')
              ) as display_name
            from public.contact p
            left join public.contact_merge_redirect r
              on r.tenant_id = p.tenant_id and r.source_id = p.id
            where p.tenant_id = ${tenantId}::uuid and p.id = any(${suggestedIds}::uuid[])
          `.execute(this.db)
        ).rows
      : []
    const byId = new Map(suggested.map((row) => [row.id, row]))
    const byEmail = new Map<string, MatchRow[]>()
    for (const row of matches) byEmail.set(row.email, [...(byEmail.get(row.email) ?? []), row])

    const items: ContactsHatCandidate[] = []
    for (const row of rows) {
      const candidates = row.suggested_contact_id
        ? [byId.get(row.suggested_contact_id)].filter((match): match is MatchRow => !!match)
        : (byEmail.get(row.email_norm) ?? [])
      const matchedBy: 'suggested' | 'address' = row.suggested_contact_id ? 'suggested' : 'address'
      let contact: ContactsHatCandidate['contact'] = null
      for (const match of candidates) {
        // A merged source leads to the surviving contact; Core follows the same redirect.
        const resolved = match.target_id
          ? await this.lifecycle.resolveContact(tenantId, match.id)
          : { state: match.deleted_at ? ('trash' as const) : ('active' as const), id: match.id }
        if (resolved.state === 'missing') continue
        const name =
          resolved.id === match.id
            ? match.display_name
            : await this.contactName(tenantId, resolved.id)
        const entry = {
          id: resolved.id,
          display_name: name,
          state: resolved.state,
          matched_by: matchedBy,
        }
        if (resolved.state === 'active') {
          contact = entry
          break
        }
        contact ??= entry
      }
      items.push({
        id: row.id,
        hat_id: row.hat_id,
        hat_name: row.hat_name,
        email: row.email_norm,
        display_name: row.display_name,
        company_name: row.company_name,
        outbound_count: Number(row.outbound_count),
        inbound_count: Number(row.inbound_count),
        status: (STATUSES as readonly string[]).includes(row.status)
          ? (row.status as HatCandidateStatus)
          : 'pending',
        updated_at: new Date(row.updated_at).toISOString(),
        own_mailbox: row.user_id === actorId,
        contact,
        name_parse: nameParse(asRecord(row.source_json)),
      })
    }
    return items
  }

  private async contactName(tenantId: string, id: string): Promise<string | null> {
    const row = (
      await sql<{ display_name: string | null }>`
        select coalesce(
          nullif(btrim(concat_ws(' ', nullif(btrim(first_name), ''), nullif(btrim(last_name), ''))), ''),
          nullif(btrim(nickname), ''),
          nullif(btrim(contacts->>'email'), ''),
          nullif(btrim(contacts->>'phone'), '')
        ) as display_name
        from public.contact where tenant_id = ${tenantId}::uuid and id = ${id}::uuid
      `.execute(this.db)
    ).rows[0]
    // A contact whose name is not known is named by its address, as the list and detail do.
    return row?.display_name ?? null
  }
}

export const hatContactCandidateReadService = new HatContactCandidateReadService()
