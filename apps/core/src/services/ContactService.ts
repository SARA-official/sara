import { proposalSourceAccess } from './ProposalAccess'
import * as emailMessageRepository from '../db/repositories/emailMessage'
/**
 * Contact Service
 *
 * Business logic for contact CRUD operations and legacy person projections.
 */

import { getDatabase } from '../config/database'
import type { Database, ContactTable } from '../config/database'
import { OperationError } from '../utils/errors'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext } from './logging/types'
import type { RequestActorContext } from './logging/types'
import { getKnowledgeJobService } from './KnowledgeJobService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { contactsIdentityService } from './contacts/identity/service'
import { ContactLifecycleService } from './contacts/lifecycle/service'
import {
  activeContactPredicate,
  activeContactViewPredicate,
  contactActivityPredicate,
  type ContactActivity,
} from './contacts/read/selection/predicate'
import { contactMayHaveAddress } from './contacts/read/contactAddress'
import { contactChannelService } from './contacts/channels/service'

import { connectorContactAiVisibilityPredicate } from '../connectors/ConnectorSourceAuthorization'
import { ContactChannelWriter } from './contacts/channels/writer'
import { TenantAccessService } from './TenantAccessService'
import { assertContactMailCandidateAuthorized } from './atomic-units/ContactMailEnrichmentService'
import { ContactMailFieldCandidateSchema, type ContactMailFieldCandidate, type ContactMailEnrichmentResult } from './atomic-units/ContactMailEnrichmentContracts'
import { participantNamesItsContact } from './MailIdentityService'
import { createChatAtomicUnitSubjectResolverDependencies, resolveChatAtomicUnitSubject } from './prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'

export interface ContactMailEnrichmentAudit {
  version: 1
  eventId: string
  field: ContactMailFieldCandidate['field']
  value: string
  source: {mailId: string; mailDate: string; objectRefId: string; sourceHash: string; sourceVersion: string}
  target: {kind: 'formality' | 'legacy_role' | 'company_role' | 'company' | 'phone' | 'address';
    id?: string; before: unknown; after: unknown; beforePresent?: boolean}
  placeholders?: Array<{before: Record<string, unknown>; ended: Record<string, unknown>}>
  mirror: Record<string, {beforePresent: boolean; before: unknown; afterPresent: boolean; after: unknown}>
}

/** A partial object with any populated component is already someone's data. */
function contactMailFieldEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return ['', 'unknown'].includes(value.trim().toLowerCase())
  if (Array.isArray(value)) return value.every(contactMailFieldEmpty)
  if (typeof value === 'object') return Object.values(value).every(contactMailFieldEmpty)
  return false
}

function contactMailChannelEmpty(value: unknown): boolean {
  if (!value || typeof value !== 'object') return contactMailFieldEmpty(value)
  if (Array.isArray(value)) return value.every(contactMailChannelEmpty)
  const attributes = new Set(['label', 'primary', 'is_primary', 'verified', 'ambiguous'])
  return Object.entries(value).every(([key, part]) => attributes.has(key) || contactMailFieldEmpty(part))
}

export { contactsIdentityService } from './contacts/identity/service'

type ContactServiceDatabase = Pick<
  Database,
  | 'ai_proposal'
  | 'communication_cohort'
  | 'communication_workstream'
  | 'company'
  | 'contact'
  | 'contact_candidate'
  | 'contact_company'
  | 'contact_hats'
  | 'contact_project'
  | 'contact_relation'
  | 'contact_snapshot'
  | 'email_contact_link'
  | 'email_message'
  | 'email_thread'
  | 'entity_association'
  | 'external_contact'
  | 'hat_links'
  | 'hats'
  | 'initiative'
  | 'initiative_stakeholder'
  | 'interaction'
  | 'participant_graph_edge'
  | 'project'
  | 'thread_participant'
> & {
  interaction_participant: Record<string, any>
}

type AuditDbExecutor = Parameters<typeof auditLogService.logMutation>[0]

type ContactInsert = Omit<ContactTable, 'id' | 'created_at' | 'updated_at' | 'record_version' | 'is_active'> & { is_active?: boolean }

type ContactUpdate = Partial<
  Pick<
    ContactTable,
    | 'first_name'
    | 'last_name'
    | 'title_before'
    | 'title_after'
    | 'nickname'
    | 'avatar_url'
    | 'linkedin_url'
    | 'formality'
    | 'preferred_language'
    | 'gender'
    | 'tags'
    | 'notes'
    | 'contacts'
    | 'metadata'
  >
>

const GENERIC_CONTACT_FIELDS = new Set([
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'avatar_url',
  'linkedin_url',
  'formality',
  'preferred_language',
  'gender',
  'tags',
  'notes',
  'contacts',
])

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  return JSON.stringify(left) === JSON.stringify(right)
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const next = value.trim()
  return next.length > 0 ? next : null
}

function normalizeEmail(value: unknown): string | null {
  const next = normalizeText(value)
  return next ? next.toLowerCase() : null
}

function dedupeMixed(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const key = value.trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(value.trim())
  }
  return out
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return dedupeMixed(
    values.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  )
}

function extractDomainFromWebsite(value: unknown): string | null {
  const text = normalizeText(value)
  if (!text) return null
  const candidate = text.match(/^https?:\/\//i) ? text : `https://${text}`
  try {
    const url = new URL(candidate)
    return url.hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    const cleaned = text
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .split('/')[0]
      ?.trim()
      .toLowerCase()
    return cleaned || null
  }
}

type ContactEmailEntry = {
  label: string
  value: string
}

export function extractLabeledEmails(raw: unknown, fallbackLabel = 'Secondary'): ContactEmailEntry[] {
  if (!raw) return []
  if (typeof raw === 'string') {
    const value = normalizeEmail(raw)
    return value ? [{ label: fallbackLabel, value }] : []
  }
  if (Array.isArray(raw)) {
    const out: ContactEmailEntry[] = []
    for (const entry of raw) out.push(...extractLabeledEmails(entry, fallbackLabel))
    return out
  }
  if (typeof raw === 'object') {
    const row = raw as Record<string, unknown>
    const value =
      normalizeEmail(row.value) ||
      normalizeEmail(row.email) ||
      normalizeEmail(row.address) ||
      normalizeEmail(row.raw) ||
      null
    if (!value) return []
    const label =
      typeof row.label === 'string' && row.label.trim().length > 0
        ? row.label.trim()
        : fallbackLabel
    return [{ label, value }]
  }
  return []
}

function dedupeLabeledEmails(rows: ContactEmailEntry[]): ContactEmailEntry[] {
  const seen = new Set<string>()
  const out: ContactEmailEntry[] = []
  for (const row of rows) {
    const value = normalizeEmail(row.value)
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push({
      label: normalizeText(row.label) || 'Secondary',
      value,
    })
  }
  return out
}

function formatContactDisplayName(input: {
  title_before?: string | null
  first_name?: string | null
  last_name?: string | null
  title_after?: string | null
}): string {
  return [input.title_before, input.first_name, input.last_name, input.title_after]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .join(' ')
    .trim()
}

export class ContactService {
  private db = getDatabase() as unknown as Kysely<ContactServiceDatabase>
  private columnExistsCache = new Map<string, boolean>()
  private tableExistsCache = new Map<string, boolean>()

  private async hasColumn(tableName: string, columnName: string): Promise<boolean> {
    const key = `${tableName}.${columnName}`
    const cached = this.columnExistsCache.get(key)
    if (cached !== undefined) {
      return cached
    }

    const result = await sql<{ exists: boolean }>`
      select exists(
        select 1
        from information_schema.columns
        where table_schema = 'public'
          and table_name = ${tableName}
          and column_name = ${columnName}
      ) as "exists"
    `.execute(this.db)

    const exists = Boolean(result.rows?.[0]?.exists)
    this.columnExistsCache.set(key, exists)
    return exists
  }

  private async hasTable(tableName: string): Promise<boolean> {
    const cached = this.tableExistsCache.get(tableName)
    if (cached !== undefined) return cached

    const result = await sql<{ exists: boolean }>`
      select exists(
        select 1
        from information_schema.tables
        where table_schema = 'public'
          and table_name = ${tableName}
      ) as "exists"
    `.execute(this.db)

    const exists = Boolean(result.rows?.[0]?.exists)
    this.tableExistsCache.set(tableName, exists)
    return exists
  }

  private async resolveContactOrPersonColumn(
    tableName: string
  ): Promise<'contact_id' | 'person_id' | null> {
    if (await this.hasColumn(tableName, 'contact_id')) {
      return 'contact_id'
    }
    if (await this.hasColumn(tableName, 'person_id')) {
      return 'person_id'
    }
    return null
  }

  /**
   * User-facing legacy list: active by default without changing the sealed route.
   * Identity readers use their existing lifecycle-only gateways; explicit service callers
   * can request all. Trashed and merged contacts remain excluded in every activity set.
   */
  async list(tenantId: string, activity: ContactActivity = 'active'): Promise<Selectable<ContactTable>[]> {
    return this.db
      .selectFrom('contact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where(activeContactViewPredicate('contact'))
      .where(contactActivityPredicate(activity, 'contact'))
      .orderBy('created_at', 'desc')
      .execute()
  }

  /**
   * Get an active person by ID
   */
  async getById(id: string): Promise<Selectable<ContactTable> | null> {
    const person = await this.db
      .selectFrom('contact')
      .selectAll()
      .where('id', '=', id)
      .where(activeContactViewPredicate('contact'))
      .executeTakeFirst()

    return person || null
  }

  /** A trashed contact is read-only until it is restored; legacy writers refuse it as well. */
  private async assertNotInTrash(
    executor: Kysely<ContactServiceDatabase>,
    id: string,
    tenantId: string
  ): Promise<void> {
    const rows = await sql<{ deleted_at: Date | null }>`
      select deleted_at from public.contact
      where id = ${id}::uuid and tenant_id = ${tenantId}::uuid
    `.execute(executor)
    if (rows.rows[0]?.deleted_at) {
      throw new OperationError(
        'Contact is in the trash; restore it before editing',
        'CONTACT_IN_TRASH',
        409
      )
    }
  }

  async getByIdForTenant(id: string, tenantId: string): Promise<Selectable<ContactTable> | null> {
    return contactsIdentityService.getById(id, tenantId)
  }

  /**
   * Create a new person
   */
  async create(
    data: ContactInsert,
    actorContext?: RequestActorContext,
    options?: { companyId?: string | null; internalTransaction?: Transaction<Database> }
  ): Promise<Selectable<ContactTable>> {
    const context = resolveMutationContext(data.tenant_id, actorContext)
    const insert = async (trx: Transaction<ContactServiceDatabase>) => {
      const companyId = options?.companyId ?? null
      if (companyId) {
        const company = await trx
          .selectFrom('company')
          .select('id')
          .where('id', '=', companyId)
          .where('tenant_id', '=', data.tenant_id)
          .executeTakeFirst()
        if (!company) {
          throw new OperationError('Company not found', 'NOT_FOUND', 404)
        }
      }

      const person = await trx
        .insertInto('contact')
        .values({
          ...data,
          id: crypto.randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      if (companyId) {
        await trx
          .insertInto('contact_company')
          .values({
            id: crypto.randomUUID(),
            tenant_id: data.tenant_id,
            contact_id: person.id,
            company_id: companyId,
            role_title: normalizeText(data.contacts?.role),
            department: null,
            email: normalizeEmail(data.contacts?.email),
            phone: normalizeText(data.contacts?.phone),
            is_primary: true,
            is_current: true,
            started_at: null,
            ended_at: null,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute()
      }

      await auditLogService.logMutation(trx as unknown as AuditDbExecutor, context, {
        action: 'create',
        entityType: 'contact',
        entityId: person.id,
        revisions: [
          {
            tableName: 'contact',
            recordPk: person.id,
            op: 'I',
            after: person as unknown as Record<string, unknown>,
          },
        ],
      })

      return person
    }
    if (options?.internalTransaction)
      return insert(options.internalTransaction as unknown as Transaction<ContactServiceDatabase>)
    const person = await this.db.transaction().execute(insert)
    this.notifyCreated(person)
    return person
  }

  notifyCreated(person: Selectable<ContactTable>) {
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: person.tenant_id,
        entityType: 'contact',
        entityId: person.id,
        source: 'contact_service.create',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue contact create refresh', error)
      )
    void preparedObjectRegistrationService.registerContactById(person.tenant_id, person.id)
  }

  /**
   * Explicitly project one mapped tenant-owned generic record into the canonical contact domain.
   * Re-imports update a field only while its current value still matches the last recorded source
   * observation; user edits therefore remain authoritative. Sync workers never call this method.
   */
  async importGenericConnectorContact(input: {
    tenantId: string
    recordId: string
    expectedSourceVersion: string
    fields: Partial<Omit<ContactInsert, 'tenant_id'>> & Pick<ContactInsert, 'first_name' | 'last_name'>
    channelFields?: Array<{ fieldPath: string; type: 'email' | 'phone' | 'url'; valueRaw: string }>
    actorContext?: RequestActorContext
  }): Promise<{ contact: Selectable<ContactTable>; created: boolean; updatedFields: string[]; conflicts: string[] }> {
    const requestedFields = input.fields as Record<string, unknown>
    for (const key of Object.keys(requestedFields)) {
      if (!GENERIC_CONTACT_FIELDS.has(key)) {
        throw new OperationError('Unsupported generic contact field', 'INVALID_QUERY', 400)
      }
    }
    if (typeof requestedFields.first_name !== 'string' || typeof requestedFields.last_name !== 'string' ||
      Object.values(requestedFields).some((value) => value === undefined)) {
      throw new OperationError('Invalid mapped contact fields', 'INVALID_QUERY', 400)
    }
    if (requestedFields.contacts !== undefined) {
      if (!requestedFields.contacts || typeof requestedFields.contacts !== 'object' || Array.isArray(requestedFields.contacts)) {
        throw new OperationError('Invalid mapped contact channels', 'INVALID_QUERY', 400)
      }
      const allowedContactKeys = new Set(['email', 'phone', 'emails', 'phones', 'addresses', 'organization', 'role'])
      if (Object.keys(requestedFields.contacts as Record<string, unknown>).some((key) => !allowedContactKeys.has(key))) {
        throw new OperationError('Unsupported mapped contact channel', 'INVALID_QUERY', 400)
      }
      if (Object.values(requestedFields.contacts as Record<string, unknown>).some((value) => value === undefined)) {
        throw new OperationError('Invalid mapped contact channel', 'INVALID_QUERY', 400)
      }
    }

    const result = await this.db.transaction().execute(async (trx) => {
      const sourceVersion = await sql<{ payload_hash: string }>`
        SELECT payload_hash FROM public.uconnector_record
        WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.recordId}::uuid
          AND deleted_remote_at IS NULL
        FOR UPDATE
      `.execute(trx)
      const currentSource = sourceVersion.rows[0]
      if (!currentSource) throw new OperationError('Source record not found', 'NOT_FOUND', 404)
      if (currentSource.payload_hash !== input.expectedSourceVersion) {
        throw new OperationError('Source record changed; refresh the mapping before importing', 'SOURCE_REVISION_CONFLICT', 409)
      }

      const mapped = await sql<{ id: string; person_id: string }>`
        SELECT id, person_id FROM public.contact_source_link
        WHERE tenant_id = ${input.tenantId}::uuid AND uconnector_record_id = ${input.recordId}::uuid
        FOR UPDATE
      `.execute(trx)
      const existingSource = mapped.rows[0]
      let contact: Selectable<ContactTable>
      let beforeContact: Selectable<ContactTable> | null = null
      let created = false
      let updatedFields: string[] = []
      const conflicts: string[] = []
      let source: { id: string; sourceRef: string; sourceVersion: string }

      if (existingSource) {
        const current = await trx.selectFrom('contact').selectAll()
          .where('tenant_id', '=', input.tenantId).where('id', '=', existingSource.person_id)
          .forUpdate().executeTakeFirst()
        if (!current || current.deleted_at) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
        contact = current
        beforeContact = current
        source = await contactChannelService.linkGenericRecord({
          tenantId: input.tenantId, contactId: current.id, recordId: input.recordId,
        }, trx as unknown as Transaction<Database>)

        const patch: Record<string, unknown> = {}
        for (const [field, nextValue] of Object.entries(requestedFields)) {
          if (field === 'contacts') {
            const currentContacts = (current.contacts ?? {}) as Record<string, unknown>
            const nextContacts = { ...currentContacts }
            const previousSourceValues = await sql<{ field_path: string; value_raw: unknown }>`
              SELECT DISTINCT ON (field_path) field_path, value_raw
              FROM public.contact_field_observation
              WHERE tenant_id = ${input.tenantId}::uuid AND person_id = ${current.id}::uuid
                AND source_link_id = ${source.id}::uuid AND source_ref = ${source.sourceRef}
                AND field_path LIKE 'contact.contacts.%' AND source_type = 'provider'
              ORDER BY field_path, captured_at DESC, id DESC
            `.execute(trx)
            const previous = new Map(previousSourceValues.rows.map((row) => [row.field_path.slice('contact.contacts.'.length), row.value_raw]))
            for (const [key, nextNestedValue] of Object.entries(nextValue as Record<string, unknown>)) {
              const path = `contact.contacts.${key}`
              const hasPrevious = previous.has(key)
              const oldValue = previous.get(key)
              if ((!hasPrevious && (currentContacts[key] === null || currentContacts[key] === undefined)) ||
                (hasPrevious && sameValue(currentContacts[key], oldValue))) {
                if (!sameValue(currentContacts[key], nextNestedValue)) {
                  nextContacts[key] = nextNestedValue
                  updatedFields.push(path)
                }
              } else if (!sameValue(currentContacts[key], nextNestedValue)) {
                conflicts.push(path)
              }
              await sql`
                INSERT INTO public.contact_field_observation
                  (tenant_id, person_id, source_link_id, field_path, source_type, source_ref,
                   source_version, presence, value_raw, authority, confirmation)
                VALUES (${input.tenantId}::uuid, ${current.id}::uuid, ${source.id}::uuid,
                  ${path}, 'provider', ${source.sourceRef}, ${source.sourceVersion},
                  ${nextNestedValue === null ? 'empty' : 'value'},
                  ${JSON.stringify(nextNestedValue)}::jsonb, 'imported', 'unknown')
                ON CONFLICT (tenant_id, person_id, field_path, source_type, source_ref, source_version)
                DO NOTHING
              `.execute(trx)
            }
            patch.contacts = nextContacts
            continue
          }

          const path = `contact.${field}`
          const prior = await sql<{ value_raw: unknown }>`
            SELECT value_raw FROM public.contact_field_observation
            WHERE tenant_id = ${input.tenantId}::uuid AND person_id = ${current.id}::uuid
              AND source_link_id = ${source.id}::uuid AND source_ref = ${source.sourceRef}
              AND field_path = ${path} AND source_type = 'provider'
            ORDER BY captured_at DESC, id DESC LIMIT 1
          `.execute(trx)
          const oldValue = prior.rows[0]?.value_raw
          const currentValue = (current as unknown as Record<string, unknown>)[field]
          if ((!prior.rows[0] && (currentValue === null || currentValue === undefined)) ||
            (prior.rows[0] && sameValue(currentValue, oldValue))) {
            if (!sameValue(currentValue, nextValue)) {
              patch[field] = nextValue
              updatedFields.push(path)
            }
          } else if (!sameValue(currentValue, nextValue)) {
            conflicts.push(path)
          }
          await sql`
            INSERT INTO public.contact_field_observation
              (tenant_id, person_id, source_link_id, field_path, source_type, source_ref,
               source_version, presence, value_raw, authority, confirmation)
            VALUES (${input.tenantId}::uuid, ${current.id}::uuid, ${source.id}::uuid,
              ${path}, 'provider', ${source.sourceRef}, ${source.sourceVersion},
              ${nextValue === null ? 'empty' : 'value'},
              ${JSON.stringify(nextValue)}::jsonb, 'imported', 'unknown')
            ON CONFLICT (tenant_id, person_id, field_path, source_type, source_ref, source_version)
            DO NOTHING
          `.execute(trx)
        }
        if (updatedFields.length) {
          contact = await trx.updateTable('contact').set({ ...patch, updated_at: new Date() } as ContactUpdate & { updated_at: Date })
            .where('tenant_id', '=', input.tenantId).where('id', '=', current.id)
            .returningAll().executeTakeFirstOrThrow()
        }
      } else {
        const sourceFields = { ...requestedFields }
        contact = await trx.insertInto('contact').values({
          ...input.fields,
          tenant_id: input.tenantId,
          formality: input.fields.formality ?? 'unknown',
          preferred_language: input.fields.preferred_language ?? 'de',
          tags: input.fields.tags ?? {},
          contacts: input.fields.contacts ?? {},
          metadata: input.fields.metadata ?? {},
          id: crypto.randomUUID(),
          created_at: new Date(),
          updated_at: new Date(),
        }).returningAll().executeTakeFirstOrThrow()
        created = true
        source = await contactChannelService.linkGenericRecord({
          tenantId: input.tenantId, contactId: contact.id, recordId: input.recordId,
        }, trx as unknown as Transaction<Database>)
        for (const [field, value] of Object.entries(sourceFields)) {
          if (field === 'contacts') {
            for (const [nested, nestedValue] of Object.entries(value as Record<string, unknown>)) {
              await sql`
                INSERT INTO public.contact_field_observation
                  (tenant_id, person_id, source_link_id, field_path, source_type, source_ref,
                   source_version, presence, value_raw, authority, confirmation)
                VALUES (${input.tenantId}::uuid, ${contact.id}::uuid, ${source.id}::uuid,
                  ${`contact.contacts.${nested}`}, 'provider', ${source.sourceRef}, ${source.sourceVersion},
                  ${nestedValue === null ? 'empty' : 'value'}, ${JSON.stringify(nestedValue)}::jsonb,
                  'imported', 'unknown')
                ON CONFLICT (tenant_id, person_id, field_path, source_type, source_ref, source_version)
                DO NOTHING
              `.execute(trx)
            }
          } else {
            await sql`
              INSERT INTO public.contact_field_observation
                (tenant_id, person_id, source_link_id, field_path, source_type, source_ref,
                 source_version, presence, value_raw, authority, confirmation)
              VALUES (${input.tenantId}::uuid, ${contact.id}::uuid, ${source.id}::uuid,
                ${`contact.${field}`}, 'provider', ${source.sourceRef}, ${source.sourceVersion},
                ${value === null ? 'empty' : 'value'}, ${JSON.stringify(value)}::jsonb,
                'imported', 'unknown')
              ON CONFLICT (tenant_id, person_id, field_path, source_type, source_ref, source_version)
              DO NOTHING
            `.execute(trx)
          }
        }
        updatedFields = Object.keys(sourceFields).map((field) => `contact.${field}`)
      }

      await contactChannelService.observeGenericRecordChannels({
        tenantId: input.tenantId,
        contactId: contact.id,
        recordId: input.recordId,
        fields: input.channelFields ?? [],
      }, trx as unknown as Transaction<Database>)

      const context = resolveMutationContext(input.tenantId, input.actorContext)
      await auditLogService.logMutation(trx as unknown as AuditDbExecutor, context, {
        action: created ? 'create' : 'update',
        entityType: 'contact',
        entityId: contact.id,
        revisions: [{
          tableName: 'contact',
          recordPk: contact.id,
          op: created ? 'I' : 'U',
          ...(created ? {} : { before: beforeContact as unknown as Record<string, unknown> }),
          after: contact as unknown as Record<string, unknown>,
        }],
      })
      return { contact, created, updatedFields, conflicts }
    })

    void getKnowledgeJobService().enqueueEntityRefresh({
      tenantId: result.contact.tenant_id,
      entityType: 'contact',
      entityId: result.contact.id,
      source: 'contact_service.generic_connector_import',
    }).catch((error) => console.error('[KnowledgeJobService] Failed to enqueue generic connector import refresh', error))
    void preparedObjectRegistrationService.registerContactById(result.contact.tenant_id, result.contact.id)
    return result
  }

  /** Only the evidence-validating mail writer can admit candidates to this transaction. */
  async fillMissingFields(input: {
    tenantId: string
    contactId: string
    actorContext: RequestActorContext
    candidates: ContactMailFieldCandidate[]
  }, executor?: Transaction<Database>): Promise<Omit<ContactMailEnrichmentResult, 'examinedMailIds'>> {
    const principalId = input.actorContext.principalUserId ??
      (input.actorContext.actorType === 'user' ? input.actorContext.actorId : null)
    if (!executor || !principalId || input.actorContext.tenantId && input.actorContext.tenantId !== input.tenantId)
      throw new OperationError('Contact enrichment requires an admitted source transaction', 'FORBIDDEN', 403)
    for (const candidate of input.candidates)
      assertContactMailCandidateAuthorized(candidate, executor, input.tenantId, input.contactId, principalId)
    const candidates = input.candidates.map(candidate => ContactMailFieldCandidateSchema.parse(candidate))
    const access = await new TenantAccessService({ db: executor as never }).resolveTenantContextFresh({
      userId: principalId, requestedTenantId: input.tenantId,
    })
    if (access.tenantId !== input.tenantId || !['admin', 'user'].includes(access.tenantRole ?? ''))
      throw new OperationError('Your role cannot change contacts', 'FORBIDDEN', 403)
    const trx = executor
    const lock = await sql<{ id: string }>`SELECT p.id FROM contact p
      WHERE p.tenant_id=${input.tenantId}::uuid AND p.id=${input.contactId}::uuid
        AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM contact_merge_redirect redirect
          WHERE redirect.tenant_id=p.tenant_id AND redirect.source_id=p.id)
        AND ${connectorContactAiVisibilityPredicate({tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id'})}
        AND NOT EXISTS (SELECT 1 FROM object_ref r WHERE r.tenant_id=p.tenant_id
          AND r.object_type='contact' AND r.object_id=p.id AND (r.deleted_at IS NOT NULL OR r.no_ai_usage))
      FOR UPDATE OF p`.execute(trx)
    if (!lock.rows[0]) throw new OperationError('Contact unavailable', 'NOT_FOUND', 404)
    const result: Omit<ContactMailEnrichmentResult, 'examinedMailIds'> = {contactId: input.contactId, filled: [], skipped: []}
    // Company first allows an independently evidenced role to use its canonical employer link.
    for (const candidate of [...candidates].sort((a, b) => Number(b.field === 'company') - Number(a.field === 'company'))) {
      const reject = (reason: string) => result.skipped.push({field: candidate.field, reason})
      if (contactMailFieldEmpty(candidate.value)) { reject('invalid_value'); continue }
      if (result.filled.some(item => item.field === candidate.field)) { reject('already_filled'); continue }
      if (candidates.some(other => other.field === candidate.field && other.value !== candidate.value)) {
        reject('conflicting_evidence'); continue
      }
      const person = await trx.selectFrom('contact').selectAll().where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.contactId).executeTakeFirstOrThrow()
      const contacts = person.contacts ?? {}
      const companies = await trx.selectFrom('contact_company').selectAll().where('tenant_id', '=', input.tenantId)
        .where('contact_id', '=', input.contactId).where('is_current', '=', true)
        .where('ended_at', 'is', null).forUpdate().execute()
      const primary = companies.filter(row => row.is_primary)
      const eventId = crypto.randomUUID()
      let target: ContactMailEnrichmentAudit['target']
      const placeholders: NonNullable<ContactMailEnrichmentAudit['placeholders']> = []
      const revisions: Parameters<typeof auditLogService.logMutation>[2]['revisions'] = []
      const channelWriter = new ContactChannelWriter(trx)
      const channelContext = { tenantId: input.tenantId, principalId, actor: input.actorContext,
        observationOrigin: {sourceRef: `sara:contact_enrichment:${eventId}`, authority: 'unknown' as const,
          confirmation: 'unknown' as const} }
      if (candidate.field === 'formality') {
        if (!contactMailFieldEmpty(person.formality)) { reject('field_has_value'); continue }
        await sql`UPDATE contact SET formality=${candidate.value}, updated_at=now()
          WHERE tenant_id=${input.tenantId}::uuid AND id=${input.contactId}::uuid`.execute(trx)
        target = {kind: 'formality', before: person.formality, after: candidate.value}
      } else if (candidate.field === 'phone' || candidate.field === 'address') {
        const keys = candidate.field === 'phone' ? ['phone', 'phones', 'mobile'] :
          ['address', 'addresses', 'line_1', 'line_2', 'locality', 'region', 'postal_code', 'country_code']
        const table = candidate.field === 'phone' ? sql`contact_channel_link` : sql`contact_postal_address`
        const current = await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM ${table} r
          WHERE tenant_id=${input.tenantId}::uuid AND person_id=${input.contactId}::uuid
            AND valid_to IS NULL ${candidate.field === 'phone' ? sql`AND type='phone'` : sql``}
          ORDER BY created_at, id FOR UPDATE`.execute(trx)
        const addressParts = ['line_1', 'line_2', 'locality', 'region', 'postal_code', 'country_code']
        if (keys.some(key => !contactMailChannelEmpty(contacts[key])) || current.rows.some(({state}) =>
          !contactMailFieldEmpty(state.value_raw) || candidate.field === 'address' &&
            addressParts.some(key => !contactMailFieldEmpty(state[key])))) {
          reject('field_has_value'); continue
        }
        // Keep backfill from adopting unknown legacy text while the canonical placeholders end.
        const cleanContacts = {...contacts}
        for (const key of keys) delete cleanContacts[key]
        if (Object.keys(contacts).some(key => keys.includes(key)))
          await trx.updateTable('contact').set({contacts: cleanContacts, updated_at: new Date()})
            .where('tenant_id', '=', input.tenantId).where('id', '=', input.contactId).execute()
        // End only empty/unknown canonical placeholders; each original row remains in history.
        for (const {state} of current.rows) {
          const version = await trx.selectFrom('contact').select('record_version')
            .where('tenant_id', '=', input.tenantId).where('id', '=', input.contactId).executeTakeFirstOrThrow()
          if (candidate.field === 'phone') await channelWriter.endChannel(channelContext, input.contactId,
            state.id as string, version.record_version)
          else await channelWriter.endAddress(channelContext, input.contactId, state.id as string, version.record_version)
          const ended = await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM ${table} r
            WHERE tenant_id=${input.tenantId}::uuid AND person_id=${input.contactId}::uuid AND id=${state.id as string}::uuid`.execute(trx)
          placeholders.push({before: state, ended: ended.rows[0]!.state})
        }
        // Empty legacy placeholders must not be adopted by backfill as real channels.
        const channelPerson = current.rows.length || Object.keys(contacts).some(key => keys.includes(key))
          ? await trx.updateTable('contact').set({contacts: cleanContacts, updated_at: new Date()})
              .where('tenant_id', '=', input.tenantId).where('id', '=', input.contactId)
              .returningAll().executeTakeFirstOrThrow()
          : person
        const changed = candidate.field === 'phone'
          ? await channelWriter.addChannel(channelContext, input.contactId, {
              type: 'phone', value_raw: candidate.value, expected_version: channelPerson.record_version, primary: true,
            })
          : await channelWriter.addAddress(channelContext, input.contactId, {
              value_raw: candidate.value, expected_version: channelPerson.record_version, primary: true,
            })
        const stored = await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM ${table} r
          WHERE tenant_id=${input.tenantId}::uuid AND person_id=${input.contactId}::uuid AND id=${changed.id}::uuid`.execute(trx)
        target = {kind: candidate.field, id: changed.id!, before: null, after: stored.rows[0]!.state}
      } else if (candidate.field === 'company') {
        if (companies.length || !contactMailFieldEmpty(contacts.organization) ||
            !contactMailFieldEmpty(contacts.company) || !contactMailFieldEmpty(contacts.company_id)) {
          reject('field_has_value'); continue
        }
        const resolved = await resolveChatAtomicUnitSubject(createChatAtomicUnitSubjectResolverDependencies(trx),
          input.tenantId, {kind: 'company', name: candidate.value})
        if (resolved.outcome !== 'resolved' || resolved.subject?.object_type !== 'company') {
          reject('company_unresolved_or_ambiguous'); continue
        }
        const id = crypto.randomUUID()
        const row = await trx.insertInto('contact_company').values({id, tenant_id: input.tenantId,
          contact_id: input.contactId, company_id: resolved.subject.object_id, role_title: null,
          department: null, email: null, phone: null, is_primary: true, is_current: true,
          started_at: null, ended_at: null, created_at: new Date(), updated_at: new Date(),
        }).returningAll().executeTakeFirstOrThrow()
        const stored = await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM contact_company r
          WHERE tenant_id=${input.tenantId}::uuid AND id=${id}::uuid`.execute(trx)
        target = {kind: 'company', id, before: null, after: stored.rows[0]!.state}
        revisions.push({tableName: 'contact_company', recordPk: id, op: 'I', after: row})
        await sql`UPDATE contact SET updated_at=now() WHERE tenant_id=${input.tenantId}::uuid
          AND id=${input.contactId}::uuid`.execute(trx)
      } else {
        // Protect every existing role, including a secondary employer and legacy JSON.
        if (!contactMailFieldEmpty(contacts.role) || companies.some(row => !contactMailFieldEmpty(row.role_title)) || primary.length > 1) {
          reject('field_has_value'); continue
        }
        let employerConfirmed = false
        const employerEvidence = candidates.filter(other => other.field === 'company' &&
          other.source.mailId === candidate.source.mailId && other.source.sourceHash === candidate.source.sourceHash)
        if (primary[0] && employerEvidence.length === 1) {
          const employer = await resolveChatAtomicUnitSubject(createChatAtomicUnitSubjectResolverDependencies(trx),
            input.tenantId, {kind: 'company', name: employerEvidence[0]!.value})
          employerConfirmed = employer.outcome === 'resolved' && employer.subject?.object_type === 'company' &&
            employer.subject.object_id === primary[0].company_id
        }
        if (primary[0] && employerConfirmed) {
          const row = primary[0]
          const updated = await trx.updateTable('contact_company').set({role_title: candidate.value, updated_at: new Date()})
            .where('tenant_id', '=', input.tenantId).where('id', '=', row.id).returningAll().executeTakeFirstOrThrow()
          target = {kind: 'company_role', id: row.id, before: row.role_title, after: candidate.value}
          revisions.push({tableName: 'contact_company', recordPk: row.id, op: 'U', before: row, after: updated})
          await sql`UPDATE contact SET updated_at=now() WHERE tenant_id=${input.tenantId}::uuid
            AND id=${input.contactId}::uuid`.execute(trx)
        } else {
          await sql`UPDATE contact SET contacts=jsonb_set(COALESCE(contacts,'{}'::jsonb),'{role}',
            ${JSON.stringify(candidate.value)}::jsonb), updated_at=now()
            WHERE tenant_id=${input.tenantId}::uuid AND id=${input.contactId}::uuid`.execute(trx)
          target = {kind: 'legacy_role', before: contacts.role ?? null, beforePresent: Object.hasOwn(contacts, 'role'), after: candidate.value}
        }
      }
      const updated = await trx.selectFrom('contact').selectAll().where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.contactId).executeTakeFirstOrThrow()
      const mirror: ContactMailEnrichmentAudit['mirror'] = {}
      for (const key of new Set([...Object.keys(contacts), ...Object.keys(updated.contacts ?? {})])) {
        if (!sameValue(contacts[key], updated.contacts?.[key])) mirror[key] = {
          beforePresent: Object.hasOwn(contacts, key), before: contacts[key] ?? null,
          afterPresent: Object.hasOwn(updated.contacts ?? {}, key), after: updated.contacts?.[key] ?? null,
        }
      }
      const metadata: ContactMailEnrichmentAudit = {version: 1, eventId, field: candidate.field,
        value: candidate.value, target, mirror, ...(placeholders.length ? {placeholders} : {}), source: {mailId: candidate.source.mailId,
          mailDate: candidate.source.mailDate, objectRefId: candidate.source.objectRefId,
          sourceVersion: candidate.source.sourceVersion, sourceHash: candidate.source.sourceHash}}
      // Metadata exists only on the audit revision, never on the real contact or its fields.
      await auditLogService.logMutation(trx, resolveMutationContext(input.tenantId, {
        ...input.actorContext, traceId: eventId, source: 'sara.contact_mail_enrichment',
      }), {action: 'update', entityType: 'contact', entityId: input.contactId,
        revisions: [...revisions, {tableName: 'contact', recordPk: input.contactId, op: 'U',
          before: person as unknown as Record<string, unknown>,
          after: {...updated, contact_mail_enrichment: metadata}}]})
      const revision = await trx.selectFrom('audit_revisions').select('id').where('tenant_id', '=', input.tenantId)
        .where('table_name', '=', 'contact').where('record_pk', '=', input.contactId)
        .where(sql<boolean>`patch->'contact_mail_enrichment'->>'eventId'=${eventId}`).executeTakeFirstOrThrow()
      result.filled.push({field: candidate.field, value: candidate.value, auditLogId: revision.id})
    }
    return result
  }

  /** Change list activity without changing identity, knowledge or lifecycle. */
  async setActive(
    id: string,
    tenantId: string,
    isActive: boolean,
    actorContext?: RequestActorContext
  ): Promise<{ id: string; is_active: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('contact')
        .select(['id', 'is_active'])
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where(activeContactViewPredicate('contact'))
        .forUpdate()
        .executeTakeFirst()
      if (!existing) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
      if (existing.is_active === isActive) return existing

      const updated = await trx
        .updateTable('contact')
        .set({ is_active: isActive })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', tenantId)
        .returning(['id', 'is_active'])
        .executeTakeFirst()
      if (!updated) throw new OperationError('Contact not found', 'NOT_FOUND', 404)

      await auditLogService.logMutation(trx as unknown as AuditDbExecutor, resolveMutationContext(tenantId, actorContext), {
        action: 'update',
        entityType: 'contact',
        entityId: updated.id,
        revisions: [{
          tableName: 'contact',
          recordPk: updated.id,
          op: 'U',
          before: { is_active: existing.is_active },
          after: { is_active: updated.is_active },
        }],
      })
      return updated
    })
  }

  /**
   * Update person
   */
  async update(
    id: string,
    data: ContactUpdate,
    tenantId: string,
    actorContext?: RequestActorContext
  ): Promise<Selectable<ContactTable>> {
    const person = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('contact')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst()

      if (!existing) {
        throw new OperationError('Person not found', 'NOT_FOUND', 404)
      }
      await this.assertNotInTrash(trx, id, tenantId)

      const context = resolveMutationContext(existing.tenant_id, actorContext)
      // Legacy callers may send partial contact JSON from list rows. Preserve
      // keys they did not explicitly edit, including secondary addresses.
      const nextData =
        data.contacts === undefined
          ? data
          : { ...data, contacts: { ...(existing.contacts ?? {}), ...data.contacts } }
      const person = await trx
        .updateTable('contact')
        .set({
          ...nextData,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .returningAll()
        .executeTakeFirst()

      if (!person) {
        throw new OperationError('Person not found', 'NOT_FOUND', 404)
      }

      await auditLogService.logMutation(trx as unknown as AuditDbExecutor, context, {
        action: 'update',
        entityType: 'contact',
        entityId: person.id,
        revisions: [
          {
            tableName: 'contact',
            recordPk: person.id,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: person as unknown as Record<string, unknown>,
          },
        ],
      })

      return person
    })
    void getKnowledgeJobService()
      .enqueueEntityRefresh({
        tenantId: person.tenant_id,
        entityType: 'contact',
        entityId: person.id,
        source: 'contact_service.update',
      })
      .catch((error) =>
        console.error('[KnowledgeJobService] Failed to enqueue contact update refresh', error)
      )
    void preparedObjectRegistrationService.registerContactById(person.tenant_id, person.id)
    return person
  }

  /** Legacy facade for the canonical contact lifecycle. */
  async delete(
    id: string,
    tenantId: string,
    actorContext?: RequestActorContext,
    expectedVersion?: number
  ): Promise<void> {
    await new ContactLifecycleService(this.db as unknown as Kysely<Database>).softDelete(
      tenantId,
      id,
      resolveMutationContext(tenantId, actorContext),
      expectedVersion
    )
    await getKnowledgeJobService().invalidatePrimaryEntity(tenantId, 'contact', id)
  }

  /**
   * Get people list with pagination and filtering (for People page)
   */
  async getPeopleList(params: {
    tenantId: string
    activity?: ContactActivity
    page?: number
    pageSize?: number
    search?: string
    formality?: 'du' | 'Sie' | 'unknown'
    projectId?: string
    companyId?: string
    introducedById?: string
    tags?: string[]
    sortBy?: 'created_at' | 'updated_at' | 'last_name'
    sortOrder?: 'asc' | 'desc'
  }): Promise<{
    people: Array<Selectable<ContactTable> & { company_id: string | null }>
    total: number
  }> {
    const {
      tenantId,
      activity = 'active',
      page = 1,
      pageSize = 50,
      search,
      formality,
      projectId,
      companyId,
      introducedById,
      tags,
      sortBy = 'created_at',
      sortOrder = 'desc',
    } = params

    let query = this.db
      .selectFrom('contact as c')
      .selectAll('c')
      .select(sql<boolean>`not c.is_active and exists (
        select 1 from object_ref r where r.tenant_id = c.tenant_id
          and r.object_type = 'contact' and r.object_id = c.id and r.source_kind = 'agent_created'
      )`.as('is_internal'))
      .select(
        sql<string | null>`(
          select cc.company_id
          from contact_company cc
          where cc.contact_id = c.id
            and cc.tenant_id = c.tenant_id
            and cc.is_current = true
          order by cc.is_primary desc, cc.created_at desc
          limit 1
        )`.as('company_id')
      )
      .where('c.tenant_id', '=', tenantId)
      .where(activeContactViewPredicate('c'))
      .where(contactActivityPredicate(activity, 'c'))

    // Search by name or email (email is now in contacts JSONB)
    if (search) {
      query = query.where((eb) =>
        eb.or([
          eb('c.first_name', 'ilike', `%${search}%`),
          eb('c.last_name', 'ilike', `%${search}%`),
          // Search email in contacts JSONB
          sql<boolean>`c.contacts->>'email' ILIKE ${`%${search}%`}`,
        ])
      )
    }

    // Filter by formality
    if (formality) {
      query = query.where('c.formality', '=', formality)
    }

    if (companyId) {
      query = query.where(
        sql<boolean>`exists (
          select 1 from contact_company cc
          where cc.contact_id = c.id
            and cc.tenant_id = ${tenantId}
            and cc.company_id = ${companyId}
            and cc.is_current = true
        )`
      )
    }

    if (projectId) {
      query = query.where(
        sql<boolean>`exists (
          select 1
          from initiative_stakeholder stakeholder
          join initiative i on i.id = stakeholder.initiative_id
          where stakeholder.person_id = c.id
            and stakeholder.initiative_id = ${projectId}
            and i.tenant_id = ${tenantId}
            and i.archived_at is null
        )`
      )
    }

    if (introducedById) {
      query = query.where(
        sql<boolean>`exists (
          select 1 from contact_relation relation
          where relation.contact_id = c.id
            and relation.related_contact_id = ${introducedById}
            and relation.tenant_id = ${tenantId}
            and relation.type = 'introduced_by'
        )`
      )
    }

    // A contact must contain every requested tag, regardless of tag group.
    if (tags && tags.length > 0) {
      for (const tag of tags) {
        query = query.where(
          sql<boolean>`jsonb_path_query_array(coalesce(c.tags, '{}'::jsonb), '$.*[*]') ? ${tag}`
        )
      }
    }

    // Get total count (create a separate query for counting)
    let countQuery = this.db
      .selectFrom('contact as c')
      .where('c.tenant_id', '=', tenantId)
      .where(activeContactViewPredicate('c'))
      .where(contactActivityPredicate(activity, 'c'))

    if (search) {
      countQuery = countQuery.where((eb) =>
        eb.or([
          eb('c.first_name', 'ilike', `%${search}%`),
          eb('c.last_name', 'ilike', `%${search}%`),
          sql<boolean>`c.contacts->>'email' ILIKE ${`%${search}%`}`,
        ])
      )
    }

    if (formality) {
      countQuery = countQuery.where('c.formality', '=', formality)
    }

    if (companyId) {
      countQuery = countQuery.where(
        sql<boolean>`exists (
          select 1 from contact_company cc
          where cc.contact_id = c.id
            and cc.tenant_id = ${tenantId}
            and cc.company_id = ${companyId}
            and cc.is_current = true
        )`
      )
    }

    if (projectId) {
      countQuery = countQuery.where(
        sql<boolean>`exists (
          select 1
          from initiative_stakeholder stakeholder
          join initiative i on i.id = stakeholder.initiative_id
          where stakeholder.person_id = c.id
            and stakeholder.initiative_id = ${projectId}
            and i.tenant_id = ${tenantId}
            and i.archived_at is null
        )`
      )
    }

    if (introducedById) {
      countQuery = countQuery.where(
        sql<boolean>`exists (
          select 1 from contact_relation relation
          where relation.contact_id = c.id
            and relation.related_contact_id = ${introducedById}
            and relation.tenant_id = ${tenantId}
            and relation.type = 'introduced_by'
        )`
      )
    }

    if (tags && tags.length > 0) {
      for (const tag of tags) {
        countQuery = countQuery.where(
          sql<boolean>`jsonb_path_query_array(coalesce(c.tags, '{}'::jsonb), '$.*[*]') ? ${tag}`
        )
      }
    }

    const countResult = await countQuery
      .select((eb) => eb.fn.count('c.id').as('count'))
      .executeTakeFirst()
    const total = Number(countResult?.count || 0)

    // Get paginated results
    const people = await query
      .orderBy(`c.${sortBy}`, sortOrder)
      .orderBy('c.id', sortOrder)
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .execute()

    return { people, total }
  }

  async findByEmails(tenantId: string, emails: string[]): Promise<Selectable<ContactTable>[]> {
    const normalizedTargetEmails = new Set(
      emails
        .map((value) => normalizeEmail(value))
        .filter((value): value is string => Boolean(value))
    )
    if (normalizedTargetEmails.size === 0) return []

    const people = await this.db
      .selectFrom('contact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where(activeContactPredicate('contact'))
      .where(contactMayHaveAddress('contact', [...normalizedTargetEmails]))
      .execute()

    return people.filter((person) => {
      const personEmails = dedupeLabeledEmails([
        ...(normalizeEmail(person.contacts?.email)
          ? [{ label: 'Primary', value: normalizeEmail(person.contacts?.email)! }]
          : []),
        ...extractLabeledEmails(person.contacts?.emails, 'Secondary'),
      ]).map((entry) => entry.value)

      return personEmails.some((email) => normalizedTargetEmails.has(email))
    })
  }

  async getTagFilterOptions(params: {
    tenantId: string
    activity?: ContactActivity
    search?: string
    limit: number
  }): Promise<{ tags: Array<{ value: string; count: number }>; total: number }> {
    const searchPattern = `%${params.search?.trim() || ''}%`
    const [rows, totalResult] = await Promise.all([
      sql<{ value: string; count: string }>`
        select tag.value, count(*)::text as count
        from contact c
        cross join lateral jsonb_each(coalesce(c.tags, '{}'::jsonb)) tag_group
        cross join lateral jsonb_array_elements_text(
          case
            when jsonb_typeof(tag_group.value) = 'array' then tag_group.value
            else '[]'::jsonb
          end
        ) tag(value)
        where c.tenant_id = ${params.tenantId}
          and ${activeContactViewPredicate('c')}
          and ${contactActivityPredicate(params.activity, 'c')}
          and tag.value ilike ${searchPattern}
        group by tag.value
        order by count(*) desc, tag.value asc
        limit ${params.limit}
      `.execute(this.db),
      sql<{ count: string }>`
        select count(distinct tag.value)::text as count
        from contact c
        cross join lateral jsonb_each(coalesce(c.tags, '{}'::jsonb)) tag_group
        cross join lateral jsonb_array_elements_text(
          case
            when jsonb_typeof(tag_group.value) = 'array' then tag_group.value
            else '[]'::jsonb
          end
        ) tag(value)
        where c.tenant_id = ${params.tenantId}
          and ${activeContactViewPredicate('c')}
          and ${contactActivityPredicate(params.activity, 'c')}
          and tag.value ilike ${searchPattern}
      `.execute(this.db),
    ])
    return {
      tags: rows.rows.map((row) => ({ value: row.value, count: Number(row.count) })),
      total: Number(totalResult.rows[0]?.count ?? 0),
    }
  }

  /**
   * Inbound and outbound email counts for a whole page of contacts, in two queries.
   *
   * Matching is byte-for-byte the per-contact rule it replaces:
   * - inbound  = `email_message.from_email_norm` equals one of the contact's normalized addresses
   * - outbound = the contact appears in `to/cc/bcc_emails_norm` or in the `email` field of
   *   `to/cc/bcc_addrs`, compared case-insensitively via `lower()`
   *
   * A message that matches several of a contact's addresses, or the same address in several
   * recipient fields, is still counted once (`count(distinct m.id)`) — the replaced shape used a
   * single `exists ... or ...` predicate per message and therefore also counted it once.
   *
   * Contacts with no address are not sent to the database at all and are simply absent from the
   * returned maps; callers must read a missing key as zero.
   */

  /**
   * Get people list with enriched data for People table view
   * Includes latest snapshot, last interaction, last bot decision, and email counts
   */
  async getPeopleListEnriched(params: {
    tenantId: string
    userId?: string
    activity?: ContactActivity
    page?: number
    pageSize?: number
    search?: string
    formality?: 'du' | 'Sie' | 'unknown'
    projectId?: string
    companyId?: string
    introducedById?: string
    tags?: string[]
    sortBy?: 'created_at' | 'updated_at' | 'last_name'
    sortOrder?: 'asc' | 'desc'
  }): Promise<{
    people: Array<
      Selectable<ContactTable> & {
        latest_snapshot?: { summary: string | null; next_action: string | null } | null
        last_interaction?: { timestamp: Date; channel: string } | null
        last_bot_decision?: { status: string; type: string } | null
        email_count_in?: number | null
        email_count_out?: number | null
      }
    >
    total: number
  }> {
    // Get basic people list first
    const { people, total } = await this.getPeopleList(params)
    const interactionPersonColumn = await this.resolveContactOrPersonColumn('interaction')
    const aiProposalPersonColumn = await this.resolveContactOrPersonColumn('ai_proposal')

    // Email counts are resolved for the whole page in two queries instead of two per contact.
    // The per-contact shape scanned `email_message` once per contact and multiplied a ~2.9 s
    // recipient expansion by the page size; the batched shape pays it once.
    const emailCounts = await emailMessageRepository.countPageEmailsByContact(
      params.tenantId,
      people.map((person) => ({
        contactId: person.id,
        emails: uniqueStrings([
          normalizeEmail((person.contacts as Record<string, unknown> | null | undefined)?.email),
          ...extractLabeledEmails(
            (person.contacts as Record<string, unknown> | null | undefined)?.emails
          ).map((entry) => entry.value),
        ]).map((value) => value.toLowerCase()),
      }))
    )

    // Enrich each person with additional data
    const enrichedPeople = await Promise.all(
      people.map(async (person) => {
        // Get latest snapshot
        const latestSnapshot = await this.db
          .selectFrom('contact_snapshot')
          .select(['summary', 'next_action'])
          .where('contact_id', '=', person.id)
          .where('tenant_id', '=', params.tenantId)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()

        // Get last interaction
        const lastInteraction = await this.db
          .selectFrom('interaction')
          .select([sql<Date>`coalesce(timestamp_start, created_at)`.as('timestamp'), 'channel'])
          .where(interactionPersonColumn || 'person_id', '=', person.id)
          .where('tenant_id', '=', params.tenantId)
          .orderBy('timestamp_start', 'desc')
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()

        // Get last bot decision from ai_proposal
        const lastProposal = await this.db
          .selectFrom('ai_proposal')
          .select(['status', 'type'])
          .where(aiProposalPersonColumn || 'person_id', '=', person.id)
          .where(proposalSourceAccess(params.userId))
          .where('tenant_id', '=', params.tenantId)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()

        return {
          ...person,
          latest_snapshot: latestSnapshot || null,
          last_interaction: lastInteraction || null,
          last_bot_decision: lastProposal
            ? {
                status: lastProposal.status,
                type: lastProposal.type,
              }
            : null,
          email_count_in: emailCounts.inbound.get(person.id) ?? 0,
          email_count_out: emailCounts.outbound.get(person.id) ?? 0,
        }
      })
    )

    return { people: enrichedPeople, total }
  }

  /**
   * Get person with full details (for detail view)
   */
  async getContactWithDetails(id: string, tenantId: string) {
    // The legacy detail presents an active person; a trashed or merged-away contact is not one.
    const person = await this.db
      .selectFrom('contact')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where(activeContactViewPredicate('contact'))
      .executeTakeFirst()

    if (!person) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    // Get person's companies
    const companies = await this.db
      .selectFrom('contact_company')
      .innerJoin('company', 'company.id', 'contact_company.company_id')
      .select([
        'company.id',
        'company.name',
        'contact_company.role_title',
        'contact_company.department',
        'contact_company.is_primary',
        'contact_company.started_at',
      ])
      .where('contact_company.contact_id', '=', id)
      .where('contact_company.tenant_id', '=', tenantId)
      .execute()

    // Transform results to rename role_title to role
    const transformedCompanies = companies.map((pc: any) => ({
      id: pc.id,
      name: pc.name,
      role: pc.role_title,
      department: pc.department,
      is_primary: pc.is_primary,
      started_at: pc.started_at,
    }))

    // Get person's legacy projects
    const projects = await this.db
      .selectFrom('contact_project')
      .innerJoin('project', 'project.id', 'contact_project.project_id')
      .select(['project.id', 'project.name', 'contact_project.role', 'contact_project.involvement'])
      .where('contact_project.contact_id', '=', id)
      .where('contact_project.tenant_id', '=', tenantId)
      .execute()

    // Get person's hat memberships.
    let hats: Array<{
      id: string
      name: string
      description: string | null
      icon: string
      color: string
      role_in_context: string | null
    }> = []
    try {
      hats = await this.db
        .selectFrom('contact_hats')
        .innerJoin('hats', 'hats.id', 'contact_hats.hat_id')
        .select([
          'hats.id',
          'hats.name',
          'hats.description',
          'hats.icon',
          'hats.color',
          'contact_hats.role_in_context',
        ])
        .where('contact_hats.contact_id', '=', id)
        .where('hats.tenant_id', '=', tenantId)
        .orderBy('hats.name', 'asc')
        .execute()
    } catch (error: any) {
      if (error?.code !== '42P01') {
        throw error
      }
      hats = []
    }

    // Get person's initiatives (V2 canonical relation via initiative_stakeholder).
    let initiatives: Array<{
      id: string
      hat_id: string
      name: string
      status: string
      type: string
      role: string | null
      influence: number | null
      note: string | null
    }> = []
    try {
      initiatives = await this.db
        .selectFrom('initiative_stakeholder as s')
        .innerJoin('initiative as i', 'i.id', 's.initiative_id')
        .select([
          'i.id',
          'i.hat_id',
          'i.name',
          'i.status',
          'i.type',
          's.role',
          's.influence',
          's.note',
        ])
        .where('i.tenant_id', '=', tenantId)
        .where('s.person_id', '=', id)
        .where('i.archived_at', 'is', null)
        .orderBy('i.updated_at', 'desc')
        .execute()
    } catch (error: any) {
      if (error?.code !== '42P01') {
        throw error
      }
      initiatives = []
    }

    // Resolve linked external contact data for imported integration contacts.
    let externalContact: Record<string, unknown> | null = null
    try {
      const metadata = (person.metadata || {}) as Record<string, any>
      const externalContactId = metadata?.integration_import?.external_contact_id

      if (typeof externalContactId === 'string' && externalContactId.length > 0) {
        const external = await this.db
          .selectFrom('external_contact')
          .select([
            'id',
            'source_provider',
            'source_account_id',
            'source_object_id',
            'display_name',
            'given_name',
            'family_name',
            'org_name',
            'job_title',
            'emails',
            'phones',
            'addresses',
            'updated_at',
            'ingested_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', externalContactId)
          .executeTakeFirst()

        if (external) {
          externalContact = {
            ...external,
            source_provider: String(external.source_provider || ''),
            updated_at:
              external.updated_at instanceof Date
                ? external.updated_at.toISOString()
                : external.updated_at,
            ingested_at:
              external.ingested_at instanceof Date
                ? external.ingested_at.toISOString()
                : external.ingested_at,
          }
        }
      }
    } catch (error: any) {
      // Table might not exist yet in some environments.
      if (error.code !== '42P01') {
        throw error
      }
    }

    // Return in the format expected by the route schema
    return {
      person: {
        id: person.id,
        tenant_id: person.tenant_id,
        title_before: person.title_before ?? null,
        first_name: person.first_name,
        last_name: person.last_name,
        title_after: person.title_after ?? null,
        nickname: person.nickname ?? null,
        avatar_url: person.avatar_url ?? null,
        email: person.contacts?.email || null,
        phone: person.contacts?.phone || null,
        linkedin_url: person.linkedin_url,
        role: person.contacts?.role || null,
        formality: person.formality || 'unknown',
        preferred_language: person.preferred_language,
        gender: person.gender,
        contacts: person.contacts,
        tags: person.tags,
        notes: person.notes,
        metadata: person.metadata,
        record_version: person.record_version,
        created_at: person.created_at,
        updated_at: person.updated_at,
        external_contact: externalContact,
      },
      companies: transformedCompanies,
      projects,
      hats,
      initiatives,
    }
  }

  /**
   * Get person interactions with thread grouping
   */
  async getContactInteractions(
    personId: string,
    tenantId: string,
    params: { limit?: number; offset?: number } = {}
  ) {
    const { limit = 50, offset = 0 } = params

    let interactions: any[] = []
    let participants: any[] = []

    const readViaParticipants = async (participantColumn: 'contact_id' | 'person_id') => {
      interactions = await this.db
        .selectFrom('interaction')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where((eb) => {
          const subquery = eb
            .selectFrom('interaction_participant')
            .select('interaction_id')
            .where(participantColumn as any, '=', personId)
          return eb('id', 'in', subquery)
        })
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset)
        .execute()

      const interactionIds = interactions.map((i) => i.id)
      participants =
        interactionIds.length > 0
          ? await this.db
              .selectFrom('interaction_participant')
              .selectAll()
              .where('interaction_id', 'in', interactionIds)
              .execute()
          : []
    }

    const readDirect = async (interactionColumn: 'contact_id' | 'person_id') => {
      interactions = await this.db
        .selectFrom('interaction')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where(interactionColumn as any, '=', personId)
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset)
        .execute()
      participants = []
    }

    const participantColumn = await this.resolveContactOrPersonColumn('interaction_participant')
    if (participantColumn) {
      await readViaParticipants(participantColumn)
      if (interactions.length === 0 && participantColumn === 'contact_id') {
        const hasLegacyParticipantColumn = await this.hasColumn(
          'interaction_participant',
          'person_id'
        )
        if (hasLegacyParticipantColumn) {
          await readViaParticipants('person_id')
        }
      }
    }

    if (interactions.length === 0) {
      const interactionColumn = await this.resolveContactOrPersonColumn('interaction')
      if (interactionColumn) {
        await readDirect(interactionColumn)
        if (interactions.length === 0 && interactionColumn === 'contact_id') {
          const hasLegacyInteractionColumn = await this.hasColumn('interaction', 'person_id')
          if (hasLegacyInteractionColumn) {
            await readDirect('person_id')
          }
        }
      }
    }

    // Group by interaction
    const interactionsWithParticipants = interactions.map((interaction) => ({
      ...interaction,
      participants: participants.filter((p) => p.interaction_id === interaction.id),
    }))

    return interactionsWithParticipants
  }

  async getContactCommunicationIntelligence(
    personId: string,
    tenantId: string,
    params: {
      recentMessagesLimit?: number
      threadLimit?: number
      workstreamLimit?: number
      cohortLimit?: number
      graphEdgeLimit?: number
      selectedEmails?: string[]
      dateFrom?: string | null
      dateTo?: string | null
    } = {}
  ) {
    const {
      recentMessagesLimit = 12,
      threadLimit = 8,
      workstreamLimit = 8,
      cohortLimit = 6,
      graphEdgeLimit = 8,
      selectedEmails = [],
      dateFrom = null,
      dateTo = null,
    } = params

    const person = await this.db
      .selectFrom('contact')
      .select([
        'id',
        'title_before',
        'first_name',
        'last_name',
        'title_after',
        'contacts',
        'preferred_language',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', personId)
      .executeTakeFirst()

    if (!person) return null

    const allContactEmails = dedupeLabeledEmails([
      ...(normalizeEmail(person.contacts?.email)
        ? [{ label: 'Primary', value: normalizeEmail(person.contacts?.email)! }]
        : []),
      ...extractLabeledEmails(person.contacts?.emails, 'Secondary'),
    ]).map((row) => row.value)

    const selectedEmailSet = new Set(
      selectedEmails
        .map((value) => normalizeEmail(value))
        .filter((value): value is string => Boolean(value && allContactEmails.includes(value)))
    )
    const contactEmails =
      selectedEmailSet.size > 0
        ? allContactEmails.filter((email) => selectedEmailSet.has(email))
        : allContactEmails

    const inDateRange = (columnSql: any) => {
      const clauses: any[] = []
      if (dateFrom) clauses.push(sql<boolean>`${columnSql} >= ${new Date(dateFrom)}`)
      if (dateTo) clauses.push(sql<boolean>`${columnSql} <= ${new Date(dateTo)}`)
      if (clauses.length === 0) return sql<boolean>`true`
      if (clauses.length === 1) return clauses[0]
      return sql<boolean>`(${sql.join(clauses, sql` and `)})`
    }

    const jsonArrayContainsValue = (column: string, value: string) =>
      sql<boolean>`coalesce(${sql.ref(column)}, '[]'::jsonb) @> ${JSON.stringify([value])}::jsonb`

    const jsonArrayOverlapsValues = (column: string, values: string[]) =>
      sql<boolean>`exists (
        select 1
        from jsonb_array_elements_text(coalesce(${sql.ref(column)}, '[]'::jsonb)) as elem(value)
        where elem.value in (${sql.join(values.map((value) => sql`${value}`))})
      )`

    const participantRows = await this.db
      .selectFrom('thread_participant as tp')
      .innerJoin('email_thread as et', 'et.id', 'tp.thread_id')
      .select(['tp.thread_id', 'tp.email_norm', 'tp.contact_id'])
      .where('et.tenant_id', '=', tenantId)
      .where('et.deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([eb('tp.contact_id', '=', personId), participantNamesItsContact('tp')]),
          ...(contactEmails.length > 0 ? [eb('tp.email_norm', 'in', contactEmails)] : []),
        ])
      )
      .execute()

    let relatedThreadIds = uniqueStrings(participantRows.map((row) => row.thread_id))
    if (contactEmails.length > 0 && (dateFrom || dateTo)) {
      const filteredThreadRows = await emailMessageRepository.readContactMailThreadIds({ tenantId }, { contactEmails, dateFrom, dateTo })
      const allowedThreadIds = new Set(
        filteredThreadRows
          .map((row) => row.thread_id)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      )
      relatedThreadIds = relatedThreadIds.filter((id) => allowedThreadIds.has(id))
    }
    const workstreamWhere = (eb: any) =>
      eb.or([
        jsonArrayContainsValue('participant_ids', personId),
        ...(relatedThreadIds.length > 0
          ? [jsonArrayOverlapsValues('thread_ids', relatedThreadIds)]
          : []),
      ])
    const cohortWhere = (eb: any) =>
      eb.or([
        jsonArrayContainsValue('contact_ids', personId),
        ...(relatedThreadIds.length > 0
          ? [jsonArrayOverlapsValues('thread_ids', relatedThreadIds)]
          : []),
      ])
    const graphWhere = (eb: any) =>
      eb.or([
        eb.and([eb('node_a_type', '=', 'contact'), eb('node_a_id', '=', personId)]),
        eb.and([eb('node_b_type', '=', 'contact'), eb('node_b_id', '=', personId)]),
        ...(contactEmails.length > 0
          ? [
              eb.and([eb('node_a_type', '=', 'email'), eb('node_a_id', 'in', contactEmails)]),
              eb.and([eb('node_b_type', '=', 'email'), eb('node_b_id', 'in', contactEmails)]),
            ]
          : []),
      ])

    const relatedThreads =
      relatedThreadIds.length > 0
        ? await this.db
            .selectFrom('email_thread')
            .select([
              'id',
              'subject_canonical',
              'ai_summary',
              'thread_kind',
              'waiting_on',
              'thread_state',
              'participant_count',
              'message_count',
              'inbound_count',
              'outbound_count',
              'last_message_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('deleted_at', 'is', null)
            .where('id', 'in', relatedThreadIds)
            .orderBy('last_message_at', 'desc')
            .execute()
        : []

    const relatedThreadMap = new Map(relatedThreads.map((row) => [row.id, row]))
    const conversationThreads = relatedThreads.filter((row) => row.thread_kind === 'multi_message')

    const [emailsFromRow, emailsToRow] =
      contactEmails.length > 0
        ? await Promise.all([
            emailMessageRepository.countContactMail({ tenantId }, { contactEmails, dateFrom, dateTo, direction: 'from' }),
            emailMessageRepository.countContactMail({ tenantId }, { contactEmails, dateFrom, dateTo, direction: 'to' }),
          ])
        : [{ count: '0' }, { count: '0' }]

    const recentMessagesBase =
      contactEmails.length > 0
        ? (await emailMessageRepository.readContactRecentMailPage({ tenantId }, { contactEmails, dateFrom, dateTo, limit: recentMessagesLimit })).rows
        : relatedThreadIds.length > 0
          ? (await emailMessageRepository.readContactRecentMailPage({ tenantId }, { threadIds: relatedThreadIds, limit: recentMessagesLimit })).rows
          : []

    const [
      workstreamCountRow,
      cohortCountRow,
      graphEdgeCountRow,
      workstreams,
      cohorts,
      graphEdges,
    ] = await Promise.all([
      this.db
        .selectFrom('communication_workstream')
        .select(({ fn }) => fn.count<string>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .where(workstreamWhere)
        .executeTakeFirst(),
      this.db
        .selectFrom('communication_cohort')
        .select(({ fn }) => fn.count<string>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .where(cohortWhere)
        .executeTakeFirst(),
      this.db
        .selectFrom('participant_graph_edge')
        .select(({ fn }) => fn.count<string>('id').as('count'))
        .where('tenant_id', '=', tenantId)
        .where(graphWhere)
        .executeTakeFirst(),
      this.db
        .selectFrom('communication_workstream')
        .select([
          'id',
          'title',
          'purpose_label',
          'business_stage',
          'stage_confidence',
          'active_state',
          'waiting_on',
          'thread_count',
          'message_count',
          'last_activity_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where(workstreamWhere)
        .orderBy('last_activity_at', 'desc')
        .limit(workstreamLimit)
        .execute(),
      this.db
        .selectFrom('communication_cohort')
        .select([
          'id',
          'cohort_type',
          'relationship_strength',
          'dominant_topics',
          'dominant_business_stage',
          'thread_count',
          'message_count',
          'last_seen_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where(cohortWhere)
        .orderBy('last_seen_at', 'desc')
        .limit(cohortLimit)
        .execute(),
      this.db
        .selectFrom('participant_graph_edge')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where(graphWhere)
        .where(inDateRange(sql`coalesce(last_interaction_at, updated_at, created_at)`))
        .orderBy('relationship_strength_score', 'desc')
        .orderBy('last_interaction_at', 'desc')
        .limit(graphEdgeLimit)
        .execute(),
    ])

    const connectedContactIds = uniqueStrings(
      graphEdges.flatMap((edge) => {
        const ids: string[] = []
        if (edge.node_a_type === 'contact' && edge.node_a_id !== personId) ids.push(edge.node_a_id)
        if (edge.node_b_type === 'contact' && edge.node_b_id !== personId) ids.push(edge.node_b_id)
        return ids
      })
    )

    const connectedContacts =
      connectedContactIds.length > 0
        ? await this.db
            .selectFrom('contact')
            .select(['id', 'title_before', 'first_name', 'last_name', 'title_after'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', connectedContactIds)
            .execute()
        : []

    const connectedContactMap = new Map(
      connectedContacts.map((row) => [row.id, formatContactDisplayName(row) || row.id])
    )
    const topThreads = conversationThreads.slice(0, threadLimit)
    const directEmailSet = new Set(contactEmails)
    const graphEmailIds = uniqueStrings(
      graphEdges.flatMap((edge) => {
        const ids: string[] = []
        if (edge.node_a_type === 'email' && !directEmailSet.has(edge.node_a_id))
          ids.push(edge.node_a_id)
        if (edge.node_b_type === 'email' && !directEmailSet.has(edge.node_b_id))
          ids.push(edge.node_b_id)
        return ids
      })
    )
    const graphEmailPatterns = graphEmailIds.map((email) => `%${email}%`)
    const graphEmailContacts =
      graphEmailPatterns.length > 0
        ? await this.db
            .selectFrom('contact')
            .select(['id', 'title_before', 'first_name', 'last_name', 'title_after', 'contacts'])
            .where('tenant_id', '=', tenantId)
            .where(
              sql<boolean>`(${sql.join(
                graphEmailPatterns.map(
                  (pattern) => sql`CAST(coalesce(contacts, '{}'::jsonb) AS TEXT) ILIKE ${pattern}`
                ),
                sql` or `
              )})`
            )
            .execute()
        : []
    const graphEmailContactMap = new Map<string, { id: string; name: string }>()
    for (const row of graphEmailContacts) {
      const rowEmails = dedupeLabeledEmails([
        ...(normalizeEmail(row.contacts?.email)
          ? [{ label: 'Primary', value: normalizeEmail(row.contacts?.email)! }]
          : []),
        ...extractLabeledEmails(row.contacts?.emails, 'Secondary'),
      ]).map((entry) => entry.value)
      for (const email of rowEmails) {
        if (!graphEmailIds.includes(email)) continue
        graphEmailContactMap.set(email, {
          id: row.id,
          name: formatContactDisplayName(row) || email,
        })
      }
    }
    const graphDomains = uniqueStrings(
      graphEmailIds
        .map((email) => email.split('@')[1]?.trim().toLowerCase() || null)
        .filter((value): value is string => Boolean(value))
    )
    const graphCompanies =
      graphDomains.length > 0
        ? await this.db
            .selectFrom('company')
            .select(['id', 'name', 'website'])
            .where('tenant_id', '=', tenantId)
            .execute()
        : []
    const graphCompanyMap = new Map(
      graphCompanies
        .map((row) => ({
          id: row.id,
          name: row.name,
          domain: extractDomainFromWebsite(row.website),
        }))
        .filter((row) => typeof row.domain === 'string' && graphDomains.includes(row.domain))
        .map((row) => [String(row.domain).toLowerCase(), { id: row.id, name: row.name }])
    )

    return {
      contact: {
        id: person.id,
        display_name:
          formatContactDisplayName(person) ||
          [person.first_name, person.last_name].filter(Boolean).join(' '),
        preferred_language: person.preferred_language || null,
        emails: allContactEmails,
      },
      filters: {
        selected_emails: contactEmails,
        date_from: dateFrom || null,
        date_to: dateTo || null,
      },
      stats: {
        emails_from_contact: Number(emailsFromRow?.count || 0),
        emails_to_contact: Number(emailsToRow?.count || 0),
        conversation_threads: conversationThreads.length,
        one_off_threads: relatedThreads.filter((row) => row.thread_kind === 'single_message')
          .length,
        workstreams: Number(workstreamCountRow?.count || 0),
        cohorts: Number(cohortCountRow?.count || 0),
        graph_edges: Number(graphEdgeCountRow?.count || 0),
        all_threads: relatedThreads.length,
      },
      recent_interactions: recentMessagesBase.map((message) => {
        const timestamp =
          message.sent_at instanceof Date
            ? message.sent_at.toISOString()
            : message.received_at instanceof Date
              ? message.received_at.toISOString()
              : null
        const thread = message.thread_id ? relatedThreadMap.get(message.thread_id) : null
        return {
          id: message.id,
          thread_id: message.thread_id,
          subject: message.subject_raw || message.subject_normalized || null,
          snippet: normalizeText(message.snippet) || normalizeText(message.body_clean_text),
          direction: message.direction || 'inbound',
          from_email_norm: message.from_email_norm,
          from_name: message.from_name,
          timestamp,
          thread_kind: thread?.thread_kind || null,
          thread_subject: thread?.subject_canonical || null,
          is_direct_from_contact: Boolean(
            message.from_email_norm && directEmailSet.has(message.from_email_norm)
          ),
        }
      }),
      threads: topThreads.map((thread) => ({
        ...thread,
        last_message_at:
          thread.last_message_at instanceof Date ? thread.last_message_at.toISOString() : null,
      })),
      workstreams: workstreams.map((row) => ({
        ...row,
        last_activity_at:
          row.last_activity_at instanceof Date ? row.last_activity_at.toISOString() : null,
      })),
      cohorts: cohorts.map((row) => ({
        ...row,
        last_seen_at: row.last_seen_at instanceof Date ? row.last_seen_at.toISOString() : null,
      })),
      graph_edges: graphEdges.map((edge) => {
        const isNodeASelected =
          (edge.node_a_type === 'contact' && edge.node_a_id === personId) ||
          (edge.node_a_type === 'email' && directEmailSet.has(edge.node_a_id))
        const otherType = isNodeASelected ? edge.node_b_type : edge.node_a_type
        const otherId = isNodeASelected ? edge.node_b_id : edge.node_a_id
        const otherEmailDomain =
          otherType === 'email' ? otherId.split('@')[1]?.trim().toLowerCase() || null : null
        const knownContact =
          otherType === 'email' ? graphEmailContactMap.get(otherId) || null : null
        const knownCompany =
          otherType === 'email' && otherEmailDomain
            ? graphCompanyMap.get(otherEmailDomain) || null
            : null
        const label =
          otherType === 'internal_user'
            ? 'You'
            : otherType === 'contact'
              ? connectedContactMap.get(otherId) || otherId
              : knownContact?.name || otherId
        return {
          id: edge.id,
          node_type: otherType,
          node_id: otherId,
          label,
          related_contact_id: otherType === 'contact' ? otherId : (knownContact?.id ?? null),
          related_contact_name:
            otherType === 'contact'
              ? connectedContactMap.get(otherId) || null
              : (knownContact?.name ?? null),
          related_company_id: knownCompany?.id ?? null,
          related_company_name: knownCompany?.name ?? null,
          email_domain: otherEmailDomain,
          relationship_strength_score: edge.relationship_strength_score,
          thread_count: edge.thread_count,
          message_count: edge.message_count,
          last_interaction_at:
            edge.last_interaction_at instanceof Date
              ? edge.last_interaction_at.toISOString()
              : null,
        }
      }),
    }
  }

  /**
   * Get person relationships
   */
  async getContactRelations(personId: string, tenantId: string) {
    const relations = await this.db
      .selectFrom('contact_relation')
      .selectAll()
      .where('contact_id', '=', personId)
      .where('tenant_id', '=', tenantId)
      .execute()

    // Get full person data for related persons
    const relatedContactIds = relations.map((r) => r.related_contact_id)
    const relatedContacts =
      relatedContactIds.length > 0
        ? await this.db
            .selectFrom('contact')
            .selectAll()
            .where('id', 'in', relatedContactIds)
            .execute()
        : []

    // Merge data
    return relations.map((relation) => ({
      ...relation,
      related_person: relatedContacts.find((p) => p.id === relation.related_contact_id),
    }))
  }

  /**
   * Update person formality
   */
  async updateContactFormality(
    id: string,
    formality: 'du' | 'Sie' | 'unknown',
    tenantId: string
  ): Promise<Selectable<ContactTable>> {
    const existing = await this.getById(id)
    if (!existing || existing.tenant_id !== tenantId) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    const updated = await this.db
      .updateTable('contact')
      .set({
        formality,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
    void preparedObjectRegistrationService.registerContactById(updated.tenant_id, updated.id)
    return updated
  }

  /**
   * Update person tags
   */
  async updateContactTags(
    id: string,
    tags: Record<string, string[]>,
    tenantId: string
  ): Promise<Selectable<ContactTable>> {
    const existing = await this.getById(id)
    if (!existing || existing.tenant_id !== tenantId) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    const updated = await this.db
      .updateTable('contact')
      .set({
        tags,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow()
    void preparedObjectRegistrationService.registerContactById(updated.tenant_id, updated.id)
    return updated
  }

  /**
   * Get person snapshots
   */
  async getContactSnapshots(personId: string, tenantId: string, params: { limit?: number } = {}) {
    const { limit = 10 } = params
    const readBy = async (column: 'contact_id' | 'person_id') =>
      this.db
        .selectFrom('contact_snapshot')
        .selectAll()
        .where(column as any, '=', personId)
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'desc')
        .limit(limit)
        .execute()

    const idColumn = await this.resolveContactOrPersonColumn('contact_snapshot')
    if (!idColumn) {
      return []
    }

    const primary = await readBy(idColumn)
    if (primary.length > 0 || idColumn === 'person_id') {
      return primary
    }

    if (await this.hasColumn('contact_snapshot', 'person_id')) {
      return readBy('person_id')
    }
    return primary
  }

  /**
   * Get person AI proposals
   */
  async getContactProposals(personId: string, tenantId: string, params: { userId?: string; limit?: number } = {}) {
    const { limit = 10 } = params
    const readBy = async (column: 'contact_id' | 'person_id') =>
      this.db
        .selectFrom('ai_proposal')
        .selectAll()
        .where(proposalSourceAccess(params.userId))
        .where(column as any, '=', personId)
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'desc')
        .limit(limit)
        .execute()

    const idColumn = await this.resolveContactOrPersonColumn('ai_proposal')
    if (!idColumn) {
      return []
    }

    const primary = await readBy(idColumn)
    if (primary.length > 0 || idColumn === 'person_id') {
      return primary
    }

    if (await this.hasColumn('ai_proposal', 'person_id')) {
      return readBy('person_id')
    }
    return primary
  }

  /**
   * Assign an initiative to a person via stakeholder relation
   */
  async assignInitiative(
    personId: string,
    initiativeId: string,
    data: {
      role?: string
      influence?: number
      note?: string
      tenant_id: string
    }
  ) {
    const person = await this.getById(personId)
    if (!person || person.tenant_id !== data.tenant_id) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    const initiative = await this.db
      .selectFrom('initiative')
      .select(['id', 'tenant_id', 'name'])
      .where('id', '=', initiativeId)
      .where('tenant_id', '=', data.tenant_id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()

    if (!initiative) {
      throw new OperationError('Initiative not found', 'NOT_FOUND', 404)
    }

    const existing = await this.db
      .selectFrom('initiative_stakeholder')
      .selectAll()
      .where('initiative_id', '=', initiativeId)
      .where('person_id', '=', personId)
      .executeTakeFirst()

    if (existing) {
      throw new OperationError('Initiative is already assigned to this person', 'CONFLICT', 409)
    }

    const assignment = await this.db
      .insertInto('initiative_stakeholder')
      .values({
        initiative_id: initiativeId,
        person_id: personId,
        agent_id: null,
        role: data.role ?? null,
        influence: data.influence ?? null,
        note: data.note ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return assignment
  }

  /**
   * Unassign an initiative from a person
   */
  async unassignInitiative(personId: string, initiativeId: string, tenantId: string) {
    const person = await this.getById(personId)
    if (!person || person.tenant_id !== tenantId) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    const existing = await this.db
      .selectFrom('initiative_stakeholder as s')
      .innerJoin('initiative as i', 'i.id', 's.initiative_id')
      .select(['s.initiative_id', 's.person_id'])
      .where('s.initiative_id', '=', initiativeId)
      .where('s.person_id', '=', personId)
      .where('i.tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!existing) {
      throw new OperationError('Initiative assignment not found', 'NOT_FOUND', 404)
    }

    await this.db
      .deleteFrom('initiative_stakeholder')
      .where('initiative_id', '=', initiativeId)
      .where('person_id', '=', personId)
      .execute()
  }

  /**
   * Assign a project to a person
   */
  async assignProject(
    personId: string,
    projectId: string,
    data: {
      role?: 'stakeholder' | 'team_member' | 'client' | 'consultant' | 'other'
      involvement?: number
      tenant_id: string
    }
  ) {
    // Check if person exists
    const person = await this.getById(personId)
    if (!person || person.tenant_id !== data.tenant_id) {
      throw new OperationError('Person not found', 'NOT_FOUND', 404)
    }

    // Check if project exists
    const project = await this.db
      .selectFrom('project')
      .selectAll()
      .where('id', '=', projectId)
      .where('tenant_id', '=', data.tenant_id)
      .executeTakeFirst()

    if (!project) {
      throw new OperationError('Project not found', 'NOT_FOUND', 404)
    }

    // Check if assignment already exists
    const existing = await this.db
      .selectFrom('contact_project')
      .selectAll()
      .where('contact_id', '=', personId)
      .where('project_id', '=', projectId)
      .executeTakeFirst()

    if (existing) {
      throw new OperationError('Project is already assigned to this person', 'CONFLICT', 409)
    }

    // Create assignment
    const assignment = await this.db
      .insertInto('contact_project')
      .values({
        id: crypto.randomUUID(),
        contact_id: personId,
        project_id: projectId,
        role: data.role || null,
        involvement: data.involvement ?? 0.5,
        tenant_id: data.tenant_id,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return assignment
  }

  /** Legacy callers must use the actor-bound preview and confirm workflow. */
  async mergeContacts(
    input: { tenantId: string; sourceContactId: string; targetContactId: string },
    _actorContext?: RequestActorContext
  ): Promise<ContactTable> {
    if (input.sourceContactId === input.targetContactId)
      throw new OperationError('Source and target contact must be different', 'CONFLICT', 409)
    throw new OperationError(
      'Review this merge with contact preview and confirm before changing either contact',
      'MERGE_REVIEW_REQUIRED',
      409
    )
  }
}

// Export singleton instance
export const contactService = new ContactService()

export interface ContactDetailsResult {
  person: Record<string, any>
  companies: Array<{ name: string; [key: string]: unknown }>
  [key: string]: unknown
}

/** Keeps the inferred Kysely type out of route consumers. */
export function getContactDetails(
  id: string,
  tenantId: string
): Promise<ContactDetailsResult | null> {
  return contactService.getContactWithDetails(id, tenantId) as Promise<ContactDetailsResult | null>
}
