import { createHash, randomUUID } from 'node:crypto'
import type { Kysely, Selectable, Transaction, Updateable } from 'kysely'
import {
  ContactsV2CreateSchema,
  ContactsV2PatchSchema,
  ContactsV2MutationResultSchema,
} from '@sara/contracts'
import type { z } from 'zod'
import { getDatabase } from '../../../config/database'
import type { Database, ContactTable } from '../../../config/database'
import { OperationError } from '../../../utils/errors'
import { assetService } from '../../AssetService'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { getLearnerQueue, type LearnerJobData } from '../../../queues'
import { preparedObjectRegistrationService } from '../../prepared-metadata/PreparedObjectRegistrationService'
import { contactChannelService, type CurrentChannelState } from '../channels/service'
import { contactChannelWriter } from '../channels/writer'
import { contactRefreshEntityJobsEnabled } from '../refreshEntityJobsSetting'
import { correctedContactAgentMetadata, readContactAgentCreationMetadata, type ContactAgentCreateOrigin, type ContactAgentSourceEvidence } from './agent-origin'
import { detailPermissionRevision, type ContactDetailAccess } from './access'
import { presentContactIdentity, presentOrigin } from './presenter'
import { patchPrimaryContactFields } from './patch'
import {
  contactsIdentityRepository,
  type ContactIdentityLabelRow,
  type ContactIdentityRow,
} from './repository'

type CreateInput = z.output<typeof ContactsV2CreateSchema>
type PatchInput = z.output<typeof ContactsV2PatchSchema>
type MutationResult = z.output<typeof ContactsV2MutationResultSchema>
type Operation = 'create' | 'patch'

type CreateRevision = Parameters<typeof auditLogService.logMutation>[2]['revisions'][number]

/** Internal automatic producer extension of the canonical create transaction; never a route input. */
export interface ContactCreateAutomationContext {
  identity: string
  metadata: NonNullable<ContactTable['metadata']>
  contacts: NonNullable<ContactTable['contacts']>
  isActive: boolean
  resolveExisting(trx: Transaction<Database>): Promise<Selectable<ContactTable> | null>
  apply(
    trx: Transaction<Database>,
    person: Selectable<ContactTable>,
    isNew: boolean
  ): Promise<{ person: Selectable<ContactTable>; changed: boolean; revisions: CreateRevision[] }>
  onReplay(trx: Transaction<Database>, result: MutationResult): Promise<void>
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)])
    )
  }
  return value
}

function digest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}

async function reserveRequest(
  trx: Transaction<Database>,
  tenantId: string,
  principalId: string,
  operation: Operation,
  key: string,
  payloadDigest: string
): Promise<MutationResult | null> {
  const inserted = await trx
    .insertInto('contacts_identity_request')
    .values({
      tenant_id: tenantId,
      principal_id: principalId,
      operation,
      idempotency_key: key,
      payload_digest: payloadDigest,
      result_json: null,
    })
    .onConflict((conflict) => conflict.doNothing())
    .returning('idempotency_key')
    .executeTakeFirst()
  if (inserted) return null

  const receipt = await trx
    .selectFrom('contacts_identity_request')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('principal_id', '=', principalId)
    .where('operation', '=', operation)
    .where('idempotency_key', '=', key)
    .forUpdate()
    .executeTakeFirstOrThrow()
  if (receipt.payload_digest !== payloadDigest) {
    throw new OperationError(
      'Idempotency key was used for different input',
      'IDEMPOTENCY_CONFLICT',
      409
    )
  }
  if (!receipt.result_json) {
    throw new OperationError('Identity operation is still pending', 'IDEMPOTENCY_CONFLICT', 409)
  }
  return ContactsV2MutationResultSchema.parse(receipt.result_json)
}

async function storeResult(
  trx: Transaction<Database>,
  tenantId: string,
  principalId: string,
  operation: Operation,
  key: string,
  result: MutationResult
): Promise<void> {
  await trx
    .updateTable('contacts_identity_request')
    .set({ result_json: result })
    .where('tenant_id', '=', tenantId)
    .where('principal_id', '=', principalId)
    .where('operation', '=', operation)
    .where('idempotency_key', '=', key)
    .execute()
}

async function queueRefreshRecord(
  trx: Transaction<Database>,
  tenantId: string,
  principalId: string,
  contactId: string
): Promise<string> {
  const jobId = randomUUID()
  const now = new Date()
  await trx
    .insertInto('ai_knowledge_job')
    .values({
      id: jobId,
      tenant_id: tenantId,
      user_id: principalId,
      job_type: 'refresh_entity',
      entity_type: 'contact',
      entity_id: contactId,
      status: 'pending',
      progress_percentage: 0,
      processed_items: 0,
      total_items: 1,
      error_message: null,
      metadata_json: { source: 'contacts.identity' },
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
    })
    .execute()
  return jobId
}

async function dispatchRefresh(
  result: MutationResult,
  tenantId: string,
  principalId: string
): Promise<void> {
  if (!result.job_id || !result.contact) return
  try {
    await getLearnerQueue().add(
      'knowledge_refresh',
      {
        tenant_id: tenantId,
        user_id: principalId,
        type: 'knowledge_refresh',
        entity_id: result.contact.id,
        entity_type: 'contact',
        knowledge_job_id: result.job_id,
      } as LearnerJobData,
      { jobId: `knowledge:refresh:${result.job_id}` }
    )
  } catch {
    // The mutation and receipt already committed. A retry with the same key
    // re-dispatches the same durable job without repeating the mutation.
    throw new OperationError(
      'Projection dispatch unavailable; retry this request with the same idempotency key',
      'CAPABILITY_UNAVAILABLE',
      503
    )
  }
}

/**
 * The contact's canonical channels for the detail, or `undefined` where the canonical tables do
 * not exist (a database without the W02 migration): the detail then shows the legacy record with
 * `source_quality: 'unknown'` instead of failing. Any other error is a real failure.
 */
async function readCurrentChannels(
  tenantId: string,
  id: string,
  principalId: string,
  db: Kysely<Database>
): Promise<CurrentChannelState | undefined> {
  try {
    return await contactChannelService.current(tenantId, id, principalId, db)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === '42P01' || code === '42703') return undefined
    throw error
  }
}

type DetailCoverage = {
  quality: 'complete' | 'partial' | 'unknown'
  reason_codes: string[]
  sources: Array<{ source: string; quality: 'complete' | 'partial' | 'unknown' }>
}

/**
 * The detail's coverage, from what this read actually loads: the identity row, labels and person
 * relation counts (all read whole), and the contact's channels. Channels are complete once the
 * canonical channel rows hold every value of the legacy record and no source is hidden from the
 * principal (`contactChannelService.current`); unread canonical tables leave the legacy record
 * alone on screen. `waiting` is not assessed here and says so on its own field.
 */
export function detailCoverage(channels: CurrentChannelState | undefined): DetailCoverage {
  const channelQuality = channels ? channels.quality : 'partial'
  const reason_codes = channels ? [...channels.reason_codes] : ['channel_source_unavailable']
  return {
    quality: channelQuality === 'complete' ? 'complete' : 'partial',
    reason_codes,
    sources: [
      { source: 'person', quality: 'complete' },
      { source: 'contact_channel_link', quality: channels ? channels.quality : 'unknown' },
      { source: 'contact_label_membership', quality: 'complete' },
      { source: 'person_relation', quality: 'complete' },
    ],
  }
}

function mutationResult(
  requestId: string,
  person: Selectable<ContactTable>,
  jobId: string | null,
  labels: ContactIdentityLabelRow[] = []
): MutationResult {
  return ContactsV2MutationResultSchema.parse({
    schema_version: 'sara.contacts.v2',
    request_id: requestId,
    operation_id: randomUUID(),
    state: 'applied',
    affected_entities: [{ id: person.id, kind: 'contact', version: person.record_version }],
    // Create and patch only ever write an active row (patch refuses a trashed one).
    contact: presentContactIdentity(person, [], { labels }),
    projection_state: jobId ? 'queued' : 'current',
    job_id: jobId,
  })
}

export class ContactsIdentityService {
  private readonly db = getDatabase()

  async getById(id: string, tenantId: string): Promise<ContactIdentityRow | null> {
    return contactsIdentityRepository.getById(id, tenantId)
  }

  async getDetails(
    id: string,
    tenantId: string,
    principalId: string,
    requestId: string,
    access: ContactDetailAccess
  ) {
    return this.db.connection().execute(async (db) => {
      const record = await contactsIdentityRepository.getDetailRecord(id, tenantId, db)
      if (!record) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
      const metadata = (record.person.metadata ?? {}) as Record<string, unknown>
      // Reuse one hardened checkout for this bounded read, as the overview does.
      // All statements retain their tenant/principal predicates; the pool still applies
      // and clears RLS context once. No transaction or result cache is introduced.
      // Await each branch before releasing this connection, including error paths:
      // a rejected fan-out must not leave work queued against a returned RLS client.
      const relationRows = await contactsIdentityRepository.getRelationSummaries(id, tenantId, db)
      const labels = await contactsIdentityRepository.getLabels(id, tenantId, db)
      const company = await contactsIdentityRepository.getPrimaryCompany(id, tenantId, db)
      const originFacts = await contactsIdentityRepository.getOriginFacts(
        id,
        tenantId,
        typeof metadata.candidate_id === 'string' ? metadata.candidate_id : null,
        principalId,
        db
      )
      const originPerson = !originFacts.candidate &&
        (metadata.source === 'email_contact_import' || metadata.source === 'sent_contact_candidate')
        ? { ...record.person, metadata: { ...metadata, source: null, candidate_id: null } }
        : record.person
      const avatarSource = metadata.avatar_source
      const picture =
        avatarSource === 'mail' || avatarSource === 'dam'
          ? await assetService.readImageProvenanceForPrincipal(
              {
                tenantId,
                userId: principalId,
                source: avatarSource,
                assetId: metadata.avatar_source_asset_id,
                mailMessageId: metadata.avatar_source_email_message_id,
                mailAttachmentId: metadata.avatar_source_email_attachment_id,
              },
              db
            )
          : null
      const channels = await readCurrentChannels(tenantId, id, principalId, db)
      const mergedInto = await contactsIdentityRepository.getMergeRedirect(id, tenantId, db)
      const now = record.dbNow.toISOString()
      return {
        schema_version: 'sara.contacts.v2' as const,
        request_id: requestId,
        scope: {
          tenant_id: tenantId,
          workspace_id: null,
          principal_id: principalId,
          perspective: 'personal' as const,
          account_ids: [],
          permission_revision: detailPermissionRevision(tenantId, principalId, access.tenantRole),
          applied_filters: {},
        },
        // A merged-away contact is still readable as history; the reason says where to go instead.
        availability: {
          state: 'ready' as const,
          reason_code: mergedInto ? 'contact_merged' : null,
          binding_wave: null,
        },
        coverage: { ...detailCoverage(channels), from: null, to: null },
        freshness: {
          state: 'current' as const,
          generated_at: now,
          source_watermark: null,
          projection_version: null,
        },
        server_now: now,
        data: presentContactIdentity(record.person, relationRows, {
          lifecycle: record.lifecycle,
          labels,
          company,
          origin: presentOrigin(originPerson, originFacts, picture),
          channels,
          canWrite: access.canWrite,
          ...(mergedInto ? { mergedInto } : {}),
        }),
      }
    })
  }

  async create(
    input: CreateInput,
    tenantId: string,
    principalId: string,
    actor: RequestActorContext,
    automation?: ContactCreateAutomationContext,
    agentOrigin?: ContactAgentCreateOrigin
  ): Promise<MutationResult> {
    const refreshJobsEnabled = automation ? false : await contactRefreshEntityJobsEnabled(tenantId)
    let automaticContactCreated = false
    const result = await this.db.transaction().execute(async (trx) => {
      if (agentOrigin && (automation || actor.source !== 'canonical-agent'))
        throw new OperationError('Invalid contact agent provenance context', 'FORBIDDEN', 403)
      // Producers lock their tenant/source/exact identities before reserving the shared receipt.
      const before = automation ? await automation.resolveExisting(trx) : null
      const existing = await reserveRequest(
        trx,
        tenantId,
        principalId,
        'create',
        input.idempotency_key,
        digest(automation ? { automatic_identity: automation.identity } : input)
      )
      if (existing) {
        if (automation) {
          await automation.onReplay(trx, existing)
          await storeResult(trx, tenantId, principalId, 'create', input.idempotency_key, existing)
        }
        return existing
      }
      const creationMetadata = agentOrigin
        ? await readContactAgentCreationMetadata(trx, { tenantId, principalId, origin: agentOrigin }) : null
      const now = new Date()
      let person =
        before ??
        (await trx
          .insertInto('contact')
          .values({
            id: randomUUID(),
            tenant_id: tenantId,
            first_name: input.first_name,
            last_name: input.last_name,
            title_before: input.title_before ?? null,
            title_after: input.title_after ?? null,
            nickname: input.nickname ?? null,
            gender: input.gender ?? null,
            formality: input.formality ?? 'unknown',
            // Spec 13: no hidden defaults for language, gender or formality.
            preferred_language: input.preferred_language ?? 'unknown',
            linkedin_url: input.linkedin_url ?? null,
            notes: input.notes ?? null,
            contacts: {
              email: input.email ?? null,
              phone: input.phone ?? null,
              role: input.role ?? null,
              ...automation?.contacts,
            },
            tags: input.tags ?? {},
            // Recorded so the record can later say how it came about (detail read → `origin`).
            metadata: automation?.metadata ?? creationMetadata ?? { source: 'manual' },
            ...(automation ? { is_active: automation.isActive } : {}),
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow())
      automaticContactCreated = Boolean(automation && !before)
      const applied = automation ? await automation.apply(trx, person, !before) : null
      if (applied) person = applied.person
      if (!before || applied?.changed)
        await auditLogService.logMutation(
          trx,
          resolveMutationContext(
            tenantId,
            automation
              ? actor
              : creationMetadata ? { ...actor, actorType: 'ai_employee',
                  actorId: String(creationMetadata.agent_id), principalUserId: principalId }
              : { ...actor, actorType: 'user', actorId: principalId }
          ),
          {
            action: before ? 'update' : 'create',
            entityType: 'contact',
            entityId: person.id,
            revisions: [
              {
                tableName: 'contact',
                recordPk: person.id,
                op: before ? 'U' : 'I',
                ...(before ? { before: before as unknown as Record<string, unknown> } : {}),
                after: person as unknown as Record<string, unknown>,
              },
              ...(applied?.revisions ?? []),
            ],
          }
        )
      const jobId = refreshJobsEnabled
        ? await queueRefreshRecord(trx, tenantId, principalId, person.id)
        : null
      const outcome = mutationResult(input.request_id, person, jobId)
      await storeResult(trx, tenantId, principalId, 'create', input.idempotency_key, outcome)
      return outcome
    })
    if (refreshJobsEnabled) await dispatchRefresh(result, tenantId, principalId)
    let registerContact = !automation || automaticContactCreated
    if (automation && result.contact && !automaticContactCreated) {
      // Retry a swallowed first-registration failure without changing an existing ref's policy.
      const reference = await this.db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'contact')
        .where('object_id', '=', result.contact.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      registerContact = !reference
    }
    if (result.contact && registerContact) {
      if (automation) {
        await preparedObjectRegistrationService.registerContactById(tenantId, result.contact.id, {
          fullEnrichmentEligible: false,
        })
      } else {
        await preparedObjectRegistrationService.registerContactById(tenantId, result.contact.id)
      }
    }
    return result
  }

  async patch(
    id: string,
    input: PatchInput,
    tenantId: string,
    principalId: string,
    actor: RequestActorContext,
    authorization?: { replacementFields: readonly string[]; sourceEvidence?: readonly ContactAgentSourceEvidence[] }
  ): Promise<MutationResult> {
    const refreshJobsEnabled = await contactRefreshEntityJobsEnabled(tenantId)
    const result = await this.db.transaction().execute(async (trx) => {
      const existing = await reserveRequest(
        trx,
        tenantId,
        principalId,
        'patch',
        input.idempotency_key,
        digest({ id, ...input })
      )
      if (existing) return existing
      const before = await trx
        .selectFrom('contact')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst()
      if (!before) throw new OperationError('Contact not found', 'NOT_FOUND', 404)
      // `selectAll()` reads the physical row; a trashed contact is read-only until restored,
      // whichever version the editor holds (deleting it changed the version as well).
      if ((before as { deleted_at?: Date | null }).deleted_at) {
        throw new OperationError(
          'Contact is in Trash; restore it before editing',
          'CONTACT_IN_TRASH',
          409
        )
      }
      if (before.record_version !== input.expected_version) {
        throw new OperationError('Contact version changed', 'VERSION_CONFLICT', 409)
      }
      const changes = input.changes
      // The direct editor's explicit PATCH contract remains its authority. Agent updates must
      // carry field-specific current-user replacement evidence checked by the canonical executor.
      const replacementFields = actor.source === 'canonical-agent'
        ? authorization?.replacementFields ?? []
        : undefined
      if (replacementFields !== undefined) {
        for (const [field, value] of Object.entries(changes)) {
          if (value === undefined || field === 'email' || field === 'phone') continue
          const current = field === 'role' ? before.contacts?.role : before[field as keyof typeof before]
          // These product enum sentinels mean no known value, not an owner's saved preference.
          // Known demographics retain the same field-specific replacement guard.
          const unknownDemographic = (field === 'gender' || field === 'preferred_language') && current === 'unknown'
          const filled = !unknownDemographic && current !== null && current !== undefined &&
            (typeof current !== 'string' || current.trim() !== '')
          if (filled && JSON.stringify(canonical(current)) !== JSON.stringify(canonical(value)) &&
              !replacementFields.includes(field)) {
            throw new OperationError(
              `Replacing filled contact field ${field} requires explicit replacement intent in the current user request. No contact change was made.`,
              'CONTACT_REPLACEMENT_INTENT_REQUIRED', 403
            )
          }
        }
      }
      // Email and phone are the contact's primary channels: they go through the one channel
      // writer (canonical rows, observations, history), which also returns the record's JSON.
      const channelChanges = {
        ...(changes.email !== undefined ? { email: changes.email } : {}),
        ...(changes.phone !== undefined ? { phone: changes.phone } : {}),
      }
      const writerContext = { tenantId, principalId, actor }
      const channelWrite = Object.keys(channelChanges).length
        ? await contactChannelWriter.identityChanges(trx, writerContext, before, channelChanges, replacementFields)
        : null
      const roleChange = Object.hasOwn(changes, 'role') && changes.role !== undefined
      const contacts = roleChange
        ? patchPrimaryContactFields(channelWrite?.contacts ?? before.contacts, {
            role: changes.role,
          })
        : channelWrite?.contacts
      const correctedMetadata = input.provenance_correction
        ? await correctedContactAgentMetadata(trx, { tenantId, principalId, contactId: id,
            metadata: before.metadata, correction: input.provenance_correction }) : undefined
      const sourceEvidence = actor.source === 'canonical-agent' ? authorization?.sourceEvidence : undefined
      const evidenceMetadata = sourceEvidence?.length ? { ...(correctedMetadata ?? before.metadata ?? {}),
        source_evidence: [...new Map([
          ...(Array.isArray((correctedMetadata ?? before.metadata)?.source_evidence)
            ? (correctedMetadata ?? before.metadata)!.source_evidence as unknown[] : []),
          ...sourceEvidence,
        ].map(item => [JSON.stringify(canonical(item)), item])).values()] } : undefined
      const scalar: Updateable<ContactTable> = {
        ...(evidenceMetadata || correctedMetadata ? { metadata: evidenceMetadata ?? correctedMetadata } : {}),
        ...(changes.first_name !== undefined ? { first_name: changes.first_name } : {}),
        ...(changes.last_name !== undefined ? { last_name: changes.last_name } : {}),
        ...(Object.hasOwn(changes, 'title_before') ? { title_before: changes.title_before } : {}),
        ...(Object.hasOwn(changes, 'title_after') ? { title_after: changes.title_after } : {}),
        ...(Object.hasOwn(changes, 'nickname') ? { nickname: changes.nickname } : {}),
        ...(Object.hasOwn(changes, 'gender') ? { gender: changes.gender } : {}),
        ...(Object.hasOwn(changes, 'linkedin_url') ? { linkedin_url: changes.linkedin_url } : {}),
        ...(Object.hasOwn(changes, 'notes') ? { notes: changes.notes } : {}),
        ...(Object.hasOwn(changes, 'preferred_language')
          ? { preferred_language: changes.preferred_language }
          : {}),
        ...(Object.hasOwn(changes, 'formality') ? { formality: changes.formality } : {}),
        ...(Object.hasOwn(changes, 'tags') ? { tags: changes.tags } : {}),
        ...(contacts ? { contacts } : {}),
      }
      if (Object.keys(scalar).length === 0)
        throw new OperationError('No identity fields supplied', 'INVALID_QUERY', 400)
      const person = await trx
        .updateTable('contact')
        .set({ ...scalar, updated_at: new Date() })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (channelWrite)
        await contactChannelWriter.recordIdentityChanges(
          trx,
          writerContext,
          id,
          person.record_version,
          channelWrite
        )
      await auditLogService.logMutation(
        trx,
        resolveMutationContext(tenantId, {
          ...actor,
          actorType: 'user',
          actorId: principalId,
        }),
        {
          action: 'update',
          entityType: 'contact',
          entityId: id,
          revisions: [
            {
              tableName: 'contact',
              recordPk: id,
              op: 'U',
              before: before as unknown as Record<string, unknown>,
              after: person as unknown as Record<string, unknown>,
            },
            ...(channelWrite?.revisions ?? []),
          ],
        }
      )
      const jobId = refreshJobsEnabled
        ? await queueRefreshRecord(trx, tenantId, principalId, id)
        : null
      const labels = await contactsIdentityRepository.getLabels(id, tenantId, trx)
      const outcome = mutationResult(input.request_id, person, jobId, labels)
      await storeResult(trx, tenantId, principalId, 'patch', input.idempotency_key, outcome)
      return outcome
    })
    if (refreshJobsEnabled) await dispatchRefresh(result, tenantId, principalId)
    if (result.contact)
      await preparedObjectRegistrationService.registerContactById(tenantId, result.contact.id)
    return result
  }
}

export const contactsIdentityService = new ContactsIdentityService()
