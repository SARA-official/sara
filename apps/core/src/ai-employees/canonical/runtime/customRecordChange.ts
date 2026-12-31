import { mailInquiryRecordChangeContext } from '../../../services/leads/MailInquiryDataChange'
import { preflightDataChangeObservations, finishDataChangeObservations } from '../tools/executor/dataChangeObservations'
import { isDataChangeContract } from './dataChangeProvenance'
import { createHash, randomUUID } from 'node:crypto'
import {
  BoardFieldValueInputSchema, BoardQueryCellTokenSchema, assertBoardFieldFormatValue, boardFieldValueInputColumns,
  boardRelationTargetEntityTypeKeys, evaluateBoardFieldValueRules, boardNumberFromHumanValue,
  type BoardEntityField, type BoardFieldValueInput,
} from '@sara/contracts'
import { coreEngine } from '../../../coreengine/coreEngine'
import { EntitySchemaService } from '../../../services/EntitySchemaService'
import { EntityValueService } from '../../../services/EntityValueService'
import { tenantAccessService } from '../../../services/TenantAccessService'
import type { CoreEngineCommand, CoreEngineResult } from '../../../coreengine/types'
import { getCanonicalAgentToolDispatchRefusal } from '../tools/executor/capabilityTools'
import { throwIfExecutorRuntimeStopped, type CanonicalAgentExecutorInput, type Db } from '../tools/executor/shared'
import { loadCanonicalPromptPreferences } from '../promptContext'
import { decodeDataChange, DataChangeRefusal } from './dataChange'

type RelationTarget = { id: string; typeKey: string }
export interface CustomRecordChangePorts {
  schema: Pick<EntitySchemaService, 'readSchema'>
  records: Pick<EntityValueService, 'readObjectRecord'>
  access: Pick<typeof tenantAccessService, 'resolveTenantContext'>
  dispatchRefusal: (input: CanonicalAgentExecutorInput) => Promise<string | null>
  locale?: () => Promise<string>
  relationTarget: (reference: string) => Promise<RelationTarget | null>
  execute: (command: CoreEngineCommand) => Promise<CoreEngineResult>
}
const refuse = (message: string): never => { throw new DataChangeRefusal('DATA_CHANGE_FIELD_NOT_ALLOWED', message) }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function optionKey(field: BoardEntityField, value: unknown): string {
  if (typeof value !== 'string') refuse(`Field ${field.key} requires one option name or key.`)
  const activeOptions = field.options.filter(option => option.archived_at == null)
  const matches = activeOptions.filter(option => option.key === value || option.label.toLocaleLowerCase() === value.toLocaleLowerCase())
  if (matches.length !== 1) refuse(`Invalid or ambiguous option for ${field.key}. Valid options: ${activeOptions.map(option => `${option.label} (${option.key})`).join(', ')}.`)
  return matches[0]!.key
}

/** Mechanical conversion only; the shared contract and CoreEngine remain the field validators. */
export function customRecordFieldValue(field: BoardEntityField, value: unknown, locale = 'en'): BoardFieldValueInput | null {
  if (value === null) {
    if (field.is_required) refuse(`Required field ${field.key} cannot be cleared.`)
    return null
  }
  let typed: unknown = value
  if (!object(value)) {
    switch (field.field_type) {
      case 'text': case 'rich_text': case 'url': case 'email': typed = { text: value }; break
      case 'number': case 'human_hours': {
        const amount = typeof value === 'string' ? boardNumberFromHumanValue(value, locale, field.config_json) : value
        if (amount === null) refuse(`Invalid value for ${field.key}: use numeric text in the user's locale and the field's declared unit.`)
        typed = { number: amount }; break
      }
      case 'checkbox': typed = { boolean: value }; break
      case 'date': typed = { date: value }; break
      case 'datetime': typed = { datetime: value }; break
      case 'select': case 'status': typed = { option_key: optionKey(field, value) }; break
      case 'multi_select':
        if (!Array.isArray(value)) refuse(`Field ${field.key} requires an array of option names or keys.`)
        typed = { option_keys: value.map(item => optionKey(field, item)) }; break
      default: refuse(`Use the existing typed field value for ${field.key} (${field.field_type}).`)
    }
  }
  const parsed = BoardFieldValueInputSchema.safeParse(typed)
  if (!parsed.success) refuse(`Invalid value for ${field.key}: ${parsed.error.message}`)
  // Also resolve option envelopes, so both native typed and simple values name real options.
  const normalized = { ...parsed.data }
  if (normalized.option_key != null) normalized.option_key = optionKey(field, normalized.option_key)
  if (normalized.option_keys != null) normalized.option_keys = normalized.option_keys.map(key => optionKey(field, key))
  const rules = evaluateBoardFieldValueRules({ field_type: field.field_type, field_is_system: field.is_system,
    populated_columns: boardFieldValueInputColumns(normalized), option_mapping_count: normalized.option_keys?.length ?? 0,
    value_date: normalized.date ?? null, value_date_end: normalized.date_end ?? null })
  if (rules.length) refuse(`Invalid value for ${field.key}: ${rules.join(', ')}.`)
  assertBoardFieldFormatValue(field.config_json, normalized)
  return normalized
}

export function customRecordChangeIdempotencyKey(input: CanonicalAgentExecutorInput, suffix: string): string | null {
  const background = mailInquiryRecordChangeContext(input)
  if (background) return background.idempotency(suffix)
  const runtime = input.runtime
  const step = runtime?.stepId || runtime?.toolCallId
  if (!runtime?.sessionId || !runtime.runId || !step) return null
  return createHash('sha256').update(JSON.stringify([input.tenantId, input.userId, runtime.sessionId,
    runtime.runId, step, 'custom_entity_record', suffix])).digest('hex')
}

/** Same execute/data.change carrier, after durable write-ahead. All effects are existing intents. */
export async function executeCustomRecordChange(db: Db, input: CanonicalAgentExecutorInput,
  injected?: CustomRecordChangePorts): Promise<string> {
  const payload = object(input.payload) ? input.payload : {}
  const failure = (code: string, message: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    status: 'rejected', outcome: 'rejected', error_code: code, code, message, ...extra,
  })
  const background = mailInquiryRecordChangeContext(input)
  if (!background && (!input.userId || !input.runtime || !isDataChangeContract(input.runtime.dataChangeContract) ||
      !input.runtime.chatThreadId || !input.runtime.chatTurnId || !customRecordChangeIdempotencyKey(input, 'guard'))) {
    return failure('CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'Custom record writes require the authenticated durable Chat data.change contract.')
  }
  if (!input.userId || !input.runtime) return failure('CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'Durable authenticated execution identity is required.')
  const ports: CustomRecordChangePorts = injected ?? {
    schema: new EntitySchemaService(db as never), records: new EntityValueService(db as never), access: tenantAccessService,
    dispatchRefusal: request => getCanonicalAgentToolDispatchRefusal({ db, input: request }),
    locale: async () => {
      const { user_language } = await loadCanonicalPromptPreferences(db, input.tenantId, input.userId)
      return (user_language.ui_locale ?? user_language.primary_language ?? 'en').replace('_', '-')
    },
    relationTarget: async reference => {
      const match = /^(task|contact|company):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(reference)
      if (!match) return null
      let query = db.selectFrom('object_ref as ref')
        .leftJoin('entity_type_definition as type', join => join.onRef('type.id', '=', 'ref.entity_type_definition_id')
          .onRef('type.tenant_id', '=', 'ref.tenant_id'))
        .select(['ref.id', 'ref.visibility_scope', 'ref.owner_user_id', 'type.key'])
        .where('ref.tenant_id', '=', input.tenantId).where('ref.object_type', '=', match[1]!)
        .where('ref.object_id', '=', match[2]!).where('ref.deleted_at', 'is', null)
        .where(eb => eb.or([eb('ref.entity_type_definition_id', 'is', null), eb.and([
          eb('type.status', '=', 'active'), eb('type.archived_at', 'is', null),
        ])]))
      if (background) query = query.where('ref.no_ai_usage', '=', false).where('ref.visibility_scope', 'not in', ['restricted','audit_only'])
      const row = await query.executeTakeFirst()
      return row && (row.visibility_scope === 'tenant' || row.owner_user_id === input.userId)
        ? { id: row.id, typeKey: row.key ?? match[1]! } : null
    },
    execute: async command => {
      const traceId = randomUUID()
      const execute = () => coreEngine.execute(command, { traceId, authenticatedTenantId: input.tenantId,
        ...(background ? { authenticatedUserId: input.userId! } : {}),
        actorContext: { traceId, source: 'canonical-agent', requestId: input.runtime?.stepId ?? null,
          actorType: 'ai_employee', actorId: input.agentId, tenantId: input.tenantId,
          ...(background ? { principalUserId: input.userId } : {}) } as never })
      return background ? background.runEffect(execute) : execute()
    },
  }
  const commands: Array<{ intent: string; action_log_id: string | null }> = []
  const committedFields: Record<string, unknown> = {}
  try {
    await throwIfExecutorRuntimeStopped(input)
    if (background) await background.revalidate()
    else {
      const denied = await ports.dispatchRefusal(input)
      if (denied) return denied
    }
    const tenant = await ports.access.resolveTenantContext({ userId: input.userId, requestedTenantId: input.tenantId })
    if (tenant.tenantId !== input.tenantId || !tenant.tenantRole) return failure('NOT_FOUND', 'Record type is not visible in this workspace.')
    if (tenant.tenantRole === 'viewer') return failure('PERMISSION_DENIED', 'Read-only workspace members cannot write records.')
    const change = decodeDataChange(payload.arguments)
    if (payload.operation !== 'data.change' || change.entity !== 'custom_entity_record') return failure('DATA_CHANGE_FIELD_NOT_ALLOWED', 'Not a custom record change.')
    if (background && (change.reference || change.fields.entity_type_id !== background.leadEntityTypeId))
      return failure('MAIL_INQUIRY_CREATE_ONLY', 'A claimed mail inquiry may only create its pinned Lead record type.')
    const recordId = change.reference?.replace(/^custom_entity_record:/, '')
    const existing = recordId ? await ports.records.readObjectRecord({ tenantId: input.tenantId,
      recordId, requesterKind: 'agent', principalId: input.userId }) : null
    if (existing && (!existing.storage_present || !existing.object_ref_id)) return failure('NOT_FOUND', 'Record is not visible in this workspace.')
    if (existing && existing.record.record_version !== change.fields.record_version) return failure('CONFLICT', 'The record version changed. Read the record before changing it.')
    const typeId = existing?.record.entity_type_id ?? String(change.fields.entity_type_id)
    const schema = await ports.schema.readSchema({ tenantId: input.tenantId, boardId: null, entityTypeIds: [typeId] })
    const entry = schema.entity_types.find(candidate => candidate.entity_type.id === typeId)
    if (!schema.storage_present || !entry || entry.entity_type.entity_kind !== 'custom' ||
      entry.entity_type.status !== 'active' || entry.entity_type.archived_at !== null ||
      !entry.disclosure.resolved || entry.disclosure.unavailable_reason !== null) return failure('NOT_FOUND', 'Record type is not visible in this workspace.')
    const fields = entry.fields.filter(field => field.scope === 'object' && field.writable &&
      field.archived_at === null && field.retired_in_schema_version === null)
    const titleField = fields.find(field => field.id === entry.entity_type.title_field_id)
    const allowed = new Set(['title', ...(existing ? ['record_version'] : ['entity_type_id']), ...fields.map(field => field.key)])
    for (const key of Object.keys(change.fields)) if (!allowed.has(key)) refuse(`Unknown field ${key}. Valid fields: ${[...allowed].join(', ')}.`)
    let title: string | undefined
    if ('title' in change.fields || (titleField && titleField.key in change.fields)) {
      if ('title' in change.fields && titleField && titleField.key !== 'title' && titleField.key in change.fields &&
        change.fields.title !== change.fields[titleField.key]) refuse('Conflicting values address the same record title.')
      const value = change.fields.title ?? change.fields[titleField!.key]
      if (typeof value !== 'string' || !value.trim()) refuse('Record title must be nonempty text.')
      title = value.trim()
    }
    const initialValues: Array<{ field: { scope: 'object'; field_id: string }; value: BoardFieldValueInput }> = []
    const valueChanges: Array<{ field_id: string; value: BoardFieldValueInput | null }> = []
    const relations: Array<{ field: { scope: 'object'; field_id: string }; target_object_ref_ids: string[] }> = []
    const needsLocale = fields.some(field => ['number', 'human_hours'].includes(field.field_type) &&
      typeof change.fields[field.key] === 'string')
    const locale = needsLocale && ports.locale ? await ports.locale() : 'en'
    // Validate every requested field before the first effect, including options and relation refs.
    for (const [key, value] of Object.entries(change.fields)) {
      if (['title', 'record_version', 'entity_type_id'].includes(key) || key === titleField?.key) continue
      const field = fields.find(candidate => candidate.key === key)!
      if (field.field_type === 'relation') {
        const refs = value === null ? [] : Array.isArray(value) ? value : [value]
        const allowedTypes = boardRelationTargetEntityTypeKeys(field.config_json)
        const ids: string[] = []
        for (const ref of refs) {
          const target = typeof ref === 'string' ? await ports.relationTarget(ref) : null
          if (!target || (allowedTypes !== null && !allowedTypes.includes(target.typeKey))) refuse(`Invalid or unavailable relation target for ${key}. Use an authorized typed reference from a read.`)
          ids.push(target.id)
        }
        if (field.is_required && ids.length === 0) refuse(`Required field ${key} cannot be cleared.`)
        relations.push({ field: { scope: 'object', field_id: field.id }, target_object_ref_ids: [...new Set(ids)] })
      } else {
        const typed = customRecordFieldValue(field, value, locale)
        if (!existing && typed === null) refuse(`Omit empty field ${key} when creating a record; its existing schema default applies.`)
        valueChanges.push({ field_id: field.id, value: typed })
        if (typed !== null) initialValues.push({ field: { scope: 'object', field_id: field.id }, value: typed })
      }
    }
    const expectedValues = new Map<string, { value_id: string; value_revision: string } | null>()
    if (existing && valueChanges.length > 0) {
      // The human requested this Chat write and is already authenticated/authorized above. Read
      // the SAME canonical detail as that principal, solely to consume its current CAS state on
      // the server. The model still supplies only record_version; no cell token leaves this path.
      const writeState = await ports.records.readObjectRecord({ tenantId: input.tenantId,
        recordId: existing.record.id, requesterKind: 'human', principalId: input.userId })
      if (!writeState.storage_present || writeState.object_ref_id !== existing.object_ref_id ||
        writeState.record.id !== existing.record.id || writeState.record.entity_type_id !== typeId ||
        writeState.record.archived_at !== null) {
        return failure('NOT_FOUND', 'Record write state is not visible in this workspace.')
      }
      if (writeState.record.record_version !== change.fields.record_version) {
        return failure('CONFLICT', 'The record version changed. Read the record before changing it.')
      }
      for (const item of valueChanges) {
        const field = fields.find(candidate => candidate.id === item.field_id)!
        const cells = writeState.editable_cells?.filter(cell => cell.field_id === item.field_id)
        if (!cells || cells.length !== 1 || cells[0]!.scope !== 'object' ||
          cells[0]!.field_type !== field.field_type) {
          return failure('VALUE_WRITE_STATE_UNAVAILABLE', 'Current field write state is unavailable. Read the record before changing it.')
        }
        const cell = cells[0]!
        if (cell.token === null) {
          if (cell.value !== null) return failure('VALUE_WRITE_STATE_UNAVAILABLE', 'Current field write state is unavailable. Read the record before changing it.')
          expectedValues.set(item.field_id, null)
        } else {
          const token = BoardQueryCellTokenSchema.safeParse(cell.token)
          if (!token.success) return failure('VALUE_WRITE_STATE_UNAVAILABLE', 'Current field write state is unavailable. Read the record before changing it.')
          expectedValues.set(item.field_id, token.data)
        }
      }
    }
    const execute = async (intent: string, payload: Record<string, unknown>, suffix: string) => {
      await throwIfExecutorRuntimeStopped(input)
      const response = await ports.execute({ source: background ? 'automation' : 'chat', lane: 'execution', tenant_id: input.tenantId,
        actor: { type: 'agent', id: input.agentId }, principal_type: 'agent', principal_id: input.agentId,
        ...(!background ? { thread_id: input.runtime!.chatThreadId! } : {}), active_hat_id: input.runtime?.activeHatId ?? null,
        idempotency_key: customRecordChangeIdempotencyKey(input, suffix), raw_intent: { intent, payload } })
      commands.push({ intent, action_log_id: response.action_log_id })
      if (response.status !== 'success' || response.execution.status !== 'executed') throw new DataChangeRefusal(
        String(response.errors[0]?.code ?? 'DATA_CHANGE_ENGINE_REJECTED'), response.errors[0]?.message ?? 'The governed record write was not executed.')
      return response
    }
    await preflightDataChangeObservations(db, input)
    let record = existing?.record
    if (!existing) {
      const response = await execute('boards.records.create', { entity_type_id: typeId, title,
        ...(background ? { board_id: background.boardId, canonical_key: background.canonicalKey } : {}),
        expected_schema_version: entry.entity_type.schema_version,
        initial_values: initialValues, initial_relations: relations }, 'create')
      const created = response.data?.find((item: any) => item?.type === 'boards.records.create.result') as { record?: typeof record } | undefined
      record = created?.record
    } else {
      // This existing CAS intent fences even a value-only edit with the supplied record version.
      const response = await execute('boards.records.update', { record_id: existing.record.id,
        expected_record_version: change.fields.record_version, title: title ?? existing.record.title }, 'record')
      if (Object.hasOwn(change.fields,'title')) committedFields.title = change.fields.title
      if (titleField && Object.hasOwn(change.fields,titleField.key)) committedFields[titleField.key] = change.fields[titleField.key]
      const updated = response.data?.find((item: any) => item?.type === 'boards.records.update.result') as { record?: typeof record } | undefined
      record = updated?.record
      for (const item of valueChanges) {
        await execute('boards.values.set', {
          object_ref_id: existing.object_ref_id, ...item, expected: expectedValues.get(item.field_id)!,
          expected_schema_version: entry.entity_type.schema_version }, `value:${item.field_id}`)
        const field = fields.find(field => field.id === item.field_id)!
        committedFields[field.key] = change.fields[field.key]
      }
      for (const item of relations) {
        await execute('boards.relations.set', {
          source_object_ref_id: existing.object_ref_id, field_id: item.field.field_id,
          target_object_ref_ids: item.target_object_ref_ids }, `relation:${item.field.field_id}`)
        const field = fields.find(field => field.id === item.field.field_id)!
        committedFields[field.key] = change.fields[field.key]
      }
    }
    if (!record) return failure('WRITE_OUTCOME_UNCERTAIN', 'The governed write returned no record receipt. Reconcile the action log; do not repeat creation.', { commands })
    return finishDataChangeObservations(db, input, JSON.stringify({ status: existing ? 'updated' : 'created', outcome: 'executed',
      what: 'custom_entity_record', id: record.id, where: `custom_entity_record:${record.id}`,
      state_after: existing ? 'updated' : 'created', transition: null, record_version: record.record_version,
      display_labels: { de: { name: record.title }, en: { name: record.title } },
      fields_changed: [...Object.keys(change.fields)].filter(key => !['entity_type_id','record_version'].includes(key)),
      commands, audit_origin: background ? 'SARA, Mail pipeline' : 'SARA, Chat' }))
  } catch (error) {
    // Earlier commands are never reported as rolled back or retried blindly.
    return finishDataChangeObservations(db, input, failure(error instanceof DataChangeRefusal ? error.code : 'DATA_CHANGE_ENGINE_REJECTED',
      error instanceof Error ? error.message : 'Custom record change failed.', { commands, committed_fields: committedFields,
        ...(commands.length ? { reconcile_required: true, corrective_action: 'Read the record and the listed action logs before retrying; earlier commands may already have committed.' } : {}) }))
  }
}
