import { createHash, randomUUID } from 'crypto'
import { sql, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { OperationError } from '../../../utils/errors'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { recordChannelObservation } from '../provenance/channel-observation'
import { candidateContactIds, knownCandidateAddress, lockCandidateAddress } from '../read/contactAddress'
import { ContactLifecycleService, deletedAddressError } from '../lifecycle/service'

type Disposition = 'pending' | 'linked' | 'created_contact' | 'classified' | 'ignored'
export type CandidateDecision = 'create' | 'link' | 'classify' | 'ignore' | 'reopen'
export type Classification = 'person' | 'company_mailbox' | 'system_sender' | 'other_non_person'

export function candidateIntentHash(input: {
  tenantId: string
  actorId: string
  requestId: string
  addressRef: string
  expectedVersion: number
  decision: CandidateDecision
  contactId: string | null
  classification?: Classification
  firstName?: string
  lastName?: string
  recreateDeleted?: boolean
}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        tenantId: input.tenantId,
        actorId: input.actorId,
        requestId: input.requestId,
        addressRef: input.addressRef,
        expectedVersion: input.expectedVersion,
        decision: input.decision,
        contactId: input.contactId,
        classification: input.classification ?? null,
        firstName: input.firstName ?? null,
        lastName: input.lastName ?? null,
        // Present only when confirmed, so every earlier receipt keeps its hash.
        ...(input.recreateDeleted ? { recreateDeleted: true } : {}),
      })
    )
    .digest('hex')
}

interface CandidateRow {
  id: string
  email_norm: string
  display_name: string | null
  first_name: string | null
  last_name: string | null
  status: string
  source_json: Record<string, unknown>
  thread_count: number
  review_version: number | null
  disposition: Disposition | null
  classification: Classification | null
  contact_id: string | null
}

interface SourceRow {
  source_account_id: string
  source_provider: string
  thread_count: number
  message_count: number
  sync_states: string[]
}

const db = getDatabase()
const addressRef = (id: string) => `candidate:${id}`
const candidateIdFromRef = (value: string) => {
  const match = /^candidate:([0-9a-f]{8}-[0-9a-f-]{27,})$/i.exec(value)
  if (!match) throw new OperationError('Invalid address reference', 'BAD_REQUEST', 400)
  return match[1]!
}
const legacyDisposition = (row: CandidateRow): Disposition =>
  row.disposition ??
  (row.status === 'rejected'
    ? 'ignored'
    : row.status === 'accepted' || row.status === 'merged'
      ? 'linked'
      : 'pending')

/**
 * The mail sources behind a whole page of addresses, in one statement.
 *
 * It used to be one statement per row: a page of 50 addresses cost 51 round trips, each a join
 * across `thread_participant`, `email_thread` and `integration_account` (measured by lane G-1).
 * The grouping is the same, with the address as an extra key, so each address gets exactly the
 * rows it got before.
 */
async function sourcesByAddress(
  tenantId: string,
  actorId: string,
  emails: readonly string[]
): Promise<Map<string, SourceRow[]>> {
  const byAddress = new Map<string, SourceRow[]>()
  for (const email of emails) byAddress.set(email, [])
  if (!emails.length) return byAddress
  const result = await sql<SourceRow & { email_norm: string }>`
    SELECT lower(tp.email_norm) AS email_norm, et.source_account_id, et.source_provider::text,
      count(DISTINCT et.id)::int AS thread_count,
      coalesce(sum(tp.message_count), 0)::int AS message_count,
      array_agg(DISTINCT et.sync_state::text) AS sync_states
    FROM public.thread_participant tp
    JOIN public.email_thread et ON et.id = tp.thread_id
    JOIN public.integration_account a ON a.id = et.source_account_id
    WHERE et.tenant_id = ${tenantId}::uuid AND et.user_id = ${actorId}::uuid
      AND a.tenant_id = ${tenantId}::uuid AND a.user_id = ${actorId}::uuid
      AND et.deleted_at IS NULL
      AND tp.email_norm = ANY(ARRAY(SELECT lower(email) FROM unnest(${[...emails]}::text[]) AS email))
    GROUP BY lower(tp.email_norm), et.source_account_id, et.source_provider
    ORDER BY lower(tp.email_norm), et.source_account_id
  `.execute(db)
  for (const row of result.rows) {
    const { email_norm: address, ...source } = row
    byAddress.get(address)?.push(source)
  }
  return byAddress
}

async function sources(tenantId: string, actorId: string, email: string): Promise<SourceRow[]> {
  return (await sourcesByAddress(tenantId, actorId, [email])).get(email) ?? []
}

function dto(row: CandidateRow, sourceRows: SourceRow[]) {
  const disposition = legacyDisposition(row)
  return {
    record_kind: 'unmatched_address' as const,
    address_ref: addressRef(row.id),
    address: row.email_norm,
    display_name: row.display_name,
    display_name_from_source: row.display_name,
    matching_suggestions: [] as Array<{ contact_id: string; evidence: unknown[] }>,
    status: disposition === 'created_contact' ? 'linked' : disposition,
    disposition,
    classification: row.classification,
    contact_id: row.contact_id,
    evidence_count: {
      value: sourceRows.reduce((sum, source) => sum + Number(source.thread_count), 0),
      relation: 'exact' as const,
    },
    // The message total belongs here for the same reason the thread total does: the page shows
    // both, and a total added up in the browser is a number nobody can check (C070).
    evidence_messages: {
      value: sourceRows.reduce((sum, source) => sum + Number(source.message_count), 0),
      relation: 'exact' as const,
    },
    version: Number(row.review_version ?? 0),
    source_refs: sourceRows.map((source) => ({
      source_type: 'email_thread',
      account_id: source.source_account_id,
      provider: source.source_provider,
      thread_count: Number(source.thread_count),
      message_count: Number(source.message_count),
      sync_states: source.sync_states,
    })),
    candidate_refs: [row.id],
    source_coverage: {
      state: 'partial' as const,
      accounts: sourceRows.length,
      reason: 'candidate_generation_is_bounded',
    },
    available_actions:
      disposition === 'pending'
        ? ['create', 'link', 'classify', 'ignore']
        : disposition === 'ignored' || disposition === 'classified'
          ? ['reopen']
          : [],
  }
}

export class ContactCandidateService {
  async list(input: {
    tenantId: string
    actorId: string
    status?: string
    page: number
    pageSize: number
    search?: string
  }) {
    const status = input.status === 'all' ? null : (input.status ?? 'pending')
    const search = input.search?.trim() || null
    const newAddress = sql`(c.status <> 'pending' OR NOT ${knownCandidateAddress(input.tenantId, 'c')})`
    const rows = await sql<CandidateRow & { total_count: string }>`
      SELECT c.id, c.email_norm, c.display_name, c.first_name, c.last_name, c.source_json,
        c.status, c.thread_count, r.version AS review_version, r.disposition,
        r.classification, r.contact_id, count(*) OVER()::text AS total_count
      FROM public.contact_email_import_candidate c
      LEFT JOIN public.contact_candidate_review r
        ON r.tenant_id = c.tenant_id AND r.candidate_id = c.id
      WHERE c.tenant_id = ${input.tenantId}::uuid AND c.user_id = ${input.actorId}::uuid
        AND EXISTS (
          SELECT 1 FROM public.thread_participant tp
          JOIN public.email_thread et ON et.id = tp.thread_id
          JOIN public.integration_account a ON a.id = et.source_account_id
          WHERE et.tenant_id = c.tenant_id AND et.user_id = ${input.actorId}::uuid
            AND a.tenant_id = c.tenant_id AND a.user_id = ${input.actorId}::uuid
            AND tp.email_norm = c.email_norm AND et.deleted_at IS NULL
        )
        AND ${newAddress}
        AND (${search}::text IS NULL OR c.email_norm ILIKE '%' || ${search} || '%'
          OR c.display_name ILIKE '%' || ${search} || '%')
        AND (${status}::text IS NULL OR
          CASE WHEN r.disposition = 'created_contact' THEN 'linked'
            WHEN r.disposition IS NOT NULL THEN r.disposition
            WHEN c.status = 'rejected' THEN 'ignored'
            WHEN c.status IN ('accepted', 'merged') THEN 'linked'
            ELSE 'pending' END = ${status})
      ORDER BY c.thread_count DESC, c.email_norm, c.id
      LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}
    `.execute(db)
    const bySource = await sourcesByAddress(
      input.tenantId,
      input.actorId,
      rows.rows.map((row) => row.email_norm)
    )
    const items = rows.rows.map((row) => dto(row, bySource.get(row.email_norm) ?? []))
    const total = rows.rows.length
      ? Number(rows.rows[0]!.total_count)
      : Number(
          (
            await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM public.contact_email_import_candidate c
      LEFT JOIN public.contact_candidate_review r ON r.tenant_id = c.tenant_id AND r.candidate_id = c.id
      WHERE c.tenant_id = ${input.tenantId}::uuid AND c.user_id = ${input.actorId}::uuid
        AND EXISTS (SELECT 1 FROM public.thread_participant tp
          JOIN public.email_thread et ON et.id = tp.thread_id
          JOIN public.integration_account a ON a.id = et.source_account_id
          WHERE et.tenant_id = c.tenant_id AND et.user_id = ${input.actorId}::uuid
            AND a.tenant_id = c.tenant_id AND a.user_id = ${input.actorId}::uuid
            AND tp.email_norm = c.email_norm AND et.deleted_at IS NULL)
        AND ${newAddress}
        AND (${search}::text IS NULL OR c.email_norm ILIKE '%' || ${search} || '%'
          OR c.display_name ILIKE '%' || ${search} || '%')
        AND (${status}::text IS NULL OR
          CASE WHEN r.disposition = 'created_contact' THEN 'linked'
            WHEN r.disposition IS NOT NULL THEN r.disposition
            WHEN c.status = 'rejected' THEN 'ignored'
            WHEN c.status IN ('accepted', 'merged') THEN 'linked'
            ELSE 'pending' END = ${status})
    `.execute(db)
          ).rows[0]?.count ?? 0
        )
    return {
      items,
      total,
      page: input.page,
      page_size: input.pageSize,
      source_coverage: { state: 'partial', reason: 'candidate_generation_is_bounded' },
    }
  }

  async decide(input: {
    tenantId: string
    actorId: string
    addressRef: string
    requestId: string
    expectedVersion: number
    decision: CandidateDecision
    contactId: string | null
    classification?: Classification
    firstName?: string
    lastName?: string
    /** The user confirmed re-creating an address whose contact was purged. */
    recreateDeleted?: boolean
    actorContext?: RequestActorContext
  }) {
    const candidateId = candidateIdFromRef(input.addressRef)
    const requestHash = candidateIntentHash(input)
    return db.transaction().execute(async (trx) => {
      const prior = await sql<{ request_hash: string; result_json: any }>`
        SELECT request_hash, result_json FROM public.contact_candidate_decision
        WHERE tenant_id = ${input.tenantId}::uuid AND actor_id = ${input.actorId}::uuid
          AND request_id = ${input.requestId}
          AND EXISTS (
            SELECT 1 FROM public.contact_email_import_candidate owned
            WHERE owned.tenant_id = contact_candidate_decision.tenant_id
              AND owned.id = contact_candidate_decision.candidate_id
              AND owned.user_id = contact_candidate_decision.actor_id
          )
      `.execute(trx)
      if (prior.rows[0]) {
        if (prior.rows[0].request_hash !== requestHash)
          throw new OperationError('Request ID was used for a different decision', 'CONFLICT', 409)
        return prior.rows[0].result_json
      }
      const candidateResult = await sql<CandidateRow>`
        SELECT c.id, c.email_norm, c.display_name, c.first_name, c.last_name, c.source_json,
          c.status, c.thread_count, r.version AS review_version, r.disposition,
          r.classification, r.contact_id
        FROM public.contact_email_import_candidate c
        LEFT JOIN public.contact_candidate_review r
          ON r.tenant_id = c.tenant_id AND r.candidate_id = c.id
        WHERE c.tenant_id = ${input.tenantId}::uuid AND c.user_id = ${input.actorId}::uuid AND c.id = ${candidateId}::uuid
          AND EXISTS (
            SELECT 1 FROM public.thread_participant tp
            JOIN public.email_thread et ON et.id = tp.thread_id
            JOIN public.integration_account a ON a.id = et.source_account_id
            WHERE et.tenant_id = c.tenant_id AND et.user_id = ${input.actorId}::uuid
              AND a.tenant_id = c.tenant_id AND a.user_id = ${input.actorId}::uuid
              AND tp.email_norm = c.email_norm AND et.deleted_at IS NULL
          ) FOR UPDATE OF c
      `.execute(trx)
      const candidate = candidateResult.rows[0]
      if (!candidate) throw new OperationError('Candidate not found', 'NOT_FOUND', 404)
      // A concurrent retry may have committed while this transaction waited for c.
      const committed = await sql<{ request_hash: string; result_json: any }>`
        SELECT request_hash, result_json FROM public.contact_candidate_decision
        WHERE tenant_id = ${input.tenantId}::uuid AND actor_id = ${input.actorId}::uuid
          AND request_id = ${input.requestId}
          AND EXISTS (
            SELECT 1 FROM public.contact_email_import_candidate owned
            WHERE owned.tenant_id = contact_candidate_decision.tenant_id
              AND owned.id = contact_candidate_decision.candidate_id
              AND owned.user_id = contact_candidate_decision.actor_id
          )
      `.execute(trx)
      if (committed.rows[0]) {
        if (committed.rows[0].request_hash !== requestHash)
          throw new OperationError('Request ID was used for a different decision', 'CONFLICT', 409)
        return committed.rows[0].result_json
      }
      await sql`
        INSERT INTO public.contact_candidate_review (tenant_id, candidate_id, address_ref, disposition)
        VALUES (${input.tenantId}::uuid, ${candidateId}::uuid, ${input.addressRef}, ${legacyDisposition(candidate)})
        ON CONFLICT (tenant_id, candidate_id) DO NOTHING
      `.execute(trx)
      const review = await sql<{
        version: number
        disposition: Disposition
        contact_id: string | null
      }>`
        SELECT version, disposition, contact_id FROM public.contact_candidate_review
        WHERE tenant_id = ${input.tenantId}::uuid AND candidate_id = ${candidateId}::uuid
        FOR UPDATE
      `.execute(trx)
      const state = review.rows[0]!
      if (state.version !== input.expectedVersion)
        throw new OperationError('Candidate version changed', 'CONFLICT', 409)
      if (
        input.decision === 'reopen'
          ? state.disposition !== 'ignored' && state.disposition !== 'classified'
          : state.disposition !== 'pending'
      )
        throw new OperationError('Decision is not available in this state', 'CONFLICT', 409)
      const suppression = await sql<{ active: boolean }>`
        SELECT active FROM public.contact_candidate_suppression
        WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.actorId}::uuid AND email_norm = ${candidate.email_norm}
      `.execute(trx)
      if (suppression.rows[0]?.active && !['reopen', 'ignore'].includes(input.decision))
        throw new OperationError('Address is suppressed; reopen it explicitly', 'CONFLICT', 409)

      let contactId: string | null = null
      let disposition: Disposition
      let classification: Classification | null = null
      if (input.decision === 'create') {
        await lockCandidateAddress(input.tenantId, candidate.email_norm).execute(trx)
        // A deleted contact's address never silently becomes a new person: a trashed contact is
        // restored instead, a purged one only on the user's separate confirmation.
        const deleted = (
          await new ContactLifecycleService(trx).deletedAddresses(
            input.tenantId,
            [candidate.email_norm],
            trx
          )
        ).get(candidate.email_norm)
        if (deleted && !(deleted.state === 'purged' && input.recreateDeleted))
          throw deletedAddressError(deleted)
        const matches = await sql<{ id: string; deleted_at: Date | null }>`
          SELECT p.id, p.deleted_at FROM public.contact p
          WHERE p.tenant_id = ${input.tenantId}::uuid
            AND p.id IN (${candidateContactIds(input.tenantId, candidate.email_norm)})
          ORDER BY (p.deleted_at IS NULL) DESC, p.created_at, p.id
          LIMIT 1 FOR UPDATE OF p
        `.execute(trx)
        if (matches.rows[0]?.deleted_at)
          throw deletedAddressError({
            email: candidate.email_norm,
            contact_id: matches.rows[0].id,
            state: 'trash',
            purge_at: null,
          })
        if (matches.rows[0]) {
          contactId = matches.rows[0].id
          disposition = 'linked'
        } else {
          const firstName = input.firstName?.trim() ?? candidate.first_name?.trim()
          const lastName = input.lastName?.trim() ?? candidate.last_name?.trim()
          const nameParse = candidate.source_json?.name_parse as Record<string, unknown> | undefined
          const explicitName = Boolean(input.firstName?.trim() && input.lastName?.trim())
          if (!firstName || !lastName || (!explicitName && nameParse?.source !== 'manual'))
            throw new OperationError(
              'Confirm a first and last name before creating a person',
              'BAD_REQUEST',
              422
            )
          const created = await trx
            .insertInto('contact')
            .values({
              id: randomUUID(),
              tenant_id: input.tenantId,
              first_name: firstName,
              last_name: lastName,
              formality: 'unknown',
              preferred_language: 'unknown',
              contacts: { email: candidate.email_norm },
              metadata: { source: 'email_contact_import', candidate_id: candidate.id },
              tags: {},
              created_at: new Date(),
              updated_at: new Date(),
            })
            .returningAll()
            .executeTakeFirstOrThrow()
          contactId = created.id
          await auditLogService.logMutation(
            trx as any,
            resolveMutationContext(input.tenantId, input.actorContext),
            {
              action: 'create',
              entityType: 'contact',
              entityId: contactId,
              revisions: [
                {
                  tableName: 'contact',
                  recordPk: contactId,
                  op: 'I',
                  after: created as Record<string, unknown>,
                },
              ],
            }
          )
          disposition = 'created_contact'
        }
        classification = 'person'
      } else if (input.decision === 'link') {
        if (!input.contactId) throw new OperationError('contact_id is required', 'BAD_REQUEST', 400)
        // A merged-away contact links through its redirect; a trashed one takes no new evidence.
        const resolved = await new ContactLifecycleService(trx).resolveContact(
          input.tenantId,
          input.contactId,
          trx
        )
        if (resolved.state === 'trash')
          throw new OperationError(
            'Contact is in the trash; restore it before linking an address',
            'CONTACT_IN_TRASH',
            409
          )
        const target = await sql<{ id: string }>`
          SELECT id FROM public.contact WHERE tenant_id = ${input.tenantId}::uuid
            AND id = ${resolved.id}::uuid AND deleted_at IS NULL FOR UPDATE
        `.execute(trx)
        if (resolved.state === 'missing' || !target.rows[0])
          throw new OperationError('Contact not found', 'NOT_FOUND', 404)
        contactId = target.rows[0].id
        disposition = 'linked'
        classification = 'person'
      } else if (input.decision === 'classify') {
        classification = input.classification ?? 'other_non_person'
        if (classification === 'person')
          throw new OperationError('Use create or link for a person', 'BAD_REQUEST', 400)
        disposition = 'classified'
      } else if (input.decision === 'ignore') {
        disposition = 'ignored'
      } else {
        disposition = 'pending'
      }

      if (contactId)
        await this.linkEvidence(
          trx,
          input.tenantId,
          input.actorId,
          candidate,
          contactId,
          input.requestId
        )
      if (input.decision === 'ignore') {
        await sql`
          INSERT INTO public.contact_candidate_suppression
            (tenant_id, user_id, email_norm, reason, active, created_by)
          VALUES (${input.tenantId}::uuid, ${input.actorId}::uuid, ${candidate.email_norm}, 'ignored', true, ${input.actorId}::uuid)
          ON CONFLICT (tenant_id, user_id, email_norm) DO UPDATE SET active = true,
            reason = 'ignored', updated_at = now()
        `.execute(trx)
      } else if (input.decision === 'reopen') {
        await sql`
          UPDATE public.contact_candidate_suppression SET active = false, updated_at = now()
          WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.actorId}::uuid AND email_norm = ${candidate.email_norm}
            AND reason = 'ignored'
        `.execute(trx)
      }
      await sql`
        UPDATE public.contact_candidate_review SET version = version + 1,
          disposition = ${disposition}, classification = ${classification},
          contact_id = ${contactId}::uuid, decided_by = ${input.actorId}::uuid,
          decided_at = now(), updated_at = now()
        WHERE tenant_id = ${input.tenantId}::uuid AND candidate_id = ${candidateId}::uuid
      `.execute(trx)
      await sql`
        UPDATE public.contact_email_import_candidate SET status =
          ${disposition === 'pending' ? 'pending' : disposition === 'linked' || disposition === 'created_contact' ? 'accepted' : 'rejected'},
          suggested_contact_id = ${contactId}::uuid, updated_at = now()
        WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.actorId}::uuid AND id = ${candidateId}::uuid
      `.execute(trx)
      const result = {
        candidate: dto(
          {
            ...candidate,
            review_version: state.version + 1,
            disposition,
            classification,
            contact_id: contactId,
          },
          await sources(input.tenantId, input.actorId, candidate.email_norm)
        ),
        contact_id: contactId,
      }
      await sql`
        INSERT INTO public.contact_candidate_decision
          (tenant_id, actor_id, request_id, request_hash, candidate_id, expected_version, decision,
           contact_id, classification, result_json)
        VALUES (${input.tenantId}::uuid, ${input.actorId}::uuid, ${input.requestId}, ${requestHash}, ${candidateId}::uuid,
          ${input.expectedVersion}, ${input.decision}, ${contactId}::uuid,
          ${classification}, ${JSON.stringify(result)}::jsonb)
      `.execute(trx)
      return result
    })
  }

  private async linkEvidence(
    trx: Transaction<Database>,
    tenantId: string,
    actorId: string,
    candidate: CandidateRow,
    contactId: string,
    requestId: string
  ) {
    await sql`
      INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
      VALUES (${tenantId}::uuid, 'email', ${candidate.email_norm}, ${candidate.email_norm})
      ON CONFLICT (tenant_id, type, value_norm) DO NOTHING
    `.execute(trx)
    const point = await sql<{ id: string }>`
      SELECT id FROM public.contact_point WHERE tenant_id = ${tenantId}::uuid
        AND type = 'email' AND value_norm = ${candidate.email_norm}
    `.execute(trx)
    const link = await sql<{ id: string }>`
      INSERT INTO public.contact_channel_link
        (tenant_id, person_id, contact_point_id, type, value_raw, ambiguous)
      VALUES (${tenantId}::uuid, ${contactId}::uuid, ${point.rows[0]!.id}::uuid,
        'email', ${candidate.email_norm}, true)
      ON CONFLICT (tenant_id, person_id, contact_point_id) WHERE valid_to IS NULL
        DO UPDATE SET ambiguous = true, updated_at = now()
      RETURNING id
    `.execute(trx)
    await recordChannelObservation(trx, {
      tenantId,
      contactId,
      channelLinkId: link.rows[0]!.id,
      fieldPath: 'contacts.email',
      sourceType: 'manual',
      sourceRef: addressRef(candidate.id),
      sourceVersion: requestId,
      presence: 'value',
      valueRaw: candidate.email_norm,
      valueNorm: candidate.email_norm,
      authority: 'user_confirmed',
      confirmation: 'confirmed',
    })
    await sql`
      UPDATE public.thread_participant tp SET contact_id = ${contactId}::uuid, updated_at = now()
      FROM public.email_thread et
      WHERE tp.thread_id = et.id AND et.tenant_id = ${tenantId}::uuid
        AND tp.email_norm = ${candidate.email_norm} AND tp.contact_id IS NULL
        AND et.deleted_at IS NULL AND et.user_id = ${actorId}::uuid
        AND EXISTS (SELECT 1 FROM public.integration_account a
          WHERE a.id = et.source_account_id AND a.tenant_id = ${tenantId}::uuid
            AND a.user_id = ${actorId}::uuid)
    `.execute(trx)
  }
}

export const contactCandidateService = new ContactCandidateService()
