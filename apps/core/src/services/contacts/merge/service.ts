import { randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { getDatabase, type Database, type ContactTable } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import { auditLogService } from '../../logging/AuditLogService'
import type { NotificationOrigin } from '../../NotificationService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import type { ContactRelationPrincipalContext } from '../relations/ContactRelationWriteService'
import { contactRefreshEntityJobsEnabled } from '../refreshEntityJobsSetting'
import {
  buildMergePlan,
  fieldValue,
  previewMerge,
  type FieldPath,
  type MergeContact,
  type MergePlan,
} from './preview'
import { ContactMergeError, digest, mergeActor, mergePrincipalActor, orderedGroup, verifyPreview } from './types'
import { recordMergeActivity } from './job-activity'

export interface MergeGroupInput {
  target_contact_id: string
  source_contact_ids: string[]
  preview_token: string
  field_choices: Partial<Record<FieldPath, string>>
}

export interface MergeGroupResult {
  state: 'applied' | 'failed'
  target_contact_id: string
  source_contact_ids: string[]
  redirect_ids?: string[]
  target_version?: number
  refresh_job_ids?: string[]
  reason?: string
}

interface OperationRow {
  id: string
  request_hash: string
  result: { state: 'running' | 'complete'; groups: Array<MergeGroupResult | null> } | null
}

/** A receipt identifies the caller's decision, independently of a short-lived preview token. */
export function mergeIntentHash(
  groups: ReadonlyArray<
    Pick<MergeGroupInput, 'target_contact_id' | 'source_contact_ids' | 'field_choices'>
  >
) {
  return digest(
    groups.map((group) => ({
      target_contact_id: group.target_contact_id,
      source_contact_ids: [...group.source_contact_ids].sort(),
      field_choices: Object.fromEntries(
        Object.entries(group.field_choices).sort(([a], [b]) => a.localeCompare(b))
      ),
    }))
  )
}

function valuePresent(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '' && value !== 'unknown'
}

export function resolveFields(plan: MergePlan, choices: Partial<Record<FieldPath, string>>) {
  const rows = [plan.target_contact, ...plan.source_contacts]
  const fields: Record<string, unknown> = {}
  for (const field of [
    'first_name',
    'last_name',
    'title_before',
    'title_after',
    'nickname',
    'linkedin_url',
    'preferred_language',
    'formality',
    'gender',
    'notes',
    'contacts.email',
    'contacts.phone',
    'contacts.role',
    'contacts.organization',
  ] as FieldPath[]) {
    const conflict = plan.field_conflicts.find((item) => item.field === field)
    const selectedId = choices[field]
    if (
      conflict &&
      (!selectedId || !conflict.values.some((item) => item.contact_id === selectedId))
    ) {
      throw new ContactMergeError('unresolved_conflict')
    }
    if (!conflict && selectedId) throw new ContactMergeError('invalid_request')
    const selected = conflict
      ? rows.find((row) => row.id === selectedId)!
      : rows.find((row) => valuePresent(fieldValue(row, field)))
    fields[field] = selected ? fieldValue(selected, field) : null
  }
  return fields
}

function channelValue(entry: unknown, keys: readonly string[]): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  if (!entry || typeof entry !== 'object') return null
  for (const key of keys) {
    const value = (entry as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/**
 * A merged-away contact is no longer listed or looked up, so every e-mail address and phone
 * number any merged contact had stays on the survivor: the chosen one as primary, every other
 * one as a secondary entry. Nothing a person could find the contact by is silently dropped.
 */
export function carryChannels(
  contacts: Record<string, unknown>,
  rows: readonly Pick<MergeContact, 'contacts'>[]
): Record<string, unknown> {
  const next = { ...contacts }
  for (const [primary, list, keys, normalize] of [
    ['email', 'emails', ['value', 'email', 'address'], (value: string) => value.toLowerCase()],
    ['phone', 'phones', ['value', 'number', 'phone'], (value: string) => value.replace(/\s+/g, '')],
  ] as const) {
    const existing = Array.isArray(next[list]) ? [...(next[list] as unknown[])] : []
    const seen = new Set(
      [next[primary], ...existing]
        .map((entry) => channelValue(entry, keys))
        .filter((value): value is string => value !== null)
        .map(normalize)
    )
    for (const row of rows) {
      const own = row.contacts ?? {}
      const candidates = [
        own[primary],
        ...(Array.isArray(own[list]) ? (own[list] as unknown[]) : []),
      ]
      for (const candidate of candidates) {
        const value = channelValue(candidate, keys)
        if (!value || seen.has(normalize(value))) continue
        seen.add(normalize(value))
        existing.push({ label: 'Secondary', value })
      }
    }
    if (existing.length) next[list] = existing
  }
  return next
}

function mergeTags(rows: readonly MergeContact[]) {
  const groups: Record<string, string[]> = {}
  for (const row of rows) {
    for (const [key, values] of Object.entries(row.tags ?? {})) {
      if (!Array.isArray(values)) continue
      groups[key] = [
        ...new Set([
          ...(groups[key] ?? []),
          ...values.filter((v): v is string => typeof v === 'string'),
        ]),
      ]
    }
  }
  return groups
}

async function queueRefresh(
  trx: Transaction<Database>,
  tenantId: string,
  userId: string,
  contactId: string
) {
  const id = randomUUID()
  const now = new Date()
  await trx
    .insertInto('ai_knowledge_job')
    .values({
      id,
      tenant_id: tenantId,
      user_id: userId,
      job_type: 'refresh_entity',
      entity_type: 'contact',
      entity_id: contactId,
      status: 'pending',
      progress_percentage: 0,
      processed_items: 0,
      total_items: 1,
      error_message: null,
      metadata_json: { source: 'contacts.merge' },
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
    })
    .execute()
  return id
}

/**
 * Source rows remain as historical identities; the redirect is the active resolution. The v2
 * channel, native source, label, favourite, address and relation links are copied to the target
 * (the source's rows stay as evidence). Generic source links move without changing their source
 * identity. The legacy company, hat, project, initiative, message-link,
 * thread-participant and task rows move to it, because their many readers do not resolve merges.
 * `MERGE_RELINKED_REFERENCES` names exactly these; everything else stays on the source and the
 * preview reports it as `preserve_historical_source`.
 */
export async function transferLinks(
  trx: Transaction<Database>,
  tenantId: string,
  targetId: string,
  sourceIds: readonly string[]
) {
  const ids = sql.join(sourceIds.map((id) => sql`${id}::uuid`))
  await sql`
    insert into public.contact_channel_link
      (tenant_id, person_id, contact_point_id, type, value_raw, label, is_primary,
       verified, ambiguous, valid_from)
    select tenant_id, ${targetId}::uuid, contact_point_id, type, value_raw, label,
      false, verified, ambiguous, now()
    from public.contact_channel_link
    where tenant_id = ${tenantId}::uuid and person_id in (${ids}) and valid_to is null
    on conflict do nothing
  `.execute(trx)
  await sql`
    insert into public.contact_source_link
      (tenant_id, person_id, external_contact_id, uconnector_record_id, source_account_id,
       source_object_id, source_provider, name_quality)
    select tenant_id, ${targetId}::uuid, external_contact_id, null, source_account_id,
      source_object_id, source_provider, name_quality
    from public.contact_source_link
    where tenant_id = ${tenantId}::uuid and person_id in (${ids})
      and external_contact_id is not null and unlinked_at is null
    on conflict do nothing
  `.execute(trx)

  // A generic connector record has one canonical Contact link per tenant. Move that exact
  // provenance row to the survivor instead of copying it and violating the source uniqueness
  // rule. The trigger permits this same-source person reassignment after revocation; changing
  // source identity still requires an active source. AI visibility continues to use live policy.
  const movedGenericSources = await sql<{ id: string }>`
    update public.contact_source_link
    set person_id = ${targetId}::uuid
    where tenant_id = ${tenantId}::uuid
      and person_id in (${ids})
      and uconnector_record_id is not null and unlinked_at is null
    returning id::text
  `.execute(trx)
  const movedGenericSourceIds = movedGenericSources.rows.map((row) => row.id)
  if (movedGenericSourceIds.length > 0) {
    // Keep provider observations attached to the same source_link row while aligning their
    // canonical person with the moved link. Manual observations have no source_link_id and stay
    // on the historical source Contact untouched.
    await sql`
      update public.contact_field_observation
      set person_id = ${targetId}::uuid
      where tenant_id = ${tenantId}::uuid
        and person_id in (${ids})
        and source_link_id in (${sql.join(movedGenericSourceIds.map((id) => sql`${id}::uuid`))})
    `.execute(trx)
  }
  await sql`
    insert into public.contact_label_membership
      (tenant_id, contact_id, label_id, source, actor_id)
    select tenant_id, ${targetId}::uuid, label_id, source, actor_id
    from public.contact_label_membership
    where tenant_id = ${tenantId}::uuid and contact_id in (${ids})
    on conflict do nothing
  `.execute(trx)
  await sql`
    insert into public.contact_favourite
      (tenant_id, user_id, contact_id, is_favourite)
    select tenant_id, user_id, ${targetId}::uuid, bool_or(is_favourite)
    from public.contact_favourite
    where tenant_id = ${tenantId}::uuid and contact_id in (${ids})
    group by tenant_id, user_id
    on conflict (tenant_id, user_id, contact_id) do update
      set is_favourite = contact_favourite.is_favourite or excluded.is_favourite,
        record_version = contact_favourite.record_version + 1, updated_at = now()
  `.execute(trx)
  await sql`
    insert into public.contact_postal_address
      (tenant_id, person_id, value_raw, line_1, line_2, locality, region, postal_code,
       country_code, label, is_primary, valid_from)
    select tenant_id, ${targetId}::uuid, value_raw, line_1, line_2, locality, region,
      postal_code, country_code, label, false, now()
    from public.contact_postal_address
    where tenant_id = ${tenantId}::uuid and person_id in (${ids}) and valid_to is null
    on conflict do nothing
  `.execute(trx)
  // The source edges stay as evidence; active resolution also gets target edges.
  await sql`
    with proposed as (
      select distinct
        case when r.contact_id in (${ids}) then ${targetId}::uuid else r.contact_id end as contact_id,
        case when r.related_contact_id in (${ids}) then ${targetId}::uuid else r.related_contact_id end as related_contact_id,
        r.type, r.weight, r.source_interaction_id, r.notes
      from public.contact_relation r
      join public.contact a on a.id = r.contact_id and a.tenant_id = ${tenantId}::uuid
      join public.contact b on b.id = r.related_contact_id and b.tenant_id = ${tenantId}::uuid
      where r.tenant_id = ${tenantId}::uuid and
        (r.contact_id in (${ids}) or r.related_contact_id in (${ids}))
    )
    insert into public.contact_relation
      (tenant_id, contact_id, related_contact_id, type, weight, source_interaction_id, notes)
    select ${tenantId}::uuid, p.contact_id, p.related_contact_id, p.type, p.weight,
      p.source_interaction_id, p.notes from proposed p
    where p.contact_id <> p.related_contact_id
    on conflict do nothing
  `.execute(trx)
  // Companies, hats, projects, initiatives and message links move to the target, one row per
  // relation: the legacy readers of these tables do not resolve merges, so a moved row leaves no
  // merged-away contact listed there. A relation the target already holds stays on the source as
  // a redundant historical row. A moved row never becomes the target's primary one.
  await sql`
    update public.contact_company moved
    set contact_id = ${targetId}::uuid, is_primary = false, updated_at = now()
    where moved.id in (
      select distinct on (candidate.company_id) candidate.id
      from public.contact_company candidate
      where candidate.tenant_id = ${tenantId}::uuid and candidate.contact_id in (${ids})
        and not exists (select 1 from public.contact_company held
          where held.contact_id = ${targetId}::uuid and held.company_id = candidate.company_id)
      order by candidate.company_id, candidate.is_current desc, candidate.updated_at desc,
        candidate.id
    )
  `.execute(trx)
  await sql`
    update public.contact_hats moved
    set contact_id = ${targetId}::uuid, is_primary = false
    where moved.tenant_id = ${tenantId}::uuid and (moved.contact_id, moved.hat_id) in (
      select distinct on (candidate.hat_id) candidate.contact_id, candidate.hat_id
      from public.contact_hats candidate
      where candidate.tenant_id = ${tenantId}::uuid and candidate.contact_id in (${ids})
        and not exists (select 1 from public.contact_hats held
          where held.contact_id = ${targetId}::uuid and held.hat_id = candidate.hat_id)
      order by candidate.hat_id, candidate.is_active desc, candidate.contact_id
    )
  `.execute(trx)
  await sql`
    update public.hat_links moved set entity_id = ${targetId}::uuid
    where moved.id in (
      select distinct on (candidate.hat_id, candidate.entity_type, coalesce(candidate.tag, ''))
        candidate.id
      from public.hat_links candidate
      where candidate.tenant_id = ${tenantId}::uuid
        and candidate.entity_type in ('person', 'contact') and candidate.entity_id in (${ids})
        and not exists (select 1 from public.hat_links held
          where held.hat_id = candidate.hat_id and held.entity_type = candidate.entity_type
            and held.entity_id = ${targetId}::uuid
            and coalesce(held.tag, '') = coalesce(candidate.tag, ''))
      order by candidate.hat_id, candidate.entity_type, coalesce(candidate.tag, ''),
        candidate.created_at, candidate.id
    )
  `.execute(trx)
  await sql`
    update public.contact_project moved set contact_id = ${targetId}::uuid
    where moved.id in (
      select distinct on (candidate.project_id) candidate.id
      from public.contact_project candidate
      where candidate.tenant_id = ${tenantId}::uuid and candidate.contact_id in (${ids})
        and not exists (select 1 from public.contact_project held
          where held.contact_id = ${targetId}::uuid and held.project_id = candidate.project_id)
      order by candidate.project_id, candidate.created_at, candidate.id
    )
  `.execute(trx)
  await sql`
    update public.initiative_stakeholder moved set person_id = ${targetId}::uuid
    from public.initiative i
    where i.id = moved.initiative_id and i.tenant_id = ${tenantId}::uuid
      and (moved.initiative_id, moved.person_id) in (
        select distinct on (candidate.initiative_id) candidate.initiative_id, candidate.person_id
        from public.initiative_stakeholder candidate
        where candidate.person_id in (${ids})
          and not exists (select 1 from public.initiative_stakeholder held
            where held.initiative_id = candidate.initiative_id
              and held.person_id = ${targetId}::uuid)
        order by candidate.initiative_id, candidate.influence desc nulls last, candidate.person_id
      )
  `.execute(trx)
  // Mail: message links and thread participation follow the surviving contact.
  await sql`
    update public.email_contact_link moved set contact_id = ${targetId}::uuid
    where moved.tenant_id = ${tenantId}::uuid
      and (moved.email_message_id, moved.link_role, moved.contact_id) in (
        select distinct on (candidate.email_message_id, candidate.link_role)
          candidate.email_message_id, candidate.link_role, candidate.contact_id
        from public.email_contact_link candidate
        where candidate.tenant_id = ${tenantId}::uuid and candidate.contact_id in (${ids})
          and not exists (select 1 from public.email_contact_link held
            where held.tenant_id = ${tenantId}::uuid
              and held.email_message_id = candidate.email_message_id
              and held.link_role = candidate.link_role and held.contact_id = ${targetId}::uuid)
        order by candidate.email_message_id, candidate.link_role, candidate.confidence desc,
          candidate.contact_id
      )
  `.execute(trx)
  await sql`
    update public.thread_participant tp set contact_id = ${targetId}::uuid, updated_at = now()
    from public.email_thread et
    where tp.thread_id = et.id and et.tenant_id = ${tenantId}::uuid
      and tp.contact_id in (${ids})
  `.execute(trx)
  // Tasks are workspace records that name one contact: they follow the surviving contact.
  await sql`
    update public.task set person_id = ${targetId}::uuid, updated_at = now()
    where tenant_id = ${tenantId}::uuid and person_id in (${ids})
  `.execute(trx)
}

export class ContactMergeService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async preview(request: FastifyRequest, targetId: string, sourceIds: string[]) {
    const { tenantId, userId } = mergeActor(request)
    return previewMerge(this.db, tenantId, userId, targetId, sourceIds)
  }

  /** The authenticated chat principal uses the same preview and signed version claims. */
  async previewForPrincipal(
    principal: ContactRelationPrincipalContext,
    targetId: string,
    sourceIds: string[]
  ) {
    const { tenantId, userId } = mergePrincipalActor(principal)
    return previewMerge(this.db, tenantId, userId, targetId, sourceIds)
  }

  async confirm(request: FastifyRequest, requestKey: string, groups: MergeGroupInput[]) {
    const { tenantId, userId } = mergeActor(request, true)
    return this.confirmResolved(tenantId, userId, getRequestActorContext(request, 'api'), requestKey, groups)
  }

  /** Reuses the UI merge transaction, conflict choices, receipt, audit and redirects. */
  async confirmForPrincipal(
    principal: ContactRelationPrincipalContext,
    requestKey: string,
    groups: MergeGroupInput[]
  ) {
    const { tenantId, userId } = mergePrincipalActor(principal, true)
    return this.confirmResolved(tenantId, userId, principal.actorContext, requestKey, groups, principal.notificationOrigin)
  }

  private async confirmResolved(
    tenantId: string,
    userId: string,
    actorContext: RequestActorContext,
    requestKey: string,
    groups: MergeGroupInput[],
    origin?: NotificationOrigin
  ) {
    if (!requestKey.trim() || requestKey.length > 200 || groups.length < 1 || groups.length > 50)
      throw new ContactMergeError('invalid_request')
    const requestHash = mergeIntentHash(groups)
    const operation = await this.db.transaction().execute(async (trx) => {
      await sql`
        insert into public.contact_merge_operation
          (tenant_id, actor_id, request_key, request_hash, result)
        values (${tenantId}::uuid, ${userId}::uuid, ${requestKey}, ${requestHash},
          ${JSON.stringify({ state: 'running', groups: groups.map(() => null) })}::jsonb)
        on conflict (tenant_id, actor_id, request_key) do nothing
      `.execute(trx)
      return (
        await sql<OperationRow>`select id, request_hash, result
        from public.contact_merge_operation where tenant_id = ${tenantId}::uuid
          and actor_id = ${userId}::uuid and request_key = ${requestKey}`.execute(trx)
      ).rows[0]!
    })
    if (operation.request_hash !== requestHash) throw new ContactMergeError('request_conflict')
    if (operation.result?.state === 'complete')
      return { operation_id: operation.id, ...operation.result }
    const refreshJobsEnabled = await contactRefreshEntityJobsEnabled(tenantId)
    // The bell knows a merge is running; its end reports what the receipt recorded.
    await recordMergeActivity({
      origin,
      tenantId,
      userId,
      operationId: operation.id,
      phase: 'running',
      groups: groups.length,
    })
    for (const [index, group] of groups.entries()) {
      try {
        await this.db.transaction().execute(async (trx) => {
          await sql`set local lock_timeout = '3s'`.execute(trx)
          const receipt = (
            await sql<OperationRow>`select id, request_hash, result
            from public.contact_merge_operation where id = ${operation.id}::uuid
              and tenant_id = ${tenantId}::uuid for update`.execute(trx)
          ).rows[0]!
          if (receipt.result?.groups[index]) return
          const claim = verifyPreview(group.preview_token, tenantId, userId)
          const ids = orderedGroup(group.target_contact_id, group.source_contact_ids)
          if (
            claim.targetId !== group.target_contact_id ||
            digest(claim.sourceIds) !== digest([...group.source_contact_ids].sort())
          ) {
            throw new ContactMergeError('stale_preview')
          }
          // One row at a time and always by UUID order: opposing merges use the same lock order.
          for (const id of ids) {
            const locked = (
              await sql<{ id: string; record_version: number }>`
              select id, record_version from public.contact
              where tenant_id = ${tenantId}::uuid and id = ${id}::uuid for update
            `.execute(trx)
            ).rows[0]
            if (!locked) throw new ContactMergeError('not_found')
            if (locked.record_version !== claim.versions[id])
              throw new ContactMergeError('stale_preview')
          }
          const plan = await buildMergePlan(
            trx,
            tenantId,
            group.target_contact_id,
            group.source_contact_ids
          )
          if (plan.digest !== claim.digest) throw new ContactMergeError('stale_preview')
          const fields = resolveFields(plan, group.field_choices)
          const target = plan.target_contact
          const sourceIds = plan.source_contacts.map((source) => source.id)
          const chosen: Record<string, unknown> = { ...(target.contacts ?? {}) }
          for (const key of ['email', 'phone', 'role', 'organization'])
            chosen[key] = fields[`contacts.${key}`]
          const contacts = carryChannels(chosen, [target, ...plan.source_contacts])
          const metadata = {
            ...(target.metadata ?? {}),
            merged_from_contact_ids: [
              ...new Set([
                ...((Array.isArray(target.metadata?.merged_from_contact_ids)
                  ? target.metadata.merged_from_contact_ids
                  : []) as string[]),
                ...sourceIds,
              ]),
            ],
            merge_history: [
              ...((Array.isArray(target.metadata?.merge_history)
                ? target.metadata.merge_history
                : []) as unknown[]),
              { operation_id: operation.id, source_contact_ids: sourceIds },
            ],
          }
          const updated = (
            await sql<{ record_version: number }>`
            update public.contact set
              first_name = ${fields.first_name}::text, last_name = ${fields.last_name}::text,
              title_before = ${fields.title_before}::text, title_after = ${fields.title_after}::text,
              nickname = ${fields.nickname}::text, linkedin_url = ${fields.linkedin_url}::text,
              preferred_language = ${fields.preferred_language}::text,
              formality = ${fields.formality}::text, gender = ${fields.gender}::text,
              notes = ${fields.notes}::text, contacts = ${JSON.stringify(contacts)}::jsonb,
              tags = ${JSON.stringify(mergeTags([target, ...plan.source_contacts]))}::jsonb,
              metadata = ${JSON.stringify(metadata)}::jsonb, updated_at = now()
            where tenant_id = ${tenantId}::uuid and id = ${target.id}::uuid
              and record_version = ${plan.versions[target.id]}
            returning record_version
          `.execute(trx)
          ).rows[0]
          if (!updated) throw new ContactMergeError('stale_preview')
          await transferLinks(trx, tenantId, target.id, sourceIds)
          for (const source of plan.source_contacts) {
            const sourceMetadata = {
              ...(source.metadata ?? {}),
              merged_into_contact_id: target.id,
              merge_operation_id: operation.id,
            }
            const changed = (
              await sql<{ id: string }>`
              update public.contact set metadata = ${JSON.stringify(sourceMetadata)}::jsonb, updated_at = now()
              where tenant_id = ${tenantId}::uuid and id = ${source.id}::uuid
                and record_version = ${source.record_version} returning id
            `.execute(trx)
            ).rows[0]
            if (!changed) throw new ContactMergeError('stale_preview')
            await sql`
              insert into public.contact_merge_redirect
                (tenant_id, source_id, target_id, operation_id, source_version, target_version)
              values (${tenantId}::uuid, ${source.id}::uuid, ${target.id}::uuid,
                ${operation.id}::uuid, ${source.record_version}, ${updated.record_version})
            `.execute(trx)
          }
          await auditLogService.logMutation(
            trx,
            resolveMutationContext(tenantId, {
              ...actorContext,
              actorType: 'user',
              actorId: userId,
            }),
            {
              action: 'update',
              entityType: 'contact',
              entityId: target.id,
              revisions: [
                {
                  tableName: 'contact',
                  recordPk: target.id,
                  op: 'U',
                  before: target as unknown as Record<string, unknown>,
                  after: {
                    ...target,
                    ...fields,
                    contacts,
                    metadata,
                    record_version: updated.record_version,
                  },
                },
              ],
            }
          )
          const jobs = []
          if (refreshJobsEnabled) {
            for (const id of ids) jobs.push(await queueRefresh(trx, tenantId, userId, id))
          }
          const { AtomicUnitRelinkService } = await import('../../atomic-units/AtomicUnitRelinkService')
          // Durable job commits with the redirect; the existing worker can execute only after commit.
          await new AtomicUnitRelinkService(trx).enqueue(tenantId, { kind: 'contact',
            objectId: target.id, sourceContactIds: sourceIds, operationId: operation.id })
          const result: MergeGroupResult = {
            state: 'applied',
            target_contact_id: target.id,
            source_contact_ids: sourceIds,
            redirect_ids: sourceIds,
            target_version: updated.record_version,
            refresh_job_ids: jobs,
          }
          const outcomes = [...(receipt.result?.groups ?? groups.map(() => null))]
          outcomes[index] = result
          await sql`update public.contact_merge_operation
            set result = ${JSON.stringify({ state: 'running', groups: outcomes })}::jsonb
            where id = ${operation.id}::uuid and tenant_id = ${tenantId}::uuid`.execute(trx)
        })
      } catch (error) {
        const reason = error instanceof ContactMergeError ? error.code : 'failed'
        await this.db.transaction().execute(async (trx) => {
          const receipt = (
            await sql<OperationRow>`select result from public.contact_merge_operation
            where id = ${operation.id}::uuid and tenant_id = ${tenantId}::uuid for update`.execute(
              trx
            )
          ).rows[0]!
          if (receipt.result?.groups[index]) return
          const outcomes = [...(receipt.result?.groups ?? groups.map(() => null))]
          outcomes[index] = {
            state: 'failed',
            target_contact_id: group.target_contact_id,
            source_contact_ids: group.source_contact_ids,
            reason,
          }
          await sql`update public.contact_merge_operation
            set result = ${JSON.stringify({ state: 'running', groups: outcomes })}::jsonb
            where id = ${operation.id}::uuid and tenant_id = ${tenantId}::uuid`.execute(trx)
        })
      }
    }
    const finished = await this.db.transaction().execute(async (trx) => {
      const receipt = (
        await sql<OperationRow>`select result from public.contact_merge_operation
        where id = ${operation.id}::uuid and tenant_id = ${tenantId}::uuid for update`.execute(trx)
      ).rows[0]!
      const result = { state: 'complete' as const, groups: receipt.result?.groups ?? [] }
      await sql`update public.contact_merge_operation set result = ${JSON.stringify(result)}::jsonb
        where id = ${operation.id}::uuid and tenant_id = ${tenantId}::uuid`.execute(trx)
      return { operation_id: operation.id, ...result }
    })
    const applied = finished.groups.filter((group) => group?.state === 'applied')
    await recordMergeActivity({
      origin,
      tenantId,
      userId,
      operationId: operation.id,
      phase: 'finished',
      groups: finished.groups.length,
      applied: applied.length,
      failed: finished.groups.length - applied.length,
      targetContactId: applied[0]?.target_contact_id ?? null,
    })
    return finished
  }

  /** A1-owned legacy endpoint delegates here; ambiguity still requires explicit field choices. */
  async mergeLegacy(
    request: FastifyRequest,
    sourceContactId: string,
    targetContactId: string
  ): Promise<Selectable<ContactTable>> {
    const { tenantId, userId } = mergeActor(request, true)
    const requestKey = `legacy:${sourceContactId}:${targetContactId}`
    const intent = [
      {
        target_contact_id: targetContactId,
        source_contact_ids: [sourceContactId],
        field_choices: {},
      },
    ]
    const previous = (
      await sql<OperationRow>`select id, request_hash, result
      from public.contact_merge_operation where tenant_id = ${tenantId}::uuid
        and actor_id = ${userId}::uuid and request_key = ${requestKey}`.execute(this.db)
    ).rows[0]
    if (previous) {
      if (previous.request_hash !== mergeIntentHash(intent))
        throw new ContactMergeError('request_conflict')
      if (previous.result?.state === 'complete') {
        if (previous.result.groups[0]?.state !== 'applied') throw new ContactMergeError('conflict')
        const target = await this.db
          .selectFrom('contact')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', targetContactId)
          .executeTakeFirst()
        if (!target) throw new ContactMergeError('not_found')
        return target
      }
    }
    const preview = await this.preview(request, targetContactId, [sourceContactId])
    if (preview.field_conflicts.length) throw new ContactMergeError('unresolved_conflict')
    const result = await this.confirm(request, requestKey, [
      {
        target_contact_id: targetContactId,
        source_contact_ids: [sourceContactId],
        preview_token: preview.preview_token,
        field_choices: {},
      },
    ])
    if (result.groups[0]?.state !== 'applied') throw new ContactMergeError('conflict')
    const target = await this.db
      .selectFrom('contact')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', targetContactId)
      .executeTakeFirst()
    if (!target) throw new ContactMergeError('not_found')
    return target
  }
}
