import { createHash, randomUUID } from 'node:crypto'
import type { ContactProfileChange } from '../../../../records/contact/fields'
import { writeContactProfile } from '../../../../records/contact/writeProfile'
import { getDatabase } from '../../../../config/database'
import { findObjectRefId } from '../../../../db/repositories/objectRef'
import { contactService } from '../../../../services/ContactService'
import { createContactMailEnrichmentService } from '../../../../services/atomic-units/ContactMailEnrichmentService'
import type { ContactMailFieldSelection } from '../../../../services/atomic-units/ContactMailEnrichmentContracts'
import { ContactsV2CreateSchema, ContactsV2PatchSchema } from '@sara/contracts'
import { tenantAccessService, TenantAccessError } from '../../../../services/TenantAccessService'
import { ContactLifecycleService } from '../../../../services/contacts/lifecycle/service'
import { ContactMergeService, type MergeGroupInput } from '../../../../services/contacts/merge/service'
import { contactChannelWriter } from '../../../../services/contacts/channels/writer'
import { contactChannelService } from '../../../../services/contacts/channels/service'
import { normalizeChannel } from '../../../../services/contacts/channels/normalize'
import { createSemanticSourceAdmissionService } from '../../../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { ContactReadGatewayService } from '../../../../services/retrieval/ContactReadGatewayService'
import { contactsIdentityService } from '../../../../services/contacts/identity/service'
import {
  getContactRelationWriteService,
  type CompanyLinkRow,
  type ContactRelationPrincipalContext,
} from '../../../../services/contacts/relations/ContactRelationWriteService'
import type { RequestActorContext } from '../../../../services/logging/types'
import { OperationError } from '../../../../utils/errors'
import { getReferenceStore } from './references'
import { formatLocalTimeLabel, resolveToolResultTimeZone } from './localTimeFields'
import { crmContactChannelAddSchema, crmContactCompanyLinkSchema, exposedToolSchemas } from '../schemas'
import { formatStructuredError, occError, policyDeniedError } from './errors'
import {
  executionError,
  validationError,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'

interface ContactEvidenceFields {
  company_record?: { name: string; website?: string; uid?: string }
  role_title?: string | null
}

type ContactFieldProvenance = Record<string, { source_ref: string; quote_or_reason: string }>

/** The fields of a call that found the contact already there: none of them is stored. */
function notStored(payload: object) {
  const names = Object.entries(payload).filter(([name, value]) => !['first_name', 'last_name'].includes(name) && value !== undefined && value !== '' && value !== null).map(([name]) => name)
  return names.length ? { not_stored: names } : {}
}

function contactFieldProvenance(input: CanonicalAgentExecutorInput): ContactFieldProvenance | undefined {
  // Only the dispatcher can bind admitted source evidence; payload fields are never authority.
  const contract: unknown = input.runtime?.dataChangeContract
  if (!contract || typeof contract !== 'object' ||
    (contract as { schema?: string }).schema !== 'sara.data-change-observations.v1') return undefined
  const fields = (contract as { fieldProvenance?: ContactFieldProvenance }).fieldProvenance
  if (!fields) return undefined
  // Capture hashes/version pins are server admission metadata, not a new user write identity.
  return Object.fromEntries(Object.keys(fields).sort().map(field => [field, {
    source_ref: fields[field]!.source_ref, quote_or_reason: fields[field]!.quote_or_reason,
  }]))
}

interface ContactCreatePayload extends ContactEvidenceFields, Omit<ReturnType<typeof ContactsV2CreateSchema.parse>, 'request_id' | 'idempotency_key'> {
  company_id?: string | null
  source_urls?: string[]
  postal_addresses?: Array<{ value_raw: string; line_1?: string | null; line_2?: string | null; locality?: string | null; region?: string | null; postal_code?: string | null; country_code?: string | null; label?: string | null; primary?: boolean }>
  profile_change?: ContactProfileChange
}

interface ContactUpdatePayload extends ContactEvidenceFields {
  profile_change?: ContactProfileChange
  nickname?: string | null
  tags?: Record<string, string[]>
  contact_id: string
  record_version?: number
  first_name?: string
  last_name?: string
  title_before?: string | null
  title_after?: string | null
  linkedin_url?: string | null
  gender?: ReturnType<typeof ContactsV2PatchSchema.parse>['changes']['gender']
  preferred_language?: ReturnType<typeof ContactsV2PatchSchema.parse>['changes']['preferred_language']
  email?: string | null
  phone?: string | null
  notes?: string | null
  company_id?: string | null
  source_urls?: string[]
  postal_addresses?: ContactCreatePayload['postal_addresses']
  company_link?: unknown
  channel_add?: { type: 'email' | 'phone'; value_raw: string; label?: string }
  replacement_intent?: Array<{
    field: typeof CONTACT_IDENTITY_FIELDS[number]
    user_quote: string
  }>
}

interface ContactTrashPayload {
  contact_id: string
  record_version: number
  user_quote: string
}

interface ContactMergePayload {
  action: 'preview' | 'confirm'
  target_contact_id: string
  source_contact_ids: string[]
  preview_token?: string
  field_choices?: MergeGroupInput['field_choices']
  user_quote?: string
}

type ContactWritePayload = ContactCreatePayload | ContactUpdatePayload
type ContactOperation = 'create' | 'update' | 'merge'
type ContactOperationPayload = ContactWritePayload | ContactMergePayload
type ContactMutation = Awaited<ReturnType<typeof contactsIdentityService.create>>
const CONTACT_CREATE_FIELDS = Object.keys(ContactsV2CreateSchema.omit({ request_id: true, idempotency_key: true }).shape) as Array<keyof ContactCreatePayload>
const CONTACT_IDENTITY_FIELDS = ['first_name', 'last_name', 'title_before', 'title_after', 'linkedin_url', 'gender', 'preferred_language', 'email', 'phone', 'notes', 'nickname', 'tags'] as const

function idempotencyPayload(
  operation: ContactOperation,
  payload: ContactOperationPayload
): Record<string, unknown> {
  if (operation === 'merge') {
    const merge = payload as ContactMergePayload
    return { target_contact_id: merge.target_contact_id,
      source_contact_ids: [...merge.source_contact_ids].sort(), field_choices: merge.field_choices }
  }
  if (operation === 'create') {
    const create = payload as ContactCreatePayload
    return {
      ...Object.fromEntries(CONTACT_CREATE_FIELDS.filter(field => Object.hasOwn(create, field)).map(field => [field, create[field]])),
      ...Object.fromEntries(['company_record', 'role_title'].filter(field => Object.hasOwn(create, field)).map(field => [field, create[field as keyof ContactCreatePayload]])),
      ...(Object.hasOwn(create, 'company_id') ? { company_id: create.company_id } : {}),
      ...(Object.hasOwn(create, 'postal_addresses') ? { postal_addresses: create.postal_addresses } : {}),
      ...(Object.hasOwn(create, 'source_urls') ? { source_urls: create.source_urls } : {}),
      ...(create.profile_change ? { profile_change: create.profile_change } : {}),
    }
  }
  const update = payload as ContactUpdatePayload
  const changes = Object.fromEntries(
    CONTACT_IDENTITY_FIELDS.flatMap((field) =>
      Object.hasOwn(update, field) ? [[field, update[field]]] : []
    )
  )
  return {
    contact_id: update.contact_id,
    ...(Object.hasOwn(update, 'record_version') ? { record_version: update.record_version } : {}),
    changes,
    ...Object.fromEntries(['company_record', 'role_title'].filter(field => Object.hasOwn(update, field)).map(field => [field, update[field as keyof ContactUpdatePayload]])),
    ...(Object.hasOwn(update, 'company_id') ? { company_id: update.company_id } : {}),
    ...(Object.hasOwn(update, 'source_urls') ? { source_urls: update.source_urls } : {}),
    ...(Object.hasOwn(update, 'postal_addresses') ? { postal_addresses: update.postal_addresses } : {}),
    ...(Object.hasOwn(update, 'company_link') ? { company_link: update.company_link } : {}),
    ...(Object.hasOwn(update, 'channel_add') ? { channel_add: update.channel_add } : {}),
    ...(update.profile_change ? { profile_change: update.profile_change } : {}),
  }
}

/**
 * The durable identity receipt deduplicates one exact tool step. Run identity is included so two
 * separate explicit user turns remain distinct requests. Existing-email reuse is checked separately.
 */
export function canonicalCrmContactWriteIdempotencyKey(
  input: CanonicalAgentExecutorInput,
  operation: ContactOperation,
  payload: ContactOperationPayload
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId ?? runtime?.toolCallId ?? null
  if (!runtime?.sessionId || !runtime.runId || !stepIdentity || !input.userId) return null
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'sara.chat.crm-contact-write.v1',
        operation,
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        step_id: stepIdentity,
        tenant_id: input.tenantId,
        principal_id: input.userId,
        payload: idempotencyPayload(operation, payload),
        field_provenance: contactFieldProvenance(input),
      })
    )
    .digest('hex')
}

function contactRef(contactId: string): string {
  return `contact:${contactId}`
}

function requestIdForStep(idempotencyKey: string): string {
  return `chat-contact-${idempotencyKey}`
}

function actorContext(tenantId: string, principalId: string): RequestActorContext {
  return {
    traceId: randomUUID(),
    source: 'canonical-agent',
    actorType: 'user',
    actorId: principalId,
    tenantId,
  }
}

export async function resolveWriter(
  input: CanonicalAgentExecutorInput,
  requireFresh = false,
  db: CanonicalAgentExecutorContext['db'] = getDatabase()
): Promise<ContactRelationPrincipalContext | string> {
  if (!input.userId) {
    return policyDeniedError('Contact changes require the authenticated requesting user.')
  }
  try {
    const requestedAccess = { userId: input.userId, requestedTenantId: input.tenantId }
    const access = requireFresh
      ? await tenantAccessService.resolveTenantContextFresh(requestedAccess)
      : await tenantAccessService.resolveTenantContext(requestedAccess)
    if (
      access.tenantId !== input.tenantId ||
      (access.tenantRole !== 'admin' && access.tenantRole !== 'user')
    ) {
      return policyDeniedError(
        'Contact changes require a user or admin role in the active workspace.'
      )
    }
    let notificationOrigin: 'acceptance' | 'lane_test' | undefined
    if (input.toolName === 'crm_contact_merge' && input.runtime?.runId) {
      try {
        const { NotificationService } = await import('../../../../services/NotificationService')
        notificationOrigin = await new NotificationService(db).getSourceRunOrigin({
          tenantId: input.tenantId, sourceRunId: input.runtime.runId,
        })
      } catch {
        return executionError('Could not verify the producing run; no contact change was attempted.',
          { source_origin: 'unavailable' }, undefined, { runtimeRetryable: true, plannerRetryable: false })
      }
    }
    return {
      tenantId: input.tenantId,
      principalId: input.userId,
      tenantRole: access.tenantRole,
      actorContext: actorContext(input.tenantId, input.userId),
      notificationOrigin,
    }
  } catch (error) {
    if (error instanceof TenantAccessError) {
      return policyDeniedError(
        'The authenticated user does not have access to the active workspace.'
      )
    }
    return executionError(
      'Could not verify contact-write permission; no contact change was attempted.',
      { authority_check: 'tenant_membership_unavailable' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }
}

/** Notes are owner-authored text, not a storage fallback for generated research. */
export function contactNotesMatchOwnerText(notes: unknown, currentUserText: string | null): boolean {
  return typeof notes !== 'string' || !notes.trim() || Boolean(currentUserText?.includes(notes))
}

function failedMutationMessage(error: unknown): string {
  return error instanceof OperationError
    ? error.message
    : 'The contact service failed before confirming the contact mutation.'
}

/** The contact has another version than the one SARA saw. Its writer compares before it changes anything. */
const staleContact = (error: unknown): string | null => error instanceof OperationError && error.code === 'VERSION_CONFLICT'
  ? occError('This contact was changed after this chat last showed it. Nothing was changed. Read the record first, then change it.') : null

/** Reuse both canonical object admission and live connector-source visibility before AI writes. */
export async function contactIsAiVisible(
  ctx: CanonicalAgentExecutorContext,
  writer: ContactRelationPrincipalContext,
  contactId: string
): Promise<boolean> {
  const ref = await findObjectRefId(ctx.db, writer.tenantId, 'contact', contactId)
  if (ref) {
    const admission = await createSemanticSourceAdmissionService(ctx.db).read({
      tenantId: writer.tenantId, objectRefId: ref.id,
    })
    if (!admission?.admitted) return false
  }
  // Legacy contacts need no prepared object to remain editable; the live contact reader still
  // applies the canonical linked-source fence when no object policy has been registered.
  const visible = await new ContactReadGatewayService(ctx.db).detail({ tenantId: writer.tenantId, contactId })
  return visible.status === 'success'
}

async function companyIsAiVisible(ctx: CanonicalAgentExecutorContext,
  writer: ContactRelationPrincipalContext, companyId: string): Promise<boolean> {
  const ref = await findObjectRefId(ctx.db, writer.tenantId, 'company', companyId)
  if (!ref) return true
  return Boolean((await createSemanticSourceAdmissionService(ctx.db).read({
    tenantId: writer.tenantId, objectRefId: ref.id,
  }))?.admitted)
}

/** The existing replacement authority binding also governs explicit trash and merge intent. */
async function currentUserMessage(
  ctx: CanonicalAgentExecutorContext,
  writer: ContactRelationPrincipalContext
): Promise<string | null> {
  const runtime = ctx.input.runtime
  if (!runtime?.chatTurnId || !runtime.chatThreadId || !runtime.sourceMessageId) return null
  const source = await ctx.db
    .selectFrom('chat_turn as turn')
    .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
    .innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
    .select('message.content')
    .where('turn.id', '=', runtime.chatTurnId)
    .where('turn.tenant_id', '=', writer.tenantId)
    .where('thread.tenant_id', '=', writer.tenantId)
    .where(eb => eb.or([
      eb('thread.visibility', '=', 'tenant'), eb('thread.owner_user_id', '=', writer.principalId),
    ]))
    .where('turn.thread_id', '=', runtime.chatThreadId)
    .where('message.thread_id', '=', runtime.chatThreadId)
    .where('turn.user_message_id', '=', runtime.sourceMessageId)
    .where('turn.requested_by_user_id', '=', writer.principalId)
    .where('turn.agent_session_id', '=', runtime.sessionId)
    .where('turn.active_run_id', '=', runtime.runId)
    .where('turn.status', '=', 'running')
    .where('turn.cancel_requested_at', 'is', null)
    .where('message.role', '=', 'user')
    .where('message.ai_context_enabled', '=', true)
    .where('message.superseded_by_message_id', 'is', null)
    .where('message.deleted_at', 'is', null)
    .where('thread.is_archived', '=', false)
    .executeTakeFirst()
  return source?.content ?? null
}

export async function executeCanonicalAgentCrmContactWriteTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input } = ctx
  const toolName = input.toolName as string
  if (toolName !== 'crm_contact_create' && toolName !== 'crm_contact_update' && toolName !== 'crm_contact_enrich_from_mail' && toolName !== 'crm_contact_trash' && toolName !== 'crm_contact_merge') return null

  const isCreate = toolName === 'crm_contact_create'
  const payload = ctx.parsed.data as ContactWritePayload
  const runtime = input.runtime
  if (!runtime?.sessionId || !runtime.runId || !(runtime.stepId ?? runtime.toolCallId)) {
    return validationError(
      'Contact writes require durable session, run, and step identity so a retried chat call cannot duplicate the mutation.'
    )
  }
  if (!input.userId) {
    return policyDeniedError('Contact changes require the authenticated requesting user.')
  }
  if (toolName === 'crm_contact_trash' || toolName === 'crm_contact_merge') {
    const parsed = exposedToolSchemas[toolName].safeParse(ctx.parsed.data)
    if (!parsed.success) return validationError('Provide the exact contact selectors, current version or signed merge plan, and explicit current-user intent evidence required by this operation.')
    const writer = await resolveWriter(input, true, ctx.db)
    if (typeof writer === 'string') return writer
    const destructive = parsed.data as ContactTrashPayload | ContactMergePayload
    const isTrash = toolName === 'crm_contact_trash'
    const merge = destructive as ContactMergePayload
    try {
      // The model owns semantic intent. A literal quote of this active authenticated user turn
      // supplies the same mechanical evidence boundary as an explicit identity replacement.
      if (isTrash || merge.action === 'confirm') {
        const content = await currentUserMessage(ctx, writer)
        if (!destructive.user_quote?.trim() || !content?.includes(destructive.user_quote)) {
          return policyDeniedError('Trash and merge confirmation require the literal explicit instruction from the current authenticated user turn.')
        }
      }
      const ids = isTrash ? [(destructive as ContactTrashPayload).contact_id]
        : [merge.target_contact_id, ...merge.source_contact_ids]
      for (const contactId of ids) {
        if (!await contactIsAiVisible(ctx, writer, contactId)) return policyDeniedError('The selected contact is not available to this workspace AI context; no contact change was attempted.')
      }
      if (isTrash) {
        const trash = destructive as ContactTrashPayload
        const result = await new ContactLifecycleService(ctx.db).softDelete(
          writer.tenantId, trash.contact_id, writer.actorContext, trash.record_version
        )
        const zone = await resolveToolResultTimeZone(ctx)
        return JSON.stringify({ status: 'trashed', contact_id: result.id,
          record_ref: contactRef(result.id), record_version: result.record_version,
          deleted_at: result.deleted_at, restore_until: result.purge_at,
          deleted_at_local: result.deleted_at ? formatLocalTimeLabel(result.deleted_at.toISOString(), zone) : null,
          restore_until_local: result.purge_at ? formatLocalTimeLabel(result.purge_at.toISOString(), zone) : null })
      }
      const service = new ContactMergeService(ctx.db)
      if (merge.action === 'preview') {
        const preview = await service.previewForPrincipal(writer, merge.target_contact_id, merge.source_contact_ids)
        // The UI plan also contains private provenance, source accounts and other users' favourites.
        // Chat needs every conflict and the signed plan identity, without those unrelated records.
        return JSON.stringify({ status: 'preview', target_contact_id: merge.target_contact_id,
          source_contact_ids: merge.source_contact_ids, versions: preview.versions,
          field_conflicts: preview.field_conflicts, preview_token: preview.preview_token,
          expires_at: preview.expires_at, preserves_all_email_and_phone: true })
      }
      if (merge.action !== 'confirm' || !merge.preview_token || !merge.field_choices) {
        return validationError('Merge confirmation requires the exact preview token and field choices from the canonical preview.')
      }
      const key = canonicalCrmContactWriteIdempotencyKey(input, 'merge', merge)
      if (!key) return validationError('Merge requires durable session, run, and step identity.')
      const result = await service.confirmForPrincipal(writer, requestIdForStep(key), [{
        target_contact_id: merge.target_contact_id, source_contact_ids: merge.source_contact_ids,
        preview_token: merge.preview_token, field_choices: merge.field_choices,
      }])
      return JSON.stringify(result)
    } catch (error) {
      return isTrash && staleContact(error) || executionError(failedMutationMessage(error), { operation: isTrash ? 'contact_trash' : 'contact_merge',
        failure_code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CONTACT_WRITE_FAILED' })
    }
  }
  if (toolName === 'crm_contact_enrich_from_mail') {
    const writer = await resolveWriter(input)
    if (typeof writer === 'string') return writer
    const enrichment = ctx.parsed.data as { contact_id: string; selections: ContactMailFieldSelection[]; formality_cursor?: string }
    const store = getReferenceStore(input)
    store.contactMailEvidence ??= new Map()
    try {
      const result = await createContactMailEnrichmentService(getDatabase(), contactService).enrichContact({
        tenantId: writer.tenantId, contactId: enrichment.contact_id,
        actorContext: { ...writer.actorContext, principalUserId: writer.principalId },
        selections: enrichment.selections, formalityCursor: enrichment.formality_cursor,
        evidenceContext: runtime.chatThreadId
          ? {threadId: runtime.chatThreadId, runId: runtime.runId, references: store.contactMailEvidence} : undefined,
      })
      if (result.formalityEvidence?.sources.length) store.principalMailRead ??= {authUserId: writer.principalId}
      return JSON.stringify({ status: result.formalityEvidence?.status === 'formality selection pending'
        ? 'formality_selection_pending' : 'completed', ...result })
    } catch (error) {
      return executionError(failedMutationMessage(error), { operation: 'contact_enrich_from_mail' })
    }
  }
  // These are findings about the person, never defaults inferred from a name, template or
  // chat language. Only the dispatcher's admitted existing source carrier can support them.
  const evidence = contactFieldProvenance(input)
  const relation = !isCreate ? (payload as ContactUpdatePayload).company_link as Record<string, unknown> | undefined : undefined
  const evidenceFields = ['gender', 'preferred_language', 'company_id', 'company_record', 'role_title', 'department']
    .filter(field => {
      const value = (payload as unknown as Record<string, unknown>)[field]
        ?? (relation?.action === 'link' ? relation[field] : undefined)
      return value !== null && value !== undefined && value !== '' && value !== 'unknown'
    })
  const missingEvidence = evidenceFields.filter(field => !evidence?.[field]?.source_ref?.trim() ||
    !evidence[field]?.quote_or_reason?.trim())
  if (missingEvidence.length) return policyDeniedError(
    `Contact evidence is required for ${missingEvidence.join(', ')}. Read the source and supply field_provenance through data.change; use current_owner_statement with an exact quotation only for the current owner's statement. No contact change was attempted.`)
  if (isCreate && 'formality' in payload && payload.formality && payload.formality !== 'unknown')
    return policyDeniedError('Create the contact without formality, then use the existing salutation evidence path with actual correspondence. A name, invoice, owner request or template does not authorize a du/Sie value.')

  if ('company_id' in payload && payload.company_id === null) {
    return validationError(
      'Removing an existing company link is not supported by contact create/update; provide a company to link or omit company_id.'
    )
  }

  if (Object.hasOwn(payload, 'role_title') && !payload.company_id && !payload.company_record)
    return validationError('role_title is stored only together with company_id or company_record. Nothing was saved. Without a company leave it out, save the rest and say so.')
  if (payload.company_record && (!payload.company_record.name?.trim() || payload.company_id))
    return validationError('Provide one nonempty company_record or company_id, not both.')

  const idempotencyKey = canonicalCrmContactWriteIdempotencyKey(
    input,
    isCreate ? 'create' : 'update',
    payload
  )
  if (!idempotencyKey) {
    return validationError(
      'Contact writes require durable session, run, and step identity for idempotency.'
    )
  }

  const writer = await resolveWriter(input, isCreate || Object.hasOwn(payload, 'channel_add') || Boolean(payload.profile_change))
  if (typeof writer === 'string') return writer

  const ownerEvidence = Object.values(evidence ?? {}).filter(item => item.source_ref.startsWith('chat_message:'))
  if (ownerEvidence.length) {
    const ownerText = await currentUserMessage(ctx, writer)
    const carrier = input.runtime?.dataChangeContract as { fieldProvenance?: Record<string, { source_ref: string; sourceVersion?: string }> }
    const capturedVersion = ownerText === null ? null : `observed_capture:${createHash('sha256').update(ownerText).digest('hex')}`
    for (const item of ownerEvidence) {
      const capture = Object.values(carrier.fieldProvenance ?? {}).find(field => field.source_ref === item.source_ref)
      if (!ownerText || item.source_ref !== `chat_message:${runtime.sourceMessageId}` ||
        capture?.sourceVersion !== capturedVersion || !ownerText.includes(item.quote_or_reason))
        return policyDeniedError('The current owner statement changed or is no longer active. Re-read the current source; no contact change was attempted.')
    }
  }

  if (!isCreate && (payload.company_record || Object.hasOwn(payload, 'role_title') || payload.profile_change) &&
    !await contactIsAiVisible(ctx, writer, (payload as ContactUpdatePayload).contact_id))
    return policyDeniedError('The selected contact is not available in this workspace AI context; no contact was changed.')
  if (payload.company_id && Object.hasOwn(payload, 'role_title') && !await companyIsAiVisible(ctx, writer, payload.company_id))
    return policyDeniedError('The selected company is not available in this workspace AI context; no contact was changed.')

  let matchedCompanyId: string | undefined
  if (payload.company_record) {
    try {
      const { companyService } = await import('../../../../services/CompanyService')
      const requested = payload.company_record
      const normalizedName = requested.name.trim().toLocaleLowerCase()
      const websiteHost = (value: string | undefined | null) => {
        if (!value) return null
        try { return new URL(value).hostname.toLowerCase() } catch { return null }
      }
      const host = websiteHost(requested.website)
      const uid = requested.uid?.trim().toUpperCase()
      const matches = (await companyService.list(writer.tenantId, 'all')).filter(company =>
        String(company.name ?? '').trim().toLocaleLowerCase() === normalizedName ||
        (uid && String(company.metadata?.vat_id ?? '').trim().toUpperCase() === uid) ||
        (host && websiteHost(company.website) === host))
      if (matches.length > 1) return validationError('Company evidence matches multiple existing companies. Read and select an exact company_id; no contact was changed.')
      const recordedUid = String(matches[0]?.metadata?.vat_id ?? '').trim().toUpperCase()
      if (uid && recordedUid && uid !== recordedUid)
        return validationError('The source UID conflicts with the matching company record. Read and resolve its identity before linking; no contact was changed.')
      matchedCompanyId = matches[0]?.id
      if (matchedCompanyId && !await companyIsAiVisible(ctx, writer, matchedCompanyId))
        return policyDeniedError('The matched company is not available in this workspace AI context; no contact was changed.')
    } catch (error) {
      return executionError(failedMutationMessage(error), { operation: 'contact_company_lookup' })
    }
  }

  const createSources = payload.source_urls ?? []
  const observedSources = getReferenceStore(input).currentTurnWebSources
  if (createSources.some(url => !observedSources.some(source => source.url === url)))
    return policyDeniedError('Contact source URLs must have been returned by a source reader in this current turn; no contact was changed.')
  const sourceEvidence = createSources.map(url => { const source = observedSources.find(item => item.url === url)!
    return { source_url: source.url, title: source.title, tool: source.tool, evidence_level: source.evidence_level ?? null,
      run_id: runtime.runId, write_step_id: runtime.stepId ?? runtime.toolCallId! } })

  if (!isCreate && Object.hasOwn(payload, 'channel_add')) {
    const update = payload as ContactUpdatePayload
    if ([...CONTACT_IDENTITY_FIELDS, 'postal_addresses', 'source_urls', 'company_id', 'company_record', 'role_title', 'company_link', 'replacement_intent']
      .some(field => Object.hasOwn(update, field))) {
      return validationError('channel_add is an isolated operation; omit identity, notes, company and replacement fields.')
    }
    const channel = crmContactChannelAddSchema.safeParse(update.channel_add)
    if (!channel.success || typeof update.record_version !== 'number') {
      return validationError('Provide a valid channel_add and the exact current contact record_version.')
    }
    try {
      if (!await contactIsAiVisible(ctx, writer, update.contact_id)) return policyDeniedError('The selected contact is not available to this workspace AI context; no contact change was attempted.')
      const result = await contactChannelWriter.addChannel({ tenantId: writer.tenantId,
        principalId: writer.principalId, actor: writer.actorContext }, update.contact_id, {
        ...channel.data, primary: false, expected_version: update.record_version,
      })
      return JSON.stringify({ status: 'updated', contact_id: update.contact_id,
        record_ref: contactRef(update.contact_id), channel_result: result,
        state_after: typeof result.record_version === 'number'
          ? { record_version: result.record_version, channel_id: result.id ?? null } : null })
    } catch (error) {
      return staleContact(error) ?? executionError(failedMutationMessage(error), { operation: 'contact_channel_add',
        failure_code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CHANNEL_ADD_FAILED' })
    }
  }

  // This branch owns only the relation. Even a directly invoked mixed payload must fail
  // before any relation or identity effect; legitimate identity/note edits keep their old path.
  if (!isCreate && Object.hasOwn(payload, 'company_link')) {
    const update = payload as ContactUpdatePayload
    if ([...CONTACT_IDENTITY_FIELDS, 'postal_addresses', 'source_urls', 'company_id', 'company_record', 'role_title', 'record_version', 'replacement_intent', 'channel_add']
      .some(field => Object.hasOwn(update, field))) {
      return validationError('company_link is relation-only; omit all identity, notes and legacy company fields.')
    }
    const operation = crmContactCompanyLinkSchema.safeParse(update.company_link)
    if (!operation.success) return validationError('Provide a valid company_link action and its exact selectors.')
    const service = getContactRelationWriteService()
    const relation = operation.data
    try {
      let link: CompanyLinkRow
      const skippedFields: string[] = []
      if (relation.action === 'link') {
        link = await service.ensureCompanyForPrincipal(writer, update.contact_id, {
          company_id: relation.company_id,
          ...(relation.is_primary !== undefined ? { is_primary: relation.is_primary } : {}),
          ...(relation.role_title !== undefined ? { role: relation.role_title } : {}),
          ...(relation.department !== undefined ? { department: relation.department } : {}),
        }, { preserveOtherPrimary: true })
        // A later finding can fill an empty role, never replace a known owner value.
        // The canonical updater's version check also fences a concurrent owner edit.
        const roleConflict = relation.role_title !== undefined && relation.role_title !== link.role && Boolean(link.role?.trim())
        const departmentConflict = relation.department !== undefined && relation.department !== link.department && Boolean(link.department?.trim())
        if (roleConflict) skippedFields.push('role_title')
        if (departmentConflict) skippedFields.push('department')
        if ((!roleConflict && relation.role_title !== undefined && relation.role_title !== link.role) ||
            (!departmentConflict && relation.department !== undefined && relation.department !== link.department)) {
          link = await service.updateCompanyLinkForPrincipal(writer, update.contact_id, link.id, {
            ...(!roleConflict && relation.role_title !== undefined ? { role: relation.role_title } : {}),
            ...(!departmentConflict && relation.department !== undefined ? { department: relation.department } : {}),
            expected_version: link.version,
          })
        }
      } else if (relation.action === 'switch_primary') {
        link = await service.updateCompanyLinkForPrincipal(writer, update.contact_id, relation.company_link_id, {
          is_primary: true, ...(relation.expected_version !== undefined ? { expected_version: relation.expected_version } : {}),
        })
      } else {
        link = await service.endCompanyLinkForPrincipal(writer, update.contact_id, { linkId: relation.company_link_id }, {
          ...(relation.ended_at !== undefined ? { ended_at: relation.ended_at } : {}),
          ...(relation.expected_version !== undefined ? { expected_version: relation.expected_version } : {}),
        })
      }
      return JSON.stringify({ status: 'updated', contact_id: update.contact_id,
        record_ref: contactRef(update.contact_id), company_link: link,
        ...(skippedFields.length ? { skipped_fields: skippedFields, skip_reason: 'existing_contact_values_preserved' } : {}),
        state_after: { company_link: link } })
    } catch (error) {
      return executionError(failedMutationMessage(error), { operation: relation.action,
        failure_code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'COMPANY_LINK_FAILED' })
    }
  }

  // Notes contain only the owner's literal note text, never generated research/provenance prose.
  if (typeof payload.notes === 'string' && payload.notes.trim()) {
    const ownerText = await currentUserMessage(ctx, writer)
    if (!contactNotesMatchOwnerText(payload.notes, ownerText)) return policyDeniedError(
      'Contact notes must be literal text from the current user request. Put titles, addresses and company in their fields and source URLs in provenance; no generated notes were saved.')
  }

  // Intent remains model-owned. A claim alone is never authority: its field-specific evidence
  // must occur literally in the authenticated user message of this exact active chat turn.
  const replacementFields: string[] = []
  if (!isCreate && (payload as ContactUpdatePayload).replacement_intent?.length) {
    const update = payload as ContactUpdatePayload
    if (!runtime.chatTurnId || !runtime.chatThreadId || !runtime.sourceMessageId) {
      return policyDeniedError('Contact replacement intent requires the current authenticated user turn.')
    }
    const sourceContent = await currentUserMessage(ctx, writer)
    for (const intent of update.replacement_intent ?? []) {
      if (!CONTACT_IDENTITY_FIELDS.includes(intent.field) ||
          !Object.hasOwn(update, intent.field) || !intent.user_quote?.trim() ||
          !sourceContent?.includes(intent.user_quote)) {
        return policyDeniedError('Replacement evidence must quote the current user request literally and authorize only a supplied contact field. Missing-only enrichment does not authorize replacement.')
      }
      replacementFields.push(intent.field)
    }
  }

  const requestId = requestIdForStep(idempotencyKey)
  let mutation: ContactMutation | null = null
  let proposedIdentityFields: Record<string, unknown> = {}
  try {
    if (isCreate) {
      const createPayload = payload as ContactCreatePayload
      if (createPayload.email) {
        const candidates = await contactService.findByEmails(writer.tenantId, [createPayload.email])
        const visibleIds: string[] = []
        for (const candidate of candidates) {
          if (await contactIsAiVisible(ctx, writer, candidate.id)) visibleIds.push(candidate.id)
        }
        if (visibleIds.length === 1) return JSON.stringify({ status: 'existing_contact',
          contact_id: visibleIds[0], record_ref: contactRef(visibleIds[0]!), state_after: null, ...notStored(createPayload) })
        if (visibleIds.length > 1) return formatStructuredError({ error_code: 'AMBIGUOUS_MATCH',
          message: 'Several existing contacts have this exact email address. Select the existing contact; no new contact was created.',
          detected: { matched_contact_count: visibleIds.length,
            contacts: visibleIds.map(id => ({ contact_id: id, record_ref: contactRef(id) })) },
          runtime_retryable: false, planner_retryable: true })
      }
      // Read every active whole-word match. Pagination is needed here too: a later page can
      // carry the address or phone that makes this an existing person rather than a new one.
      const reader = new ContactReadGatewayService(ctx.db)
      const sameName: Array<{ contact_id: string; name: string; company: string | null;
        email: string | null; record_ref: string; emails: string[] }> = []
      let cursor: string | undefined
      do {
        const page = await reader.list({ tenantId: writer.tenantId, userId: writer.principalId,
          name: [createPayload.first_name, createPayload.last_name].join(' '),
          activeOnly: true, count: 100, ...(cursor ? { cursor } : {}) })
        // A spelling fallback and a continuation forbid negative claims for their own
        // reasons. Source withholding still forbids creating from an apparently empty book.
        const withheld = page.limitations.some(limitation => limitation.includes('withheld from this AI read'))
        const incompleteInitial = !cursor && (!page.coverage.predicate_exhausted ||
          (page.retrieval.name_match === 'whole_word' && !page.coverage.negative_claims_allowed))
        if (withheld || incompleteInitial) return executionError(
          'Could not complete contact duplicate checking; no contact was created.', { operation: 'contact_create' })
        if (page.retrieval.name_match !== 'whole_word') break
        for (const candidate of page.contacts) {
          const contactId = candidate.ref.replace(/^person:/, '')
          if (!await contactIsAiVisible(ctx, writer, contactId)) return executionError(
            'Could not complete contact duplicate checking; no contact was created.', { operation: 'contact_create' })
          const email = candidate.primary_email
          sameName.push({ contact_id: contactId, name: candidate.display_name,
            company: candidate.company, email: email ? `${email.slice(0, 1)}***@${email.split('@')[1]}` : null,
            record_ref: contactRef(contactId), emails: candidate.emails })
        }
        cursor = page.continuation.token ?? undefined
        if (page.coverage.has_more && !cursor) throw new Error('Contact duplicate lookup did not supply its continuation.')
      } while (cursor)
      if (sameName.length > 0) {
        const suppliedEmail = createPayload.email ? normalizeChannel('email', createPayload.email) : null
        const suppliedPhone = createPayload.phone?.replace(/\D/g, '') || null
        let distinctEmail = suppliedEmail !== null
        let distinctPhone = suppliedPhone !== null
        if (suppliedEmail || suppliedPhone) {
          for (const candidate of sameName) {
            const channels = await contactChannelService.read(writer.tenantId, candidate.contact_id, writer.principalId)
            if (channels.quality !== 'complete') {
              distinctEmail = false
              distinctPhone = false
              break
            }
            if (suppliedEmail && (candidate.emails.some(email => normalizeChannel('email', email) === suppliedEmail) ||
              channels.channels.some(channel => channel.type === 'email' && channel.valid_to === null &&
                normalizeChannel('email', channel.value_raw) === suppliedEmail))) distinctEmail = false
            if (suppliedPhone && channels.channels.some(channel => channel.type === 'phone' && channel.valid_to === null &&
              channel.value_raw.replace(/\D/g, '') === suppliedPhone)) distinctPhone = false
            if (!distinctEmail && !distinctPhone) break
          }
        }
        if (!distinctEmail && !distinctPhone) return JSON.stringify({
          status: 'existing_contact_candidates', outcome: 'executed_no_effect', ...notStored(createPayload),
          candidates: sameName.map(({ emails: _emails, ...candidate }) => candidate),
        })
      }
      const identityInput = ContactsV2CreateSchema.parse({
        request_id: requestId, idempotency_key: idempotencyKey,
        ...Object.fromEntries(CONTACT_CREATE_FIELDS.filter(field => Object.hasOwn(createPayload, field)).map(field => [field, createPayload[field]])),
      })
      proposedIdentityFields = Object.fromEntries(CONTACT_CREATE_FIELDS
        .filter(field => Object.hasOwn(createPayload, field) && identityInput[field as keyof typeof identityInput] !== undefined)
        .map(field => [field, identityInput[field as keyof typeof identityInput]]))
      mutation = await contactsIdentityService.create(
        identityInput,
        writer.tenantId,
        writer.principalId,
        writer.actorContext,
        undefined,
        { agentId: input.agentId, runId: runtime.runId, stepId: runtime.stepId ?? runtime.toolCallId!,
          sessionId: runtime.sessionId, turnId: runtime.chatTurnId!,
          sources: sourceEvidence }
      )
    } else {
      const updatePayload = payload as ContactUpdatePayload
      const changes = Object.fromEntries(
        CONTACT_IDENTITY_FIELDS.flatMap((field) =>
          Object.hasOwn(updatePayload, field) ? [[field, updatePayload[field]]] : []
        )
      )
      if (Object.keys(changes).length === 0 && !updatePayload.company_id && !updatePayload.company_record && !updatePayload.postal_addresses?.length && !updatePayload.profile_change && !sourceEvidence.length) {
        return validationError('Provide at least one contact field or company_id to update.')
      }
      if (Object.keys(changes).length > 0 || sourceEvidence.length) {
        if (typeof updatePayload.record_version !== 'number') {
          return validationError(
            'Read the exact contact first and include its current record_version before changing identity fields.'
          )
        }
        const identityInput = ContactsV2PatchSchema.parse({
          request_id: requestId,
          idempotency_key: idempotencyKey,
          expected_version: updatePayload.record_version,
          changes,
        })
        proposedIdentityFields = identityInput.changes
        mutation = await contactsIdentityService.patch(
          updatePayload.contact_id,
          identityInput,
          writer.tenantId,
          writer.principalId,
          writer.actorContext,
          { replacementFields, ...(sourceEvidence.length ? { sourceEvidence } : {}) }
        )
      }
    }
  } catch (error) {
    if (error instanceof OperationError && error.code === 'CONTACT_REPLACEMENT_INTENT_REQUIRED') {
      return policyDeniedError(error.message)
    }
    return staleContact(error) ?? executionError(failedMutationMessage(error), {
      operation: isCreate ? 'contact_create' : 'contact_update',
    })
  }

  let contactId = isCreate ? null : (payload as ContactUpdatePayload).contact_id
  if (mutation) {
    if (mutation.state !== 'applied' || !mutation.contact?.id) {
      return executionError('The contact service did not confirm an applied contact mutation.', {
        mutation_state: mutation.state,
        contact_ref: mutation.contact?.id ?? null,
      })
    }
    contactId = mutation.contact.id
  }
  if (!contactId) {
    return executionError('The contact service did not return the created contact ID.')
  }

  const addressReceipts: unknown[] = []
  const confirmedAddresses: NonNullable<ContactCreatePayload['postal_addresses']> = []
  let companyLink: CompanyLinkRow | null = null
  const skippedFields: string[] = []
  const profileResult = { stored: [] as string[] }
  const committedFields = (): Record<string, unknown> => ({
    // Only a confirmed applied identity transaction makes these parsed fields committed.
    ...(mutation?.state === 'applied' ? proposedIdentityFields : {}),
    ...(confirmedAddresses.length ? { postal_addresses: confirmedAddresses } : {}),
    ...(companyLink ? { company_id: companyLink.company_id } : {}),
    ...(companyLink && Object.hasOwn(payload, 'role_title') && companyLink.role === payload.role_title
      ? { role_title: companyLink.role } : {}),
    ...Object.fromEntries(profileResult.stored.map(name => [name, (payload.profile_change as Record<string, unknown>)[name] ?? payload.profile_change!.address_changes])),
  })
  if (payload.postal_addresses?.length) {
    try {
      // Addresses are additive canonical writes with their own observations/audit. Retried identity
      // receipts cannot repeat an address: compare the canonical current address value before adding.
      if (!await contactIsAiVisible(ctx, writer, contactId)) throw new Error('The contact is not available in this AI context.')
      let observedVersion = !isCreate && !mutation ? (payload as ContactUpdatePayload).record_version : undefined
      for (const address of payload.postal_addresses) {
        const current = await contactChannelService.read(writer.tenantId, contactId, writer.principalId)
        if (typeof current.record_version !== 'number')
          throw new Error('Current contact address version is unavailable.')
        if (current.postal_addresses.some(item => item.value_raw.trim() === address.value_raw.trim())) continue
        if (observedVersion !== undefined && current.record_version !== observedVersion)
          throw new OperationError('Contact version changed before adding its address.', 'VERSION_CONFLICT', 409)
        const addressResult = await contactChannelWriter.addAddress({ tenantId: writer.tenantId,
          principalId: writer.principalId, actor: writer.actorContext,
          observationOrigin: { sourceRef: `agent_run:${runtime.runId}`, authority: 'unknown', confirmation: 'unknown' } },
          contactId, { ...address, expected_version: current.record_version })
        addressReceipts.push(addressResult)
        if (addressResult.state === 'added') confirmedAddresses.push(address)
        observedVersion = addressResult.record_version
      }
    } catch (error) {
      const committed = Boolean(mutation) || addressReceipts.length > 0
      return executionError(committed
        ? `Some requested contact changes for ${contactRef(contactId)} were committed, but its postal addresses were not fully saved. Re-read this contact and finish the missing additive addresses; do not create another contact.`
        : `No requested postal address was saved for ${contactRef(contactId)}. Re-read this contact and finish the missing additive addresses; do not create another contact.`,
        { outcome: committed ? 'contact_partially_saved_address_write_failed' : 'address_write_failed',
          contact_ref: contactRef(contactId), postal_address_receipts: addressReceipts,
          committed_fields: committedFields(),
          ...(companyLink ? {company_link_id:companyLink.id} : {}),
          failure_code: error instanceof Error ? error.message : 'ADDRESS_WRITE_FAILED' },
        undefined, { runtimeRetryable: true, plannerRetryable: true })
    }
  }

  if (payload.profile_change) {
    try {
      if (!await contactIsAiVisible(ctx, writer, contactId)) throw new Error('The contact is not available in this AI context.')
      // Without a step before it the contact has to be the one that was read.
      const observed = !isCreate && !mutation && !addressReceipts.length ? (payload as ContactUpdatePayload).record_version : undefined
      await writeContactProfile(writer, { tenantId: writer.tenantId, principalId: writer.principalId, actor: writer.actorContext,
        observationOrigin: { sourceRef: `agent_run:${runtime.runId}`, authority: 'unknown', confirmation: 'unknown' } },
        contactId, payload.profile_change, observed, profileResult)
    } catch (error) {
      const committed = Boolean(mutation) || addressReceipts.length > 0 || profileResult.stored.length > 0
      const reason = error instanceof Error ? error.message : 'The write failed.'
      const saved = Object.keys(committedFields())
      if (!committed) return staleContact(error) ?? validationError(`${reason} Nothing was changed.`)
      return executionError(`${reason} Saved on ${contactRef(contactId)}: ${saved.join(', ') || 'the identity fields'}. Not saved: ${Object.keys(payload.profile_change).filter(name => !profileResult.stored.includes(name)).join(', ') || 'the rest of the lists'}. Read the contact and send only what is missing; do not create another contact.`,
        { outcome: 'contact_partially_saved', contact_ref: contactRef(contactId), committed_fields: committedFields() },
        undefined, { runtimeRetryable: false, plannerRetryable: true })
    }
  }

  let companyId = payload.company_id ?? matchedCompanyId
  if (companyId || payload.company_record) {
    try {
      if (!companyId && payload.company_record) {
        const { companyService } = await import('../../../../services/CompanyService')
        const record = payload.company_record
        try {
          const company = await companyService.create({ tenant_id: writer.tenantId, name: record.name.trim(),
            ...(record.website ? { website: record.website } : {}), ...(record.uid ? { vat_id: record.uid } : {}),
            metadata: { source: 'canonical-agent', agent_id: input.agentId, run_id: runtime.runId,
              step_id: runtime.stepId ?? runtime.toolCallId, source_ref: contactFieldProvenance(input)?.company_record?.source_ref } },
            { ...writer.actorContext, principalUserId: writer.principalId })
          companyId = company.id
        } catch (error) {
          // CompanyService serializes exact-name creation. Reuse its concurrent winner only.
          if (!(error instanceof OperationError) || error.code !== 'COMPANY_NAME_EXISTS') throw error
          const winners = (await companyService.list(writer.tenantId, 'all')).filter(company =>
            String(company.name ?? '').trim().toLocaleLowerCase() === record.name.trim().toLocaleLowerCase())
          if (winners.length !== 1) throw error
          companyId = winners[0].id
          if (!await companyIsAiVisible(ctx, writer, companyId!)) throw new Error('The matched company is not available in this AI context.')
        }
      }
      if (!companyId) throw new Error('The company service did not return a company ID.')
      const service = getContactRelationWriteService()
      const evidenceFill = Boolean(payload.company_id || payload.company_record || Object.hasOwn(payload, 'role_title'))
      const assignment = {company_id:companyId, ...(evidenceFill ? {is_primary:true} : {}),
        ...(Object.hasOwn(payload,'role_title') ? {role:payload.role_title} : {})}
      let link = evidenceFill
        ? await service.ensureCompanyForPrincipal(writer, contactId, assignment, {preserveOtherPrimary:true})
        : await service.ensureCompanyForPrincipal(writer, contactId, assignment)
      companyLink = link // ensure may already have committed before a later role update fails.
      if (Object.hasOwn(payload, 'role_title') && link.role !== payload.role_title) {
        if (link.role?.trim()) skippedFields.push('role_title')
        else link = await service.updateCompanyLinkForPrincipal(writer, contactId, link.id,
          { role: payload.role_title, expected_version: link.version })
      }
      companyLink = link
    } catch (error) {
      return executionError(
        `The contact ${contactRef(contactId)} was saved, but the requested company association failed. Retry this same tool step or link company ${companyId} to the existing contact; do not create a second contact.`,
        {
          outcome: 'contact_saved_company_link_failed',
          contact_ref: contactRef(contactId),
          committed_fields: committedFields(),
          ...(companyLink ? {company_link_id:companyLink.id} : {}),
          ...(payload.company_record && companyId ? { unrecorded_additional_commits: true } : {}),
          company_id: companyId,
          failure_code:
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'COMPANY_LINK_FAILED',
        },
        undefined,
        { runtimeRetryable: true, plannerRetryable: true }
      )
    }
  }

  // Address writes (and any subsequent company link) advance the contact version. Return the
  // canonical final identity rather than the older identity-mutation receipt as the current state.
  let finalIdentity = mutation?.contact ?? null
  if (addressReceipts.length || profileResult.stored.length || (companyLink && (payload.company_id || payload.company_record || Object.hasOwn(payload, 'role_title')))) {
    try {
      if (!await contactIsAiVisible(ctx, writer, contactId)) throw new Error('The contact is no longer available in this AI context.')
      const detail = await contactsIdentityService.getDetails(contactId, writer.tenantId, writer.principalId,
        requestId, { tenantRole: writer.tenantRole, canWrite: true })
      finalIdentity = detail.data
    } catch {
      return executionError(`The recorded contact changes for ${contactRef(contactId)} were committed, but their final contact state could not be read. Read the existing contact; do not create another one.`,
        { outcome: 'contact_saved_readback_unavailable', contact_ref: contactRef(contactId),
          committed_fields: committedFields(),
          ...(companyLink ? {company_link_id:companyLink.id} : {}), postal_address_receipts: addressReceipts,
          ...(payload.company_record && companyLink ? { unrecorded_additional_commits: true } : {}) },
        undefined, { runtimeRetryable: true, plannerRetryable: true })
    }
  }
  const contactState = finalIdentity && typeof finalIdentity.record_version === 'number' ? {
    id: finalIdentity.id,
    record_version: finalIdentity.record_version,
    first_name: finalIdentity.first_name,
    last_name: finalIdentity.last_name,
    title_before: finalIdentity.title_before, title_after: finalIdentity.title_after,
    linkedin_url: finalIdentity.linkedin_url,
    gender: finalIdentity.gender, preferred_language: finalIdentity.preferred_language,
    notes: finalIdentity.notes,
    formality: finalIdentity.formality,
    channels: finalIdentity.channels,
    ...(addressReceipts.length || payload.profile_change?.address_changes ? { postal_addresses: finalIdentity.postal_addresses } : {}),
    ...(payload.profile_change?.business_relationship !== undefined ? { business_relationship: payload.profile_change.business_relationship } : {}),
    ...(payload.profile_change?.is_active !== undefined ? { is_active: payload.profile_change.is_active } : {}),
    lifecycle: finalIdentity.lifecycle,
    updated_at: finalIdentity.updated_at,
  } : null
  return JSON.stringify(
    {
      status: isCreate ? 'created' : 'updated',
      ...(skippedFields.length ? { skipped_fields: skippedFields, skip_reason: 'existing_contact_values_preserved' } : {}),
      ...(addressReceipts.length ? { postal_address_receipts: addressReceipts } : {}),
      contact_id: contactId,
      record_ref: contactRef(contactId),
      state_after: contactState || companyLink ? {
        ...(contactState ? { contact: contactState } : {}),
        ...(companyLink ? { company_link: companyLink } : {}),
      } : null,
      ...(companyLink ? { company_link: { id: companyLink.id, company_id: companyLink.company_id } } : {}),
    },
    null,
    2
  )
}
