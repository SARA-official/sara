import { createHash, randomUUID } from 'node:crypto'
import { sql, type Selectable, type Transaction, type Updateable } from 'kysely'
import { ContactsV2CreateSchema } from '@sara/contracts'
import type { ContactTable, Database } from '../../../config/database'
import { tenantSettingsService } from '../../TenantSettingsService'
import { TenantAccessService } from '../../TenantAccessService'
import { canWriteContacts } from '../identity/access'
import { presentContactIdentity } from '../identity/presenter'
import { contactsIdentityService, type ContactCreateAutomationContext } from '../identity/service'
import { ContactLifecycleService } from '../lifecycle/service'
import { contactChannelWriter } from '../channels/writer'
import { backfillContactChannels } from '../channels/backfill'
import { extractLegacyChannels } from '../channels/legacy'
import { normalizeChannel } from '../channels/normalize'
import { recordChannelObservation } from '../provenance/channel-observation'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { auditLogService } from '../../logging/AuditLogService'
import { AUTO_CONTACT_CREATION_SETTING, admitAutomaticContactCreation, autoContactCreationEnabled } from './AutoContactCreationSetting'
import { foregroundContactSourceAllowed, type ForegroundContactRequestProof } from './ForegroundContactSource'
import { checkAutoContactExternalSource } from './AutoContactSourcePolicy'
import { createAutomaticCompany } from '../../companies/auto-create/AutoCompanyCreator'

export interface AutoContactSource {
  kind: 'mail_candidate' | 'sent_mail_candidate' | 'chat_question' | 'chat_contact_request' | 'research' | 'document'
  id: string
  runId?: string
  turnId?: string
  threadId?: string
  question?: string
  emailMessageId?: string
  sourceRef?: string
  sourceUrl?: string
  sourceVersion?: string
  sourceHash?: string
  /** Server-only; excluded from CRM provenance metadata. */
  evidenceQuote?: string
  assetId?: string
  /** Bound current index content for structured external-contact-backed mail intake. */
  mailSourceHash?: string
}

export interface AutoContactInput {
  tenantId: string
  userId: string
  agentId: string | null
  source: AutoContactSource
  firstName: string
  lastName: string
  titleBefore?: string | null
  titleAfter?: string | null
  email?: string | null
  linkedinUrl?: string | null
  website?: string | null
  phone?: string | null
  mobile?: string | null
  address?: string | null
  role?: string | null
  companyName?: string | null
  language?: string | null
  nonHuman?: boolean
  /** Only an explicit sent-mail acceptance may create or promote an active contact. */
  active?: boolean
  /** Server-only: require a current exact email/URL match; a stale pre-read must never create. */
  matchOnly?: boolean
  /** Exact server-owned claimed-turn receipt; never persisted in CRM metadata. */
  foregroundRequest?: ForegroundContactRequestProof
}

export type AutoContactResult =
  | { status: 'created' | 'matched'; contactId: string; isActive: boolean;
      committedTitles?: { title_before: string | null; title_after: string | null } }
  | { status: 'disabled' | 'suppressed' | 'invalid'; contactId: null; reason?: string }

export const AUTO_CONTACT_CREATE_SETTING_KEY = AUTO_CONTACT_CREATION_SETTING

class SuppressedContact extends Error {}

type Person = Selectable<ContactTable> & { deleted_at?: Date | null }

function text(value: string | null | undefined): string | undefined {
  return value?.trim() || undefined
}
function empty(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
function personName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

/** Question contacts follow the person across turns; other sources retain their own identity. */
export function autoContactSourceIdentity(input: AutoContactInput): string {
  if (input.source.kind === 'chat_question') {
    return hash([input.source.kind, personName(input.firstName), personName(input.lastName),
      text(input.email) ? normalizeChannel('email', input.email!) : null])
  }
  const question = (input.source.question ?? input.source.id).trim().replace(/\s+/gu, ' ')
  if (input.source.kind === 'research' || input.source.kind === 'document') {
    return hash([input.source.kind, input.source.sourceUrl ?? input.source.sourceRef ?? input.source.id,
      personName(input.firstName), personName(input.lastName)])
  }
  return hash(
    input.source.kind === 'chat_contact_request'
      ? [
          input.source.kind,
          input.userId,
          input.source.threadId ?? null,
          question,
          personName(input.firstName),
          personName(input.lastName),
        ]
      : [input.source.kind, input.source.id]
  )
}

export function isNonHumanAutoContactEmail(email: string): boolean {
  const local = email.split('@')[0]!.toLowerCase()
  return /^(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer[._-]?daemon|newsletter|notifications?)/.test(
    local
  )
}

async function matchingPerson(
  trx: Transaction<Database>,
  tenantId: string,
  type: 'email' | 'url',
  values: string[]
): Promise<Person | null> {
  // Canonical current channels first, plus the legacy mirrors not yet adopted into those rows.
  const legacy =
    type === 'email'
      ? sql<boolean>`public.contact_email_addresses_v1(p.contacts) && ${values}::text[]`
      : sql<boolean>`trim(p.linkedin_url) = any(${values}::text[])
      OR trim(p.metadata->>'website') = any(${values}::text[])
      OR trim(p.contacts->>'website') = any(${values}::text[])
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p.contacts->'urls') = 'array' THEN p.contacts->'urls' ELSE '[]'::jsonb END
      ) entry WHERE trim(coalesce(entry->>'value', entry->>'url', entry #>> '{}')) = any(${values}::text[]))`
  const result = await sql<Person>`
    SELECT p.* FROM public.contact p
    WHERE p.tenant_id = ${tenantId}::uuid AND (
      (${legacy}) OR EXISTS (
        SELECT 1 FROM public.contact_channel_link link
        JOIN public.contact_point point ON point.tenant_id = link.tenant_id AND point.id = link.contact_point_id
        WHERE link.tenant_id = p.tenant_id AND link.person_id = p.id
          AND link.valid_to IS NULL AND point.type = ${type}
          AND point.value_norm = any(${values}::text[])
      ))
    ORDER BY (p.deleted_at IS NULL) DESC, p.created_at, p.id
    LIMIT 1 FOR UPDATE OF p
  `.execute(trx)
  return result.rows[0] ?? null
}

export class AutoContactCreator {
  createCompany(input: Parameters<typeof createAutomaticCompany>[0]) {
    return createAutomaticCompany(input)
  }

  async create(input: AutoContactInput): Promise<AutoContactResult> {
    const firstName = text(input.firstName)
    const lastName = text(input.lastName) ?? ''
    const email = text(input.email) ? normalizeChannel('email', input.email!) : undefined
    const linkedinUrl = text(input.linkedinUrl)
      ? normalizeChannel('url', input.linkedinUrl!)
      : undefined
    const website = text(input.website) ? normalizeChannel('url', input.website!) : undefined
    if (
      !firstName ||
      !text(input.source.id) ||
      input.nonHuman ||
      (text(input.email) && !email) ||
      (text(input.linkedinUrl) && !linkedinUrl) ||
      (text(input.website) && !website) ||
      (email && isNonHumanAutoContactEmail(email))
    ) {
      return { status: 'invalid', contactId: null, reason: 'Not a valid human contact input' }
    }
    const explicitSentAcceptance = input.source.kind === 'sent_mail_candidate' && input.active === true
    const explicitAcceptance = explicitSentAcceptance || (input.source.kind === 'chat_contact_request' && input.active === true)
    if (!explicitAcceptance) {
      const setting = await tenantSettingsService.getSetting<boolean | { enabled?: boolean }>(
        input.tenantId,
        AUTO_CONTACT_CREATE_SETTING_KEY
      )
      if (!autoContactCreationEnabled(setting))
        return { status: 'disabled', contactId: null }
    }
    const identity = autoContactSourceIdentity(input)
    const { evidenceQuote: _privateQuote, ...source } = input.source
    if (source.kind === 'chat_contact_request') delete source.question
    const sourceEvidenceId = hash([source.kind, source.id, source.turnId ?? null])
    const observedAt = new Date().toISOString()
    const sourceName =
      input.source.kind === 'chat_question' || input.source.kind === 'chat_contact_request'
        ? input.source.kind
        : input.source.kind === 'sent_mail_candidate'
          ? 'sent_contact_candidate'
          : input.source.kind === 'research' || input.source.kind === 'document'
            ? input.source.kind : 'email_contact_import'
    const metadata: NonNullable<ContactTable['metadata']> = {
      source: sourceName,
      created_by_agent_id: input.agentId,
      auto_creation_identity: identity,
      auto_creation_source: source,
      automatic_sources: [
        {
          source_identity: sourceEvidenceId,
          source,
          agent_id: input.agentId,
          user_id: input.userId,
          observed_at: observedAt,
        },
      ],
      ...(['mail_candidate', 'sent_mail_candidate'].includes(input.source.kind) ? { candidate_id: input.source.id } : {}),
      ...(input.source.turnId ? { chat_turn_id: input.source.turnId } : {}),
      ...(input.source.threadId ? { chat_thread_id: input.source.threadId } : {}),
      ...(input.source.runId ? (input.source.kind === 'chat_question'
        ? { chat_run_id: input.source.runId } : { source_run_id: input.source.runId }) : {}),
      ...(input.source.kind === 'chat_question' && input.source.question ? { chat_question: input.source.question } : {}),
      ...(input.source.emailMessageId ? { email_message_id: input.source.emailMessageId } : {}),
      ...(website ? { website } : {}),
      ...(text(input.companyName) ? { company_name: text(input.companyName) } : {}),
    }
    const contacts = {
      ...(text(input.mobile) ? { mobile: text(input.mobile) } : {}),
      ...(text(input.address) ? { addresses: [text(input.address)] } : {}),
      ...(website ? { website } : {}),
    }
    const parsedLanguage = ['de', 'en', 'fr', 'es', 'it', 'unknown'].includes(input.language ?? '')
      ? (input.language as 'de' | 'en' | 'fr' | 'es' | 'it' | 'unknown')
      : undefined
    const createInput = ContactsV2CreateSchema.parse({
      request_id: randomUUID(),
      idempotency_key: `auto-contact:${identity}`,
      first_name: firstName,
      last_name: lastName,
      title_before: text(input.titleBefore),
      title_after: text(input.titleAfter),
      email: email ?? undefined,
      phone: text(input.phone),
      role: text(input.role),
      linkedin_url: linkedinUrl ?? undefined,
      preferred_language: parsedLanguage,
    })
    const actor: RequestActorContext = {
      traceId: input.source.runId ?? randomUUID(),
      actorType: input.agentId ? 'ai_employee' : 'system',
      actorId: input.agentId ?? input.userId,
      principalUserId: input.userId,
      source: `contacts.auto-create:${input.source.kind}`,
    }
    const observation = (value: unknown) => ({
      source,
      agent_id: input.agentId,
      user_id: input.userId,
      observed_at: observedAt,
      value,
    })
    const proposedFields: Record<string, unknown> = {
      first_name: firstName,
      last_name: lastName,
      title_before: text(input.titleBefore),
      title_after: text(input.titleAfter),
      linkedin_url: linkedinUrl ?? undefined,
      preferred_language: parsedLanguage,
      'contacts.email': email ?? undefined,
      'contacts.phone': text(input.phone),
      'contacts.mobile': text(input.mobile),
      'contacts.addresses': text(input.address) ? [text(input.address)] : undefined,
      'contacts.role': text(input.role),
      'metadata.website': website ?? undefined,
      'metadata.company_name': text(input.companyName),
    }
    metadata.automatic_fields = Object.fromEntries(
      Object.entries({ ...proposedFields, is_active: explicitAcceptance })
        .filter(([, value]) => !empty(value))
        .map(([field, value]) => [field, observation(value)])
    )
    let status: 'created' | 'matched' = 'matched'
    let isActive = false
    const assertAvailable = async (
      trx: Transaction<Database>,
      person: Person | null
    ): Promise<Person | null> => {
      if (!person) return null
      if (person.deleted_at) throw new SuppressedContact('Contact is in Trash')
      const resolved = await new ContactLifecycleService(trx).resolveContact(
        input.tenantId,
        person.id,
        trx
      )
      if (resolved.state !== 'active')
        throw new SuppressedContact('Contact is deleted or unavailable')
      const available = resolved.id === person.id ? person :
        (await sql<Person>`SELECT * FROM public.contact
          WHERE tenant_id = ${input.tenantId}::uuid AND id = ${resolved.id}::uuid FOR UPDATE
        `.execute(trx)).rows[0] ?? null
      if (!available || available.deleted_at) throw new SuppressedContact('Merged contact is unavailable')
      const blocked = await trx.selectFrom('object_ref').select('id')
        .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'contact')
        .where('object_id', '=', available.id)
        .where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null),
          eb('visibility_scope', 'in', ['restricted', 'audit_only'])])).executeTakeFirst()
      if (blocked) throw new SuppressedContact('contact_source_blocked')
      return available
    }
    const automation: ContactCreateAutomationContext = {
      identity,
      metadata,
      contacts,
      isActive: explicitAcceptance,
      resolveExisting: async (trx) => {
        if (!explicitAcceptance && !await admitAutomaticContactCreation(trx, input.tenantId))
          throw new SuppressedContact('auto_creation_disabled')
        if (input.source.kind === 'chat_contact_request' && !await foregroundContactSourceAllowed(trx, input))
          throw new SuppressedContact('foreground_source_unavailable')
        if (input.source.kind === 'research' || input.source.kind === 'document'
          || input.source.kind === 'mail_candidate' && (input.source.sourceRef?.startsWith('external_contact:')
            || input.source.sourceRef?.startsWith('contact_email_import_candidate:'))) {
          const policy = await checkAutoContactExternalSource(trx, {
            tenantId: input.tenantId, userId: input.userId,
            source: { ...input.source, kind: input.source.kind },
            ...(input.source.kind==='mail_candidate'?{person:{firstName,lastName,
              email,titleBefore:input.titleBefore,titleAfter:input.titleAfter}}:{}),
          })
          if (!policy.allowed) throw new SuppressedContact(policy.reason ?? 'source_denied')
        }
        const memberships = await new TenantAccessService({ db: trx }).listMemberships(input.userId)
        const membership = memberships.find((item) => item.tenant_id === input.tenantId)
        if (
          !membership ||
          !canWriteContacts({ tenantRole: membership.role } as Parameters<
            typeof canWriteContacts
          >[0])
        )
          throw new SuppressedContact('writer_forbidden')
        const keys = [
          `source:${identity}`,
          ...(['chat_question', 'chat_contact_request'].includes(input.source.kind)
            ? [`named-request:${personName(firstName)}:${personName(lastName)}`] : []),
          ...(email ? [`email:${email}`] : []),
          ...[linkedinUrl, website].filter(Boolean).map((url) => `url:${url}`),
        ]
        for (const key of [...new Set(keys)].sort())
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`auto-contact:${input.tenantId}:${key}`}, 0))`.execute(
            trx
          )
        if (input.source.emailMessageId) {
          const evidence = await sql<{ id: string }>`
            SELECT message.id FROM public.email_message message
            LEFT JOIN public.email_thread thread ON thread.tenant_id = message.tenant_id AND thread.id = message.thread_id
            WHERE message.tenant_id = ${input.tenantId}::uuid AND message.id = ${input.source.emailMessageId}::uuid
              AND message.deleted_at IS NULL AND message.provider_state IS DISTINCT FROM 'deleted'
              AND (message.thread_id IS NULL OR (thread.id IS NOT NULL AND thread.deleted_at IS NULL))
              AND NOT EXISTS (SELECT 1 FROM public.object_ref blocked
                WHERE blocked.tenant_id = message.tenant_id
                  AND ((blocked.object_type = 'email_message' AND blocked.object_id = message.id)
                    OR (blocked.object_type = 'email_thread' AND blocked.object_id = message.thread_id))
                  AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL))
            FOR SHARE OF message
          `.execute(trx)
          if (!evidence.rows.length) throw new SuppressedContact('mail_source_unavailable')
        }
        let linkedSourcePerson: Person | null = null
        if (input.source.kind === 'chat_contact_request' && input.foregroundRequest?.externalSource) {
          const linked = (await sql<Person>`SELECT person.* FROM public.contact person
            JOIN public.contact_source_link link ON link.tenant_id=person.tenant_id AND link.person_id=person.id
            WHERE person.tenant_id=${input.tenantId}::uuid AND link.unlinked_at IS NULL
              AND link.external_contact_id=${input.foregroundRequest.externalSource.id}::uuid
            ORDER BY person.id FOR UPDATE OF person,link`.execute(trx)).rows
          if (linked.length > 1) throw new SuppressedContact('external_identity_ambiguous')
          linkedSourcePerson = await assertAvailable(trx, linked[0] ?? null)
        }
        const lifecycle = new ContactLifecycleService(trx)
        if (email && (await lifecycle.deletedAddresses(input.tenantId, [email], trx)).has(email))
          throw new SuppressedContact('Address belongs to a deleted contact')
        if (email) {
          const suppression = await sql<{ active: boolean }>`
            SELECT active FROM public.contact_candidate_suppression
            WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid AND email_norm = ${email}
          `.execute(trx)
          if (!explicitSentAcceptance) {
            if (suppression.rows[0]?.active) throw new SuppressedContact('Address is suppressed')
            const rejected = await sql<{ blocked: boolean }>`SELECT EXISTS (
              SELECT 1 FROM public.contact_email_import_candidate candidate
              LEFT JOIN public.contact_candidate_review review
                ON review.tenant_id = candidate.tenant_id AND review.candidate_id = candidate.id
              WHERE candidate.tenant_id = ${input.tenantId}::uuid AND candidate.user_id = ${input.userId}::uuid
                AND candidate.email_norm = ${email}
                AND (candidate.status = 'rejected' OR review.disposition = 'ignored'
                  OR (review.disposition = 'classified' AND review.classification <> 'person'))
              UNION ALL
              SELECT 1 FROM public.contact_candidate candidate
              WHERE candidate.tenant_id = ${input.tenantId}::uuid AND candidate.user_id = ${input.userId}::uuid
                AND candidate.email_norm = ${email}
                AND candidate.status = 'rejected'
            ) AS blocked`.execute(trx)
            if (rejected.rows[0]?.blocked)
              throw new SuppressedContact('Address was rejected or classified as non-human')
          }
          const match = await assertAvailable(
            trx,
            await matchingPerson(trx, input.tenantId, 'email', [email])
          )
          if (match) {
            if (linkedSourcePerson && linkedSourcePerson.id !== match.id) throw new SuppressedContact('external_identity_conflict')
            return match
          }
        }
        const urls = [
          ...new Set(
            [linkedinUrl, website, text(input.linkedinUrl), text(input.website)].filter(
              (url): url is string => Boolean(url)
            )
          ),
        ]
        if (urls.length) {
          const match = await assertAvailable(
            trx,
            await matchingPerson(trx, input.tenantId, 'url', urls)
          )
          if (match) {
            if (linkedSourcePerson && linkedSourcePerson.id !== match.id) throw new SuppressedContact('external_identity_conflict')
            return match
          }
        }
        if (linkedSourcePerson) return linkedSourcePerson
        if (input.matchOnly) throw new SuppressedContact('existing_contact_required')
        // Source retries retain their identity; question intake also reuses known named contacts.
        const sameSource =
          (
            await sql<Person>`
          SELECT * FROM public.contact
          WHERE tenant_id = ${input.tenantId}::uuid AND metadata->>'auto_creation_identity' = ${identity}
          ORDER BY created_at, id LIMIT 1 FOR UPDATE
        `.execute(trx)
          ).rows[0] ?? null
        if (!sameSource && ['chat_question', 'chat_contact_request'].includes(input.source.kind)) {
          const named = await trx.selectFrom('contact').selectAll().where('tenant_id', '=', input.tenantId)
            .where(sql<boolean>`lower(trim(first_name))=${firstName.toLowerCase()} AND lower(trim(last_name))=${lastName.toLowerCase()}`)
            .orderBy(sql`deleted_at IS NULL`, 'desc').orderBy('created_at').orderBy('id')
            .forUpdate()
            .limit(1)
            .executeTakeFirst()
          if (named && input.source.kind === 'chat_question') return assertAvailable(trx, named)
          if (named) throw new SuppressedContact('existing_named_contact_requires_identity')
        }
        return assertAvailable(trx, sameSource)
      },
      onReplay: async (trx, result) => {
        if (!result.contact) throw new SuppressedContact('Original contact is unavailable')
        const current =
          (
            await sql<Person>`SELECT * FROM public.contact
          WHERE tenant_id = ${input.tenantId}::uuid AND id = ${result.contact.id}::uuid FOR UPDATE
        `.execute(trx)
          ).rows[0] ?? null
        if (!current) throw new SuppressedContact('Original contact was purged')
        const available = (await assertAvailable(trx, current))!
        const applied = await automation.apply(trx, available, false)
        if (applied.changed)
          await auditLogService.logMutation(trx, resolveMutationContext(input.tenantId, actor), {
            action: 'update',
            entityType: 'contact',
            entityId: applied.person.id,
            revisions: [
              {
                tableName: 'contact',
                recordPk: applied.person.id,
                op: 'U',
                before: available as unknown as Record<string, unknown>,
                after: applied.person as unknown as Record<string, unknown>,
              },
              ...applied.revisions,
            ],
          })
        isActive = applied.person.is_active
        // Receipts remain replayable after a merge, without returning a merged-away reference.
        result.contact = presentContactIdentity(applied.person, [])
        result.affected_entities = [
          { id: applied.person.id, kind: 'contact', version: applied.person.record_version },
        ]
      },
      apply: async (trx, person, isNew) => {
        status = isNew ? 'created' : 'matched'
        isActive = person.is_active
        const scalar: Updateable<ContactTable> = {}
        const nextContacts = { ...person.contacts }
        const nextMetadata = { ...person.metadata }
        const provenance = { ...nextMetadata.automatic_fields }
        const sources: Array<Record<string, unknown>> = Array.isArray(
          nextMetadata.automatic_sources
        )
          ? [...nextMetadata.automatic_sources]
          : []
        const newSource = !sources.some((entry) => entry.source_identity === sourceEvidenceId)
        if (newSource)
          sources.push({
            source_identity: sourceEvidenceId,
            source,
            agent_id: input.agentId,
            user_id: input.userId,
            observed_at: observedAt,
          })
        const filled: Record<string, unknown> = {}
        const existingChannels = extractLegacyChannels(person).channels
        const canonicalTypes = isNew
          ? []
          : (
              await sql<{ type: string }>`
          SELECT DISTINCT type FROM public.contact_channel_link
          WHERE tenant_id = ${input.tenantId}::uuid AND person_id = ${person.id}::uuid
            AND valid_to IS NULL
          UNION SELECT 'address' FROM public.contact_postal_address
          WHERE tenant_id = ${input.tenantId}::uuid AND person_id = ${person.id}::uuid AND valid_to IS NULL
        `.execute(trx)
            ).rows.map((row) => row.type)
        if (!isNew)
          for (const [field, value] of Object.entries(proposedFields)) {
            if (empty(value)) continue
          if (field === 'contacts.addresses' && canonicalTypes.includes('address')) continue
            const [container, key] = field.split('.')
            const current =
              container === 'contacts'
                ? nextContacts[key!]
                : container === 'metadata'
                  ? nextMetadata[key!]
                  : person[field as keyof ContactTable]
            if (!empty(current)) continue
            if (
              (field === 'contacts.email' || field === 'contacts.phone') &&
              (existingChannels.some((channel) => channel.type === key) ||
                canonicalTypes.includes(key!))
            )
              continue
            filled[field] = value
            provenance[field] = observation(value)
            if (container === 'contacts') nextContacts[key!] = value
            else if (container === 'metadata') nextMetadata[key!] = value
            else Object.assign(scalar, { [field]: value })
          }
        if (!isNew && explicitAcceptance && !person.is_active) {
          scalar.is_active = true
          filled.is_active = true
          provenance.is_active = observation(true)
        }
        const changed = isNew || newSource || Object.keys(filled).length > 0
        const ctx = {
          tenantId: input.tenantId,
          principalId: input.userId,
          actor,
          observationOrigin: {
            sourceRef: `auto-contact:${input.source.kind}:${input.source.id}`,
            authority: 'unknown' as const,
            confirmation: 'unknown' as const,
          },
        }
        const channelChanges = {
          ...(filled['contacts.email'] ? { email: String(filled['contacts.email']) } : {}),
          ...(filled['contacts.phone'] ? { phone: String(filled['contacts.phone']) } : {}),
        }
        const channelWrite = Object.keys(channelChanges).length
          ? await contactChannelWriter.identityChanges(trx, ctx, person, channelChanges, [])
          : null
        let updated = person
        if (!isNew && changed) {
          nextMetadata.automatic_fields = provenance
          nextMetadata.automatic_sources = sources
          updated = await trx
            .updateTable('contact')
            .set({
              ...scalar,
              contacts: {
                ...nextContacts,
                ...channelWrite?.contacts,
                ...(filled['contacts.role'] ? { role: nextContacts.role } : {}),
                ...(filled['contacts.mobile'] ? { mobile: nextContacts.mobile } : {}),
              },
              metadata: nextMetadata,
              updated_at: new Date(),
            })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', person.id)
            .returningAll()
            .executeTakeFirstOrThrow()
        }
        if (isNew || Object.keys(filled).length > 0) {
          // Reuse the canonical channel adoption path for URL/mobile and new-record channels.
          await backfillContactChannels(trx, updated)
          if (channelWrite)
            await contactChannelWriter.recordIdentityChanges(
              trx,
              ctx,
              updated.id,
              updated.record_version,
              channelWrite
            )
          const observations = isNew ? proposedFields : filled
          for (const [field, value] of Object.entries(observations)) {
            if (empty(value)) continue
            await recordChannelObservation(trx, {
              tenantId: input.tenantId,
              contactId: updated.id,
              fieldPath: field,
              sourceType: 'provider',
              sourceRef: ctx.observationOrigin.sourceRef,
              sourceVersion: identity,
              presence: 'value',
              valueRaw: value,
              authority: 'unknown',
              confirmation: 'unknown',
            })
          }
        }
        isActive = updated.is_active
        return { person: updated, changed, revisions: channelWrite?.revisions ?? [] }
      },
    }
    try {
      const result = await contactsIdentityService.create(
        createInput,
        input.tenantId,
        input.userId,
        actor,
        automation
      )
      if (!result.contact)
        return { status: 'invalid', contactId: null, reason: 'No contact returned' }
      return { status, contactId: result.contact.id, isActive,
        ...(input.source.kind === 'chat_contact_request' ? { committedTitles: {
          title_before: result.contact.title_before ?? null, title_after: result.contact.title_after ?? null,
        } } : {}),
      }
    } catch (error) {
      if (error instanceof SuppressedContact && error.message === 'auto_creation_disabled')
        return { status: 'disabled', contactId: null }
      if (error instanceof SuppressedContact)
        return { status: 'suppressed', contactId: null, reason: error.message }
      throw error
    }
  }
}

export const autoContactCreator = new AutoContactCreator()
