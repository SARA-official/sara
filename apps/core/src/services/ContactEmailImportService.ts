import {
  readerMailPredicate,
  resolveCommunicationReader,
  type CommunicationReader,
} from '../db/repositories/communicationRead'
import { randomUUID } from 'crypto'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { contactService } from './ContactService'
import { candidateContactIds, knownCandidateAddress, lockCandidateAddress } from './contacts/read/contactAddress'
import { autoContactCreator } from './contacts/auto-create/AutoContactCreator'
import { parseNameFromDisplayOrEmail } from './SentContactIntelligenceService'
import type { NameScope, NameRoleCache } from './contacts/DisplayNameRoleJudgment'
import { ContactLifecycleService, deletedAddressError } from './contacts/lifecycle/service'
import { OperationError } from '../utils/errors'
import type { RequestActorContext } from './logging/types'

type CandidateStatus = 'pending' | 'accepted' | 'rejected' | 'merged'

type CandidateSourceRow = {
  email_norm: string
  display_name: string | null
  domain: string | null
  thread_count: number | string | null
  message_count: number | string | null
  inbound_count: number | string | null
  outbound_count: number | string | null
  risk_count: number | string | null
  last_subject: string | null
  last_snippet: string | null
  last_email_message_id: string | null
  name_email_message_id: string | null
  last_seen_at: Date | null
}

type NameParse = {
  titleBefore: string | null
  firstName: string | null
  lastName: string | null
  titleAfter: string | null
  confidence: number
  requiresReview: boolean
  source: 'display_name' | 'email_localpart' | 'manual' | 'unknown'
  reasons?: string[]
}

type CandidateListInput = {
  tenantId: string
  userId: string
  page: number
  pageSize: number
  status?: CandidateStatus
  search?: string
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const next = value.trim()
  return next.length > 0 ? next : null
}

function normalizeEmail(value: unknown): string | null {
  const text = normalizeText(value)
  if (!text) return null
  return text.toLowerCase()
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function toNumber(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function titleCaseToken(value: string): string {
  const cleaned = value.trim()
  if (!cleaned) return cleaned
  return cleaned
    .split(/([\s-]+)/)
    .map((part) => {
      if (/^[\s-]+$/.test(part)) return part
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    })
    .join('')
}

function sanitizeNameText(value: string | null): string | null {
  if (!value) return null
  const next = value
    .replace(/<[^>]+>/g, ' ')
    .replace(/^["']|["']$/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!next || next.includes('@')) return null
  return next
}

async function parseNameFromCandidate(input: {
  scope: NameScope
  cache?: NameRoleCache
  displayName?: string | null
  email: string
  firstName?: string | null
  lastName?: string | null
  titleBefore?: string | null
  titleAfter?: string | null
}): Promise<NameParse> {
  const explicitFirst = normalizeText(input.firstName)
  const explicitLast = normalizeText(input.lastName)
  if (explicitFirst || explicitLast) {
    return {
      titleBefore: normalizeText(input.titleBefore),
      firstName: explicitFirst,
      lastName: explicitLast,
      titleAfter: normalizeText(input.titleAfter),
      confidence: explicitFirst && explicitLast ? 0.95 : 0.55,
      requiresReview: !(explicitFirst && explicitLast),
      source: 'manual',
    }
  }

  const display = sanitizeNameText(input.displayName || null)
  if (display) {
    const parsed = await parseNameFromDisplayOrEmail({ scope: input.scope, cache: input.cache, displayName: display, email: input.email })
    if (parsed.source === 'display_name') {
      return { titleBefore: parsed.titleBefore, firstName: parsed.firstName,
        lastName: parsed.lastName, titleAfter: parsed.titleAfter,
        confidence: parsed.confidence, requiresReview: parsed.requiresReview, source: 'display_name', reasons: parsed.reasons }
    }
    return { titleBefore: null, firstName: null, lastName: null, titleAfter: null, confidence: parsed.confidence, requiresReview: true, source: 'unknown', reasons: parsed.reasons }
  }

  const localPart = input.email.split('@')[0] || ''
  const tokens = localPart
    .split(/[._+\-\s]+/)
    .map((token) => token.replace(/\d+/g, '').trim())
    .filter((token) => token.length > 1)
    .filter((token) => !['info', 'office', 'kontakt', 'contact', 'mail', 'hello'].includes(token))

  if (tokens.length >= 2) {
    return {
      titleBefore: null,
      firstName: titleCaseToken(tokens[0]),
      lastName: tokens.slice(1).map(titleCaseToken).join(' '),
      titleAfter: null,
      confidence: 0.72,
      requiresReview: false,
      source: 'email_localpart',
    }
  }

  if (tokens.length === 1) {
    return {
      titleBefore: null,
      firstName: titleCaseToken(tokens[0]),
      lastName: null,
      titleAfter: null,
      confidence: 0.35,
      requiresReview: true,
      source: 'email_localpart',
    }
  }

  return {
    titleBefore: null,
    firstName: null,
    lastName: null,
    titleAfter: null,
    confidence: 0,
    requiresReview: true,
    source: 'unknown',
  }
}

function nameParseJson(parse: NameParse): Record<string, unknown> {
  return {
    title_before: parse.titleBefore,
    first_name: parse.firstName,
    last_name: parse.lastName,
    title_after: parse.titleAfter,
    confidence: parse.confidence,
    requires_review: parse.requiresReview,
    reasons: parse.reasons,
    source: parse.source,
  }
}

function fallbackNameFromEmail(email: string): string {
  const localPart = email.split('@')[0] || ''
  const tokens = localPart
    .split(/[._+\-\s]+/)
    .map((token) => token.replace(/\d+/g, '').trim())
    .filter((token) => token.length > 1)

  if (tokens.length > 0) {
    return tokens.map(titleCaseToken).join(' ')
  }

  const domain = email.split('@')[1] || ''
  const domainLabel = domain.split('.')[0] || ''
  return domainLabel ? titleCaseToken(domainLabel) : 'Imported Contact'
}

function deriveAcceptedContactName(candidate: {
  email_norm: string
  display_name: string | null
  first_name: string | null
  last_name: string | null
}): { firstName: string; lastName: string } {
  const firstName =
    normalizeText(candidate.first_name) ||
    sanitizeNameText(candidate.display_name) ||
    fallbackNameFromEmail(candidate.email_norm)
  const lastName = normalizeText(candidate.last_name) || ''

  return {
    firstName,
    lastName,
  }
}

function extractAddress(value: unknown): { name: string | null; email: string | null } {
  if (!value) return { name: null, email: null }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = trimmed.match(/^(.*)<([^>]+)>$/)
    if (match) {
      return {
        name: normalizeText(match[1].replace(/^"|"$/g, '')),
        email: normalizeEmail(match[2]),
      }
    }
    return { name: null, email: normalizeEmail(trimmed.replace(/^"|"$/g, '')) }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = extractAddress(item)
      if (parsed.email) return parsed
    }
    return { name: null, email: null }
  }
  const row = asRecord(value)
  return {
    name: normalizeText(row.name),
    email:
      normalizeEmail(row.email) ||
      normalizeEmail(row.address) ||
      normalizeEmail(row.value) ||
      normalizeEmail(row.raw),
  }
}

function extractAddressList(value: unknown): Array<{ name: string | null; email: string }> {
  if (!value) return []
  if (Array.isArray(value)) {
    const seen = new Set<string>()
    const out: Array<{ name: string | null; email: string }> = []
    for (const item of value) {
      const parsed = extractAddress(item)
      if (!parsed.email || seen.has(parsed.email)) continue
      seen.add(parsed.email)
      out.push({ name: parsed.name, email: parsed.email })
    }
    return out
  }
  const parsed = extractAddress(value)
  return parsed.email ? [{ name: parsed.name, email: parsed.email }] : []
}

function isSystemSender(email: string): boolean {
  const local = email.split('@')[0] || ''
  return /^(no-?reply|donotreply|mailer-daemon|postmaster|bounce|notifications?)$/i.test(local)
}

function decorateCandidate(row: any) {
  const sourceJson = asRecord(row.source_json)
  const parse = asRecord(sourceJson.name_parse)
  const requiresReview =
    parse.requires_review === true ||
    !normalizeText(row.first_name) ||
    !normalizeText(row.last_name)
  return {
    ...row,
    thread_count: toNumber(row.thread_count),
    message_count: toNumber(row.message_count),
    inbound_count: toNumber(row.inbound_count),
    outbound_count: toNumber(row.outbound_count),
    risk_count: toNumber(row.risk_count),
    name_quality: {
      confidence: toNumber(parse.confidence),
      requires_review: requiresReview,
      source: typeof parse.source === 'string' ? parse.source : null,
    },
  }
}

/** Only the member’s own candidates are selected. Unaccepted ones still require readable mail. */
function visibleCandidate(reader: CommunicationReader) {
  return sql<boolean>`(status = 'accepted' OR EXISTS (
    SELECT 1 FROM public.thread_participant tp JOIN public.email_thread et ON et.id = tp.thread_id
    WHERE tp.email_norm = contact_email_import_candidate.email_norm
      AND et.tenant_id = ${reader.tenantId}::uuid AND et.deleted_at IS NULL
      AND ${readerMailPredicate(reader, 'et')}
  ))`
}

function unlinkedCandidate(tenantId: string) {
  return sql<boolean>`(status <> 'pending' OR NOT ${knownCandidateAddress(tenantId, 'contact_email_import_candidate')})`
}

export class ContactEmailImportService {
  private readonly db = getDatabase()

  async getSummary(tenantId: string, userId: string) {
    const reader = await resolveCommunicationReader(this.db, { tenantId, userId })
    const { countContactImportEmails, countContactImportThreatSignals } = await import('../db/repositories/emailMessage')
    const [contacts, emails, threads, participants, candidates, rspamd, ownMailboxes] =
      await Promise.all([
        this.db
          .selectFrom('contact')
          .select(({ fn }) => fn.count<string>('id').as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst(),
        countContactImportEmails({ tenantId, trx: this.db }),
        this.db
          .selectFrom('email_thread')
          .select(({ fn }) => fn.count<string>('id').as('count'))
          .where('tenant_id', '=', tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst(),
        sql<{ count: string }>`
          select count(distinct lower(tp.email_norm))::text as count
          from thread_participant tp
          join email_thread et on et.id = tp.thread_id
          where et.tenant_id = ${tenantId}
            and et.deleted_at is null
            and tp.contact_id is null
            and tp.email_norm is not null
        `.execute(this.db),
        this.db
          .selectFrom('contact_email_import_candidate')
          .select([
            sql<string>`count(*) filter (where status = 'pending')`.as('pending'),
            sql<string>`count(*) filter (where status = 'accepted')`.as('accepted'),
            sql<string>`count(*) filter (where status = 'rejected')`.as('rejected'),
            sql<string>`count(*) filter (where status = 'merged')`.as('merged'),
          ])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where(visibleCandidate(reader))
          .where(unlinkedCandidate(tenantId))
          .executeTakeFirst(),
        countContactImportThreatSignals({ tenantId, trx: this.db }),
        this.getMailboxEmails(tenantId, { userId }),
      ])

    return {
      contacts: toNumber(contacts?.count),
      emails: toNumber(emails?.count),
      threads: toNumber(threads?.count),
      unlinked_participant_emails: toNumber(participants.rows?.[0]?.count),
      candidates: {
        pending: toNumber(candidates?.pending),
        accepted: toNumber(candidates?.accepted),
        rejected: toNumber(candidates?.rejected),
        merged: toNumber(candidates?.merged),
      },
      threat_signals: {
        scanned_messages: toNumber(rspamd?.scanned),
        risky_messages: toNumber(rspamd?.risky),
      },
      own_mailboxes: ownMailboxes,
    }
  }

  async generateCandidates(input: { tenantId: string; userId: string; limit: number }) {
    const limit = Math.max(25, Math.min(1000, Math.floor(input.limit || 250)))
    const reader = await resolveCommunicationReader(this.db, input)
    const [ownEmails, sourceRows] = await Promise.all([
      this.getMailboxEmails(input.tenantId, 'tenant'),
      this.getCandidateSourceRows(reader, limit * 4),
    ])
    const addresses = sourceRows.map((row) => row.email_norm)
    const [existingEmails, existingCandidates, deleted] = await Promise.all([
      this.getExistingContactEmails(input.tenantId, addresses),
      this.db
        .selectFrom('contact_email_import_candidate')
        .select(['email_norm', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId)
        .where(sql<boolean>`email_norm = ANY(${addresses}::text[])`)
        .execute(),
      new ContactLifecycleService(this.db).deletedAddresses(input.tenantId, addresses),
    ])
    const excluded = new Set([...ownEmails, ...existingEmails])
    const existingByEmail = new Map(existingCandidates.map((row) => [row.email_norm, row]))
    let created = 0
    let updated = 0
    let skippedExisting = 0
    let skippedOwnMailbox = 0
    let skippedRejected = 0
    let skippedSystem = 0
    let skippedDeleted = 0
    let automaticCreated = 0
    let automaticMatched = 0

    const upserted: any[] = []
    const now = new Date()

    const nameRoleCache: NameRoleCache = new Map()
    for (const source of sourceRows) {
      if (upserted.length >= limit) break
      const email = normalizeEmail(source.email_norm)
      if (!email) continue
      if (ownEmails.includes(email)) {
        skippedOwnMailbox += 1
        continue
      }
      if (deleted.has(email)) {
        skippedDeleted += 1
        continue
      }
      if (isSystemSender(email)) {
        skippedSystem += 1
        continue
      }

      const existing = existingByEmail.get(email)
      if (existing?.status === 'rejected') {
        skippedRejected += 1
        continue
      }
      if (excluded.has(email)) {
        const parsed = await parseNameFromCandidate({ scope: { tenantId: input.tenantId, userId: input.userId }, cache: nameRoleCache, displayName: source.display_name, email })
        if (parsed.source === 'display_name' && !parsed.requiresReview && parsed.firstName && parsed.lastName && source.name_email_message_id) {
          const result = await autoContactCreator.create({ tenantId: input.tenantId, userId: input.userId,
            agentId: null, source: { kind: 'mail_candidate', id: source.name_email_message_id, emailMessageId: source.name_email_message_id },
            firstName: parsed.firstName, lastName: parsed.lastName,
            titleBefore: parsed.titleBefore, titleAfter: parsed.titleAfter, email })
          if (result.status === 'created') automaticCreated += 1
          if (result.status === 'matched') automaticMatched += 1
        }
        skippedExisting += 1
        continue
      }
      if (existing?.status === 'accepted' || existing?.status === 'merged') {
        skippedExisting += 1
        continue
      }

      const displayName = normalizeText(source.display_name)
      const parse = await parseNameFromCandidate({ scope: { tenantId: input.tenantId, userId: input.userId }, cache: nameRoleCache, displayName, email })
      const values = {
        display_name: displayName,
        title_before: parse.titleBefore,
        first_name: parse.firstName,
        last_name: parse.lastName,
        title_after: parse.titleAfter,
        company_name: source.domain,
        domain: source.domain,
        thread_count: toNumber(source.thread_count),
        message_count: toNumber(source.message_count),
        inbound_count: toNumber(source.inbound_count),
        outbound_count: toNumber(source.outbound_count),
        risk_count: toNumber(source.risk_count),
        last_subject: normalizeText(source.last_subject),
        last_snippet: normalizeText(source.last_snippet),
        last_email_message_id: normalizeText(source.last_email_message_id),
        last_seen_at: source.last_seen_at,
        source_json: {
          name_parse: nameParseJson(parse),
          generated_from: 'email_thread_intelligence',
          email_message_id: source.name_email_message_id,
        } as any,
        updated_at: now,
      }

      let row
      if (existing) {
        row = await this.db
          .updateTable('contact_email_import_candidate')
          .set(values)
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('email_norm', '=', email)
          .returningAll()
          .executeTakeFirstOrThrow()
        updated += 1
      } else {
        row = await this.db
          .insertInto('contact_email_import_candidate')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            user_id: input.userId,
            email_norm: email,
            status: 'pending',
            suggested_contact_id: null,
            created_at: now,
            ...values,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        created += 1
      }
      if (parse.source === 'display_name' && !parse.requiresReview && parse.firstName && parse.lastName && source.name_email_message_id) {
        const result = await autoContactCreator.create({
          tenantId: input.tenantId, userId: input.userId, agentId: null,
          source: { kind: 'mail_candidate', id: row.id, emailMessageId: source.name_email_message_id },
          firstName: parse.firstName, lastName: parse.lastName,
          titleBefore: parse.titleBefore, titleAfter: parse.titleAfter, email,
        })
        if (result.contactId) {
          row = await this.db.updateTable('contact_email_import_candidate')
            .set({ status: 'accepted', suggested_contact_id: result.contactId,
              source_json: { ...values.source_json, automatic_contact_id: result.contactId,
                email_message_id: source.name_email_message_id } as any, updated_at: now })
            .where('tenant_id', '=', input.tenantId)
            .where('user_id', '=', input.userId).where('id', '=', row.id)
            .returningAll().executeTakeFirstOrThrow()
          if (result.status === 'created') automaticCreated += 1
          if (result.status === 'matched') automaticMatched += 1
        }
      }
      upserted.push(decorateCandidate(row))
    }

    return {
      requested_limit: limit,
      scanned_source_candidates: sourceRows.length,
      automatic_contacts_created: automaticCreated,
      automatic_contacts_matched: automaticMatched,
      created,
      updated,
      skipped_existing: skippedExisting,
      skipped_own_mailbox: skippedOwnMailbox,
      skipped_rejected: skippedRejected,
      skipped_system: skippedSystem,
      skipped_deleted: skippedDeleted,
      items: upserted,
    }
  }

  async listCandidates(input: CandidateListInput) {
    const reader = await resolveCommunicationReader(this.db, input)
    let query = this.db
      .selectFrom('contact_email_import_candidate')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where(visibleCandidate(reader))
      .where(unlinkedCandidate(input.tenantId))
    let countQuery = this.db
      .selectFrom('contact_email_import_candidate')
      .select(({ fn }) => fn.count<string>('id').as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where(visibleCandidate(reader))
      .where(unlinkedCandidate(input.tenantId))

    if (input.status) {
      query = query.where('status', '=', input.status)
      countQuery = countQuery.where('status', '=', input.status)
    }
    if (input.search) {
      const pattern = `%${input.search.trim()}%`
      query = query.where((eb) =>
        eb.or([
          eb('email_norm', 'ilike', pattern),
          eb('display_name', 'ilike', pattern),
          eb('first_name', 'ilike', pattern),
          eb('last_name', 'ilike', pattern),
          eb('domain', 'ilike', pattern),
        ])
      )
      countQuery = countQuery.where((eb) =>
        eb.or([
          eb('email_norm', 'ilike', pattern),
          eb('display_name', 'ilike', pattern),
          eb('first_name', 'ilike', pattern),
          eb('last_name', 'ilike', pattern),
          eb('domain', 'ilike', pattern),
        ])
      )
    }

    const offset = Math.max(0, (input.page - 1) * input.pageSize)
    const [rows, total] = await Promise.all([
      query
        .orderBy('thread_count', 'desc')
        .orderBy(sql`coalesce(inbound_count, 0) + coalesce(outbound_count, 0)`, 'desc')
        .orderBy('last_seen_at', 'desc')
        .limit(input.pageSize)
        .offset(offset)
        .execute(),
      countQuery.executeTakeFirst(),
    ])

    return {
      items: (await this.withReadableTexts(reader, rows)).map(decorateCandidate),
      total: toNumber(total?.count),
      page: input.page,
      page_size: input.pageSize,
    }
  }

  async updateCandidate(input: {
    tenantId: string
    userId: string
    candidateId: string
    displayName?: string | null
    titleBefore?: string | null
    firstName?: string | null
    lastName?: string | null
    titleAfter?: string | null
  }) {
    const { candidate, reader } = await this.getCandidate(input, input.candidateId)
    const displayName =
      input.displayName === undefined ? candidate.display_name : normalizeText(input.displayName)
    const parse = await parseNameFromCandidate({
      scope: { tenantId: input.tenantId, userId: candidate.user_id },
      displayName,
      email: candidate.email_norm,
      titleBefore: input.titleBefore,
      firstName: input.firstName,
      lastName: input.lastName,
      titleAfter: input.titleAfter,
    })
    const sourceJson = {
      ...asRecord(candidate.source_json),
      name_parse: nameParseJson(parse),
    }
    const updated = await this.db
      .updateTable('contact_email_import_candidate')
      .set({
        display_name: displayName,
        title_before: parse.titleBefore,
        first_name: parse.firstName,
        last_name: parse.lastName,
        title_after: parse.titleAfter,
        source_json: sourceJson as any,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.candidateId)
      .returningAll()
      .executeTakeFirstOrThrow()

    return decorateCandidate((await this.withReadableTexts(reader, [updated]))[0])
  }

  async acceptCandidates(input: {
    tenantId: string
    userId: string
    candidateIds: string[]
    actorContext?: RequestActorContext
  }) {
    const accepted = []
    const blocked: Array<Record<string, unknown>> = []
    const errors = []
    for (const candidateId of input.candidateIds) {
      try {
        const result = await this.acceptCandidate({
          tenantId: input.tenantId,
          userId: input.userId,
          candidateId,
          actorContext: input.actorContext,
        })
        accepted.push(result)
      } catch (error) {
        if (
          error instanceof OperationError &&
          (error.code === 'CONTACT_IN_TRASH' || error.code === 'ADDRESS_SUPPRESSED')
        ) {
          blocked.push({
            candidate_id: candidateId,
            reason: error.code === 'CONTACT_IN_TRASH' ? 'contact_in_trash' : 'address_suppressed',
            message: error.message,
          })
          continue
        }
        errors.push({
          candidate_id: candidateId,
          message: error instanceof Error ? error.message : 'Failed to accept candidate',
        })
      }
    }
    return {
      success: blocked.length === 0 && errors.length === 0,
      requested_count: input.candidateIds.length,
      accepted_count: accepted.length,
      blocked_count: blocked.length,
      error_count: errors.length,
      accepted,
      blocked,
      errors,
    }
  }

  async rejectCandidates(input: { tenantId: string; userId: string; candidateIds: string[] }) {
    const reader = await resolveCommunicationReader(this.db, input)
    const rows = await this.db
      .updateTable('contact_email_import_candidate')
      .set({
        status: 'rejected',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', 'in', input.candidateIds)
      .where(visibleCandidate(reader))
      .returning(['id'])
      .execute()
    return { success: true, rejected_count: rows.length, candidate_ids: rows.map((row) => row.id) }
  }

  private async acceptCandidate(input: {
    tenantId: string
    userId: string
    candidateId: string
    actorContext?: RequestActorContext
  }) {
    const { candidate, reader } = await this.getCandidate(input, input.candidateId)
    if (candidate.status === 'accepted' || candidate.status === 'merged') {
      return {
        status: candidate.status,
        candidate_id: candidate.id,
        contact_id: candidate.suggested_contact_id,
        already_done: true,
      }
    }

    const { contactId, created } = await this.db.transaction().execute(async (trx) => {
      await lockCandidateAddress(input.tenantId, candidate.email_norm).execute(trx)
      const lifecycle = new ContactLifecycleService(trx)
      // Mail evidence goes to an active contact (a merged-away one resolves to the surviving
      // contact), never into the trash.
      let contactId: string | null = null
      let trashedId: string | null = null
      const matches = await trx.selectFrom('contact')
        .select(['id', 'contacts'])
        .where('tenant_id', '=', input.tenantId)
        .where(sql<boolean>`id IN (${candidateContactIds(input.tenantId, candidate.email_norm)})`)
        .orderBy('created_at').orderBy('id').forUpdate().execute()
      for (const { id } of matches) {
        const resolved = await lifecycle.resolveContact(input.tenantId, id)
        if (resolved.state === 'active') {
          contactId = resolved.id
          break
        }
        if (resolved.state === 'trash') trashedId ??= resolved.id
      }
      if (!contactId && trashedId)
        throw deletedAddressError({
          email: candidate.email_norm,
          contact_id: trashedId,
          state: 'trash',
          purge_at: null,
        })
      if (!contactId) {
        const deleted = (
          await lifecycle.deletedAddresses(input.tenantId, [candidate.email_norm])
        ).get(candidate.email_norm)
        if (deleted) throw deletedAddressError(deleted)
        const nameParse = asRecord(asRecord(candidate.source_json).name_parse)
        const firstName = normalizeText(candidate.first_name)
        const lastName = normalizeText(candidate.last_name)
        if (nameParse.source !== 'manual' || !firstName || !lastName) {
          throw new Error('Confirm a first and last name before creating a person')
        }
        const created = await contactService.create(
          {
            tenant_id: input.tenantId,
            title_before: normalizeText(candidate.title_before),
            first_name: firstName,
            last_name: lastName,
            title_after: normalizeText(candidate.title_after),
            formality: 'unknown',
            preferred_language: 'unknown',
            contacts: { email: candidate.email_norm },
            notes: null,
            metadata: {
              source: 'email_contact_import',
              candidate_id: candidate.id,
              domain: candidate.domain,
              thread_count: candidate.thread_count,
              inbound_count: candidate.inbound_count,
              outbound_count: candidate.outbound_count,
            },
            tags: {},
          },
          input.actorContext,
          { internalTransaction: trx }
        )
        return { contactId: created.id, created }
      }
      return { contactId, created: null }
    })
    if (created) contactService.notifyCreated(created)
    const status: CandidateStatus = created ? 'accepted' : 'merged'

    const linkResult = await this.ensureCandidateMessageLinks({
      tenantId: input.tenantId,
      reader,
      email: candidate.email_norm,
      contactId,
    })
    await this.updateThreadParticipants({
      tenantId: input.tenantId,
      reader,
      email: candidate.email_norm,
      contactId,
    })

    await this.db
      .updateTable('contact_email_import_candidate')
      .set({
        status,
        suggested_contact_id: contactId,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', candidate.id)
      .execute()

    return {
      status,
      candidate_id: candidate.id,
      contact_id: contactId,
      ...linkResult,
    }
  }

  /** Subject and snippet stay only where the mail they come from is in a mailbox the reader may read. */
  private async withReadableTexts<
    Row extends { last_email_message_id: string | null; last_subject: string | null; last_snippet: string | null },
  >(reader: CommunicationReader, rows: Row[]): Promise<Row[]> {
    const ids = rows.flatMap((row) => (row.last_email_message_id ? [row.last_email_message_id] : []))
    const readable = ids.length
      ? await sql<{ id: string }>`SELECT em.id FROM public.email_message em
          WHERE em.id = ANY(${ids}::uuid[]) AND ${readerMailPredicate(reader, 'em')}`.execute(this.db)
      : { rows: [] }
    const own = new Set(readable.rows.map((row) => row.id))
    return rows.map((row) =>
      row.last_email_message_id && own.has(row.last_email_message_id)
        ? row
        : { ...row, last_subject: null, last_snippet: null }
    )
  }

  private async getCandidate(input: { tenantId: string; userId: string }, candidateId: string) {
    const { tenantId } = input
    const reader = await resolveCommunicationReader(this.db, input)
    const candidate = await this.db
      .selectFrom('contact_email_import_candidate')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', candidateId)
      .where(visibleCandidate(reader))
      .executeTakeFirst()
    if (!candidate) {
      throw new Error('Contact import candidate not found')
    }
    return { candidate, reader }
  }

  private async getMailboxEmails(
    tenantId: string,
    scope: { userId: string } | 'tenant'
  ): Promise<string[]> {
    let query = this.db
      .selectFrom('integration_account')
      .select(['account_email'])
      .where('tenant_id', '=', tenantId)
    if (scope !== 'tenant') {
      query = query.where('user_id', '=', scope.userId)
    }
    const rows = await query.execute()
    return Array.from(
      new Set(rows.map((row) => normalizeEmail(row.account_email)).filter(Boolean) as string[])
    )
  }

  private async getExistingContactEmails(tenantId: string, addresses: string[]): Promise<string[]> {
    if (!addresses.length) return []
    const result = await sql<{ email: string }>`
      SELECT address.email FROM unnest(${addresses}::text[]) address(email)
      WHERE EXISTS (${candidateContactIds(tenantId, sql.ref('address.email'))})
    `.execute(this.db)
    return result.rows.map((row) => row.email)
  }

  /** The addresses in the mailboxes this member may read, never in anybody else's. */
  private async getCandidateSourceRows(
    reader: CommunicationReader,
    limit: number
  ): Promise<CandidateSourceRow[]> {
    if (!reader.mailbox.readable) return []
    const { tenantId } = reader
    const result = await sql<CandidateSourceRow>`
      with participant_metrics as (
        select
          lower(tp.email_norm) as email_norm,
          count(distinct tp.thread_id)::int as thread_count,
          coalesce(sum(tp.message_count), 0)::int as message_count,
          max(et.last_message_at) as last_seen_at
        from thread_participant tp
        join email_thread et on et.id = tp.thread_id
        where et.tenant_id = ${tenantId}
          and ${readerMailPredicate(reader, 'et')}
          and et.deleted_at is null
          and tp.contact_id is null
          and tp.email_norm is not null
          and btrim(tp.email_norm) <> ''
        group by lower(tp.email_norm)
      ),
      from_rows as (
        select
          em.id,
          lower(coalesce(em.from_email_norm, em.from_addr->>'email', em.from_addr->>'address')) as email_norm,
          nullif(coalesce(em.from_name, em.from_addr->>'name'), '') as display_name,
          coalesce(nullif(em.subject, ''), nullif(em.subject_raw, ''), nullif(em.subject_normalized, '')) as subject,
          nullif(coalesce(em.snippet, em.body_clean_text, em.body_text), '') as snippet,
          em.direction,
          coalesce(em.received_at, em.sent_at, em.ingested_at, em.updated_at) as occurred_at,
          (
            em.rspamd_action in ('reject', 'add header')
            or (
              em.rspamd_score is not null
              and em.rspamd_required_score is not null
              and em.rspamd_score >= em.rspamd_required_score
            )
          ) as risky
        from email_message em
        where em.tenant_id = ${tenantId}
          and ${readerMailPredicate(reader, 'em')}
          and em.deleted_at is null
          and coalesce(em.from_email_norm, em.from_addr->>'email', em.from_addr->>'address') is not null
      ),
      recipient_rows as (
        select
          em.id,
          lower(coalesce(addr.item->>'email', addr.item->>'address', addr.item->>'value')) as email_norm,
          nullif(addr.item->>'name', '') as display_name,
          coalesce(nullif(em.subject, ''), nullif(em.subject_raw, ''), nullif(em.subject_normalized, '')) as subject,
          nullif(coalesce(em.snippet, em.body_clean_text, em.body_text), '') as snippet,
          em.direction,
          coalesce(em.received_at, em.sent_at, em.ingested_at, em.updated_at) as occurred_at,
          (
            em.rspamd_action in ('reject', 'add header')
            or (
              em.rspamd_score is not null
              and em.rspamd_required_score is not null
              and em.rspamd_score >= em.rspamd_required_score
            )
          ) as risky
        from email_message em
        cross join lateral (
          select value as item
          from jsonb_array_elements(case when jsonb_typeof(coalesce(em.to_addrs, '[]'::jsonb)) = 'array' then coalesce(em.to_addrs, '[]'::jsonb) else '[]'::jsonb end)
          union all
          select value as item
          from jsonb_array_elements(case when jsonb_typeof(coalesce(em.cc_addrs, '[]'::jsonb)) = 'array' then coalesce(em.cc_addrs, '[]'::jsonb) else '[]'::jsonb end)
          union all
          select value as item
          from jsonb_array_elements(case when jsonb_typeof(coalesce(em.bcc_addrs, '[]'::jsonb)) = 'array' then coalesce(em.bcc_addrs, '[]'::jsonb) else '[]'::jsonb end)
        ) addr
        where em.tenant_id = ${tenantId}
          and ${readerMailPredicate(reader, 'em')}
          and em.deleted_at is null
          and coalesce(addr.item->>'email', addr.item->>'address', addr.item->>'value') is not null
      ),
      from_metrics as (
        select
          email_norm,
          count(*) filter (where direction = 'inbound')::int as inbound_count,
          count(*) filter (where risky)::int as risk_count,
          max(occurred_at) as last_seen_at,
          (array_agg(id order by occurred_at desc))[1] as last_email_message_id,
          (array_remove(array_agg(display_name order by occurred_at desc), null))[1] as display_name,
          (array_agg(id order by occurred_at desc) filter (where display_name is not null))[1] as name_email_message_id,
          (array_remove(array_agg(subject order by occurred_at desc), null))[1] as last_subject,
          (array_remove(array_agg(snippet order by occurred_at desc), null))[1] as last_snippet
        from from_rows
        where email_norm is not null
        group by email_norm
      ),
      recipient_metrics as (
        select
          email_norm,
          count(*) filter (where direction = 'outbound')::int as outbound_count,
          count(*) filter (where risky)::int as risk_count,
          max(occurred_at) as last_seen_at,
          (array_agg(id order by occurred_at desc))[1] as last_email_message_id,
          (array_remove(array_agg(display_name order by occurred_at desc), null))[1] as display_name,
          (array_agg(id order by occurred_at desc) filter (where display_name is not null))[1] as name_email_message_id,
          (array_remove(array_agg(subject order by occurred_at desc), null))[1] as last_subject,
          (array_remove(array_agg(snippet order by occurred_at desc), null))[1] as last_snippet
        from recipient_rows
        where email_norm is not null
        group by email_norm
      )
      select
        p.email_norm,
        coalesce(fm.display_name, rm.display_name) as display_name,
        case when fm.display_name is not null then fm.name_email_message_id
          else rm.name_email_message_id end as name_email_message_id,
        split_part(p.email_norm, '@', 2) as domain,
        p.thread_count,
        p.message_count,
        coalesce(fm.inbound_count, 0)::int as inbound_count,
        coalesce(rm.outbound_count, 0)::int as outbound_count,
        (coalesce(fm.risk_count, 0) + coalesce(rm.risk_count, 0))::int as risk_count,
        coalesce(fm.last_subject, rm.last_subject) as last_subject,
        coalesce(fm.last_snippet, rm.last_snippet) as last_snippet,
        coalesce(fm.last_email_message_id, rm.last_email_message_id) as last_email_message_id,
        greatest(
          coalesce(fm.last_seen_at, 'epoch'::timestamptz),
          coalesce(rm.last_seen_at, 'epoch'::timestamptz),
          coalesce(p.last_seen_at, 'epoch'::timestamptz)
        ) as last_seen_at
      from participant_metrics p
      left join from_metrics fm on fm.email_norm = p.email_norm
      left join recipient_metrics rm on rm.email_norm = p.email_norm
      where p.email_norm ~* '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'
      order by
        p.thread_count desc,
        (coalesce(fm.inbound_count, 0) + coalesce(rm.outbound_count, 0)) desc,
        greatest(
          coalesce(fm.last_seen_at, 'epoch'::timestamptz),
          coalesce(rm.last_seen_at, 'epoch'::timestamptz),
          coalesce(p.last_seen_at, 'epoch'::timestamptz)
        ) desc
      limit ${Math.max(100, Math.min(4000, limit))}
    `.execute(this.db)

    return result.rows
  }

  private async ensureCandidateMessageLinks(input: {
    reader: CommunicationReader
    tenantId: string
    email: string
    contactId: string
  }) {
    const rows = await this.db
      .selectFrom('email_message')
      .select(['id', 'from_addr', 'to_addrs', 'cc_addrs', 'bcc_addrs'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.reader.userId)
      .where(readerMailPredicate(input.reader, 'email_message'))
      .where('deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          sql<boolean>`lower(coalesce(email_message.from_email_norm, email_message.from_addr->>'email', email_message.from_addr->>'address', '')) = ${input.email}`,
          sql<boolean>`cast(coalesce(email_message.to_addrs, '[]'::jsonb) as text) ilike ${`%${input.email}%`}`,
          sql<boolean>`cast(coalesce(email_message.cc_addrs, '[]'::jsonb) as text) ilike ${`%${input.email}%`}`,
          sql<boolean>`cast(coalesce(email_message.bcc_addrs, '[]'::jsonb) as text) ilike ${`%${input.email}%`}`,
        ])
      )
      .limit(10000)
      .execute()

    const now = new Date()
    let emailLinksUpserted = 0
    for (const row of rows) {
      const roles = new Set<'from' | 'to' | 'cc' | 'bcc'>()
      const from = extractAddress(row.from_addr)
      if (from.email === input.email) roles.add('from')
      if (extractAddressList(row.to_addrs).some((item) => item.email === input.email))
        roles.add('to')
      if (extractAddressList(row.cc_addrs).some((item) => item.email === input.email))
        roles.add('cc')
      if (extractAddressList(row.bcc_addrs).some((item) => item.email === input.email))
        roles.add('bcc')
      for (const role of roles) {
        await this.db
          .insertInto('email_contact_link')
          .values({
            tenant_id: input.tenantId,
            email_message_id: row.id,
            contact_id: input.contactId,
            link_role: role,
            link_source: 'email_contact_import',
            confidence: 0.98,
            created_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'email_message_id', 'contact_id', 'link_role']).doUpdateSet({
              link_source: 'email_contact_import',
              confidence: 0.98,
            })
          )
          .execute()
        emailLinksUpserted += 1
      }
    }

    const existing =
      rows.length > 0
        ? await this.db
            .selectFrom('entity_association')
            .select(['external_entity_id'])
            .where('tenant_id', '=', input.tenantId)
            .where('external_entity_type', '=', 'email_message')
            .where('crm_entity_type', '=', 'person')
            .where('crm_entity_id', '=', input.contactId)
            .where('external_entity_id', 'in', rows.map((row) => row.id) as any)
            .execute()
        : []
    const existingSet = new Set(existing.map((row) => row.external_entity_id))
    const missingRows = rows.filter((row) => !existingSet.has(row.id))
    if (missingRows.length > 0) {
      await this.db
        .insertInto('entity_association')
        .values(
          missingRows.map((row) => ({
            id: randomUUID(),
            tenant_id: input.tenantId,
            external_entity_type: 'email_message' as const,
            external_entity_id: row.id,
            crm_entity_type: 'person' as const,
            crm_entity_id: input.contactId,
            association_type: 'manual' as const,
            confidence_score: null,
            created_by: 'user' as const,
            created_at: now,
          }))
        )
        .execute()
    }

    return {
      email_links_upserted: emailLinksUpserted,
      associations_inserted: missingRows.length,
    }
  }

  private async updateThreadParticipants(input: {
    reader: CommunicationReader
    tenantId: string
    email: string
    contactId: string
  }) {
    await sql`
      update thread_participant tp
      set contact_id = ${input.contactId}, updated_at = now()
      from email_thread et
      where et.id = tp.thread_id
        and et.tenant_id = ${input.tenantId}
        and et.user_id = ${input.reader.userId}::uuid and et.deleted_at is null
        and ${readerMailPredicate(input.reader, 'et')}
        and lower(tp.email_norm) = ${input.email}
        and tp.contact_id is null
    `.execute(this.db)
  }
}

export const contactEmailImportService = new ContactEmailImportService()
