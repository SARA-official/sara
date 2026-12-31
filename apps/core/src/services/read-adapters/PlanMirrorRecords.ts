import { BOARD_CUSTOM_RECORD_OBJECT_TYPE } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { TenantAccessError, TenantAccessService } from '../TenantAccessService'

interface PlanStateCount {
  key: string | null
  label: string | null
  count: number
}

export interface PlanMirrorRecords {
  card_type_id: string
  step_type_id: string | null
  cards_by_state: PlanStateCount[]
  steps_by_state: PlanStateCount[]
  card: { record_id: string; step_count: number } | null
}

export async function readPlanMirrorRecords(
  db: Kysely<Database>,
  { tenantId, userId, cardKey, signal }: {
    tenantId: string
    userId: string
    cardKey?: string
    signal?: AbortSignal
  },
): Promise<PlanMirrorRecords | null> {
  signal?.throwIfAborted()
  const actor = await new TenantAccessService({ db })
    .resolveTenantContextForRead({ requestedTenantId: tenantId, userId })
    .catch(error => {
      if (error instanceof TenantAccessError) throw new Error('PLAN_MIRROR_WORKSPACE_ACCESS_DENIED')
      throw error
    })
  if (actor.tenantId !== tenantId || !actor.tenantRole ||
      !actor.memberships.some(member => member.tenant_id === tenantId)) {
    throw new Error('PLAN_MIRROR_WORKSPACE_ACCESS_DENIED')
  }
  signal?.throwIfAborted()

  const result = await executeReadOnlyDatabaseTransaction(db, async trx => {
    const types = await trx.selectFrom('entity_type_definition')
      .select(['id', 'key'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', ['plan_card', 'plan_step'])
      .where('archived_at', 'is', null)
      .execute()
    signal?.throwIfAborted()
    const cardType = types.find(type => type.key === 'plan_card')
    if (!cardType) return null
    const stepType = types.find(type => type.key === 'plan_step')

    const records = trx.selectFrom('custom_entity_record as record')
      .innerJoin('object_ref as ref', join => join
        .onRef('ref.tenant_id', '=', 'record.tenant_id')
        .onRef('ref.object_id', '=', 'record.id')
        // An equality here lets the planner merge both sides on the type alone and disan internal task million
        // pairs for 2,900 records. The record type is never null, so this form selects the same rows.
        .on(sql<boolean>`ref.entity_type_definition_id IS NOT DISTINCT FROM record.entity_type_id`)
        .on('ref.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
        .on('ref.deleted_at', 'is', null))
      .where('record.tenant_id', '=', tenantId)
      .where('record.archived_at', 'is', null)
      .where('ref.no_ai_usage', '=', false)
      .where(eb => eb.or([
        eb('ref.visibility_scope', '=', 'tenant'),
        eb.and([eb('ref.visibility_scope', '=', 'private'), eb('ref.owner_user_id', '=', userId)]),
      ]))

    const stateCounts = await records
      .where('record.entity_type_id', 'in', types.map(type => type.id))
      .leftJoin('entity_field_definition as field', join => join
        .onRef('field.entity_type_id', '=', 'record.entity_type_id')
        .onRef('field.tenant_id', '=', 'record.tenant_id')
        .on('field.key', '=', 'state')
        .on('field.scope', '=', 'object')
        .on('field.archived_at', 'is', null)
        .on('field.retired_in_schema_version', 'is', null))
      .leftJoin('entity_field_value as value', join => join
        .onRef('value.object_ref_id', '=', 'ref.id')
        .onRef('value.tenant_id', '=', 'record.tenant_id')
        .onRef('value.field_definition_id', '=', 'field.id'))
      .leftJoin('entity_field_option as option', join => join
        .onRef('option.id', '=', 'value.option_id')
        .onRef('option.tenant_id', '=', 'record.tenant_id')
        .onRef('option.field_definition_id', '=', 'field.id'))
      .select(['record.entity_type_id', 'option.key', 'option.label'])
      .select(eb => eb.fn.countAll<number | string>().as('count'))
      .groupBy(['record.entity_type_id', 'option.key', 'option.label'])
      .orderBy('option.key')
      .execute()
    signal?.throwIfAborted()

    const cardRecord = cardKey === undefined ? undefined : await records.select('record.id')
      .where('record.entity_type_id', '=', cardType.id)
      .where('record.canonical_key', '=', `plan:${cardKey}:card`)
      .executeTakeFirst()
    signal?.throwIfAborted()
    const stepCount = cardRecord && stepType
      ? await records
        .where('record.entity_type_id', '=', stepType.id)
        .where(eb => eb.fn<boolean>('starts_with', ['record.canonical_key', eb.val(`plan:${cardKey}:S`)]))
        .select(eb => eb.fn.countAll<number | string>().as('count'))
        .executeTakeFirstOrThrow()
      : undefined

    const countsFor = (typeId: string | undefined) => stateCounts
      .filter(row => row.entity_type_id === typeId)
      .map(({ key, label, count }) => ({ key, label, count: Number(count) }))

    return {
      card_type_id: cardType.id,
      step_type_id: stepType?.id ?? null,
      cards_by_state: countsFor(cardType.id),
      steps_by_state: countsFor(stepType?.id),
      card: cardRecord ? { record_id: cardRecord.id, step_count: Number(stepCount?.count ?? 0) } : null,
    }
  }, 'read committed')
  signal?.throwIfAborted()
  return result
}
