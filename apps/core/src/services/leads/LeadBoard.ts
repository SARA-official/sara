import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { boardRelationTargetEntityTypeKeys } from '@sara/contracts'

export interface LeadField {
  id: string
  key: string
  name: string
  field_type: string
  scope: string
  is_system: boolean
  archived_at: Date | string | null
  retired_in_schema_version: number | null
  config_json: Record<string, unknown>
  options: Array<{ id: string; key: string; label: string; archived_at: Date | string | null }>
}
export interface LeadBoardPlan {
  boardId: string
  entityTypeId: string
  entityTypeKey: string
  schemaVersion: number
  fields: { status: LeadField; origin: LeadField; source: LeadField; contact: LeadField; company: LeadField | null }
  statusValue: string
  originValue: string
  sourceValue: string
  closedStatusOptionIds: string[]
}
export class LeadBoardUnavailable extends Error {
  readonly code = 'LEAD_BOARD_SCHEMA_UNAVAILABLE'
}
const normal = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase()
const active = (field: LeadField) => field.scope === 'object' && !field.is_system && field.archived_at === null && field.retired_in_schema_version === null
function oneField(fields: readonly LeadField[], name: string, required = true): LeadField | null {
  const found = fields.filter(field => active(field) && normal(field.name) === normal(name))
  if (found.length !== 1) {
    if (!required && found.length === 0) return null
    throw new LeadBoardUnavailable(`Lead field ${name} is absent or ambiguous.`)
  }
  return found[0]!
}
function optionLabel(field: LeadField, alternatives: readonly string[]): string {
  const options = field.options.filter(option => option.archived_at === null)
  for (const label of alternatives) {
    const matches = options.filter(option => normal(option.label) === normal(label))
    if (matches.length === 1) return matches[0]!.label
    if (matches.length > 1) throw new LeadBoardUnavailable(`Lead option ${label} is ambiguous.`)
  }
  throw new LeadBoardUnavailable(`Lead field ${field.name} does not offer the required option.`)
}
function enumValue(field: LeadField, labels: readonly string[]): string {
  if (['select', 'status'].includes(field.field_type)) return optionLabel(field, labels)
  if (['text', 'rich_text'].includes(field.field_type)) return labels[0]!
  throw new LeadBoardUnavailable(`Lead field ${field.name} has an unsupported type.`)
}

/** Maps the owner's existing schema only. No field/type/option is created or seeded. */
export function mapLeadBoardPlan(board: { id: string; primary_entity_type_id: string }, type: { id: string; key: string; schema_version: number }, fields: readonly LeadField[]): LeadBoardPlan {
  if (board.primary_entity_type_id !== type.id) throw new LeadBoardUnavailable('Lead board type changed.')
  const status = oneField(fields, 'Status')!
  const origin = oneField(fields, 'Herkunft')!
  const source = oneField(fields, 'Quelle')!
  const contact = oneField(fields, 'Kontakt')!
  const company = oneField(fields, 'Firma')!
  if (contact.field_type !== 'relation' || !boardRelationTargetEntityTypeKeys(contact.config_json)?.includes('contact'))
    throw new LeadBoardUnavailable('Lead Kontakt must offer the existing contact relation.')
  if (company && !['text', 'rich_text', 'relation'].includes(company.field_type))
    throw new LeadBoardUnavailable('Lead Firma has an unsupported type.')
  if (company?.field_type === 'relation' && !boardRelationTargetEntityTypeKeys(company.config_json)?.includes('company'))
    throw new LeadBoardUnavailable('Lead Firma must allow a company target.')
  return { boardId: board.id, entityTypeId: type.id, entityTypeKey: type.key, schemaVersion: type.schema_version,
    fields: { status, origin, source, contact, company },
    statusValue: enumValue(status, ['Neu']),
    // The existing option is retained. The exact new origin phrase lives in source provenance.
    originValue: enumValue(origin, ['aus Mail erkannt', 'SARA aus Mail']),
    sourceValue: enumValue(source, ['Mail']),
    closedStatusOptionIds: status.options.filter(option => option.archived_at === null && ['gewonnen', 'verloren', 'verworfen', 'won', 'lost'].includes(normal(option.label))).map(option => option.id),
  }
}

/** Metadata reads only: EntitySchemaService.readSchema may seed native types, so is not used
 * for the DRY-RUN. Field/option validation is still the existing data.change writer's job. */
export async function resolveLeadBoard(db: Kysely<Database>, input: { tenantId: string; userId: string }): Promise<LeadBoardPlan> {
  const boards = await db.selectFrom('task_board').select(['id', 'primary_entity_type_id'])
    .where('tenant_id', '=', input.tenantId).where('name', '=', 'Leads').where('archived_at', 'is', null).execute()
  if (boards.length !== 1 || !boards[0]?.primary_entity_type_id) throw new LeadBoardUnavailable('Exactly one active Leads board is required.')
  const board = boards[0] as {id:string;primary_entity_type_id:string}
  const type = await db.selectFrom('entity_type_definition').select(['id', 'key', 'schema_version'])
    .where('tenant_id', '=', input.tenantId).where('id', '=', board.primary_entity_type_id)
    .where('status', '=', 'active').where('archived_at', 'is', null).where('entity_kind', '=', 'custom').executeTakeFirst()
  if (!type) throw new LeadBoardUnavailable('The Leads board has no active custom record type.')
  const fields = await db.selectFrom('entity_field_definition').selectAll().where('tenant_id', '=', input.tenantId)
    .where('entity_type_id', '=', type.id).where('board_id', 'is', null).execute()
  const ids = fields.map(field => field.id)
  const options = ids.length ? await db.selectFrom('entity_field_option').select(['id', 'field_definition_id', 'key', 'label', 'archived_at'])
    .where('tenant_id', '=', input.tenantId).where('field_definition_id', 'in', ids).execute() : []
  return mapLeadBoardPlan(board, type, fields.map(field => ({...field,
    config_json: field.config_json ?? {}, options: options.filter(option => option.field_definition_id === field.id),
  })) as LeadField[])
}

/** Opaque server key, held by the broker; not model/user-authored business text. */
export function leadInquiryCanonicalKey(threadId: string): string {
  return `mail_inquiry_${createHash('sha256').update(threadId).digest('hex')}`
}

export interface LeadDuplicateInput {
  tenantId: string
  userId: string
  mailId: string
  threadId: string
  contactId?: string | null
  asOf?: Date
}
export interface LeadDuplicate {
  reason: 'same_source_mail' | 'same_thread' | 'contact_has_open_lead' | 'existing_lead_unavailable'
  recordId: string | null
}

/** Server-side existence probe, not a reduced search result. A hidden/NoAI match blocks a
 * duplicate but never exposes its record id/title. Exact source/thread remain deduped even when
 * a historical lead is archived; open-contact matching considers recent active records only. */
export function inquiryLeadDuplicateQuery(plan: LeadBoardPlan, input: LeadDuplicateInput) {
  const at = input.asOf ?? new Date()
  const start = new Date(at.getTime() - 90 * 86400000)
  const key = leadInquiryCanonicalKey(input.threadId)
  return sql<{id:string;visible:boolean;reason:string}>`/* lead_intake_duplicate_v1 */
    WITH candidates AS (
      SELECT record.id,record.created_at,record.archived_at,
        (record.archived_at IS NULL AND ref.id IS NOT NULL AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          AND (ref.visibility_scope='tenant' OR ref.owner_user_id=${input.userId}::uuid)) AS visible,
        CASE
          WHEN EXISTS (SELECT 1 FROM public.data_change_field_observation observation
            WHERE observation.tenant_id=record.tenant_id AND observation.record_ref='custom_entity_record:'||record.id::text
              AND observation.user_id=${input.userId}::uuid AND observation.source_ref=${`email_message:${input.mailId}`}) THEN 'same_source_mail'
          WHEN record.canonical_key=${key} OR EXISTS (
            SELECT 1 FROM public.data_change_field_observation observation
            LEFT JOIN public.email_message source ON source.tenant_id=observation.tenant_id
              AND observation.source_ref='email_message:'||source.id::text AND source.user_id=${input.userId}::uuid
            WHERE observation.tenant_id=record.tenant_id AND observation.record_ref='custom_entity_record:'||record.id::text
              AND observation.user_id=${input.userId}::uuid
              AND (observation.source_ref=${`email_thread:${input.threadId}`} OR source.thread_id=${input.threadId}::uuid)) THEN 'same_thread'
          WHEN record.archived_at IS NULL AND record.created_at>=${start} AND record.created_at<=${at}
            AND ${input.contactId ? sql`EXISTS (SELECT 1 FROM public.object_relationship edge
              JOIN public.object_ref target ON target.tenant_id=edge.tenant_id AND target.id=edge.target_object_ref_id
              WHERE edge.tenant_id=record.tenant_id AND edge.source_object_ref_id=ref.id
                AND edge.entity_field_definition_id=${plan.fields.contact.id}::uuid
                AND edge.relationship_type='board_field_relation' AND edge.is_active AND edge.valid_to IS NULL
                AND target.object_type IN ('contact','person') AND target.object_id=${input.contactId}::uuid AND target.deleted_at IS NULL)` : sql`false`}
            AND NOT EXISTS (SELECT 1 FROM public.entity_field_value value
              WHERE value.tenant_id=record.tenant_id AND value.object_ref_id=ref.id
                AND value.field_definition_id=${plan.fields.status.id}::uuid
                AND ${plan.closedStatusOptionIds.length ? sql`value.option_id IN (${sql.join(plan.closedStatusOptionIds.map(id=>sql`${id}::uuid`))})` : sql`false`})
            THEN 'contact_has_open_lead'
          ELSE NULL END AS reason
      FROM public.custom_entity_record record LEFT JOIN public.object_ref ref ON ref.tenant_id=record.tenant_id
        AND ref.object_type='custom_entity_record' AND ref.object_id=record.id
      WHERE record.tenant_id=${input.tenantId}::uuid AND record.entity_type_id=${plan.entityTypeId}::uuid
    ) SELECT id,visible,reason FROM candidates WHERE reason IS NOT NULL
      ORDER BY CASE reason WHEN 'same_source_mail' THEN 0 WHEN 'same_thread' THEN 1 ELSE 2 END,created_at,id LIMIT 1`
}

export async function findExistingInquiryLead(db: Kysely<Database>, plan: LeadBoardPlan, input: LeadDuplicateInput): Promise<LeadDuplicate | null> {
  const rows = (await inquiryLeadDuplicateQuery(plan,input).execute(db)).rows
  const duplicate = rows[0]
  if (!duplicate) return null
  if (!duplicate.visible) return {reason:'existing_lead_unavailable',recordId:null}
  return {reason:duplicate.reason as Exclude<LeadDuplicate['reason'],'existing_lead_unavailable'>,recordId:duplicate.id}
}
