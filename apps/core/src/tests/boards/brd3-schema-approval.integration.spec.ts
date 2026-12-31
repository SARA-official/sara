import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { coreEngine } from '../../coreengine'
import { ActionApprovalService } from '../../services/ActionApprovalService'
import { entitySchemaService } from '../../services/EntitySchemaService'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 3 })
const approvalPool = new pg.Pool({ connectionString: adminUrl, max: 2 })
const tenantId = randomUUID()
const userId = randomUUID()
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: approvalPool }) })
const approvals = new ActionApprovalService(db)

async function insertTenant(): Promise<void> {
  await adminPool.query(
    `INSERT INTO public.tenant (id, name, status, settings)
     VALUES ($1, $2, 'active', '{}'::jsonb)`,
    [tenantId, `BRD3 approval probe ${tenantId.slice(0, 8)}`]
  )
}

async function schemaVersion(entityTypeId: string): Promise<number> {
  const result = await adminPool.query<{ schema_version: number }>(
    'SELECT schema_version FROM public.entity_type_definition WHERE tenant_id = $1 AND id = $2',
    [tenantId, entityTypeId]
  )
  expect(result.rows).toHaveLength(1)
  return Number(result.rows[0].schema_version)
}

async function fieldExists(entityTypeId: string, key: string): Promise<boolean> {
  const result = await adminPool.query(
    `SELECT 1 FROM public.entity_field_definition
      WHERE tenant_id = $1 AND entity_type_id = $2 AND key = $3`,
    [tenantId, entityTypeId, key]
  )
  return result.rowCount === 1
}

async function requestFieldApproval(input: {
  entityTypeId: string
  key: string
  expectedSchemaVersion: number
}) {
  return coreEngine.execute({
    source: 'ui',
    lane: 'execution',
    tenant_id: tenantId,
    principal_type: 'human',
    principal_id: userId,
    raw_intent: {
      intent: 'boards.fields.create',
      payload: {
        entity_type_id: input.entityTypeId,
        key: input.key,
        name: input.key,
        field_type: 'text',
        scope: 'object',
        confirmed: true,
        expected_schema_version: input.expectedSchemaVersion,
      },
    },
    idempotency_key: `brd3-schema-preview:${randomUUID()}`,
    execution_mode: 'dry_run',
    dry_run_approval_requested: true,
  })
}

beforeAll(async () => {
  expect(adminUrl, 'test-db must provide its isolated admin URL').not.toBe('')
  expect(process.env.DATABASE_URL, 'test-db must provide the isolated CoreEngine URL').toBeTruthy()
  // test-db intentionally forwards only its governed database variables, so enable the real
  // service instance's schema rollout mode explicitly for this isolated integration fixture.
  ;(entitySchemaService as unknown as { mode: string }).mode = 'schema'
  await insertTenant()
})

afterAll(async () => {
  await adminPool
    .query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
    .catch(() => undefined)
  await db.destroy()
  await adminPool.end()
})

describe('BRD3 accepted schema approvals through CoreEngine on isolated Schema V1', () => {
  it('prepares all seven status options without mutation and applies the bound set only on human confirmation', async () => {
    const options = [
      {key: "option_a1b5ba1b", label: "Neu", color: "gray", sort_order: 0, is_default: false},
      {key: "option_6a1ed638", label: "Kontaktiert", color: "blue", sort_order: 1, is_default: false},
      {key: "option_0101abf3", label: "Gespräch", color: "yellow", sort_order: 2, is_default: false},
      {key: "option_00c47e32", label: "Angebot", color: "orange", sort_order: 3, is_default: false},
      {key: "option_1ac0e691", label: "Gewonnen", color: "green", sort_order: 4, is_default: false},
      {key: "option_dbaf7467", label: "Verloren", color: "red", sort_order: 5, is_default: false},
      {key: "verworfen", label: "Verworfen", color: "gray", sort_order: 6, is_default: false},
    ]
    const entityType = await entitySchemaService.createEntityType(tenantId,
      {key:'options_approval_probe',name_singular:'Options approval probe',name_plural:'Options approval probes'},
      {type:'user',id:userId})
    const created = await entitySchemaService.createField(tenantId, {
      entity_type_id:entityType.entity_type.id,expected_schema_version:entityType.entity_type.schema_version,
      key:'status',name:'Status',field_type:'status',scope:'object',options:options.slice(0,6),
    }, {type:'user',id:userId})
    const field = created.fields.find(field => field.key === 'status')!
    const version = await schemaVersion(entityType.entity_type.id)
    const readOptions = async () => (await adminPool.query(
      `SELECT key,label,color,sort_order,is_default FROM public.entity_field_option
       WHERE tenant_id=$1 AND field_definition_id=$2 AND archived_at IS NULL ORDER BY sort_order,key`,
      [tenantId,field.id])).rows
    const rawIntent = {intent:'boards.field_options.replace' as const,
      payload:{field_id:field.id,expected_schema_version:version,options,confirmed:true}}
    const pending = await coreEngine.execute({source:'ui',lane:'execution',tenant_id:tenantId,
      principal_type:'human',principal_id:userId,raw_intent:rawIntent,
      idempotency_key:`brd3-option-preview:${randomUUID()}`,execution_mode:'dry_run',dry_run_approval_requested:true})
    expect(pending.status).toBe('needs_input')
    expect(pending.execution).toMatchObject({status:'noop',mutation_count:0})
    expect(pending.action_log_id).toBeTruthy()
    expect(await readOptions()).toEqual(options.slice(0,6))
    expect(await schemaVersion(entityType.entity_type.id)).toBe(version)
    const journal = (await adminPool.query(
      'SELECT approval_state,intent_json,plan_json FROM public.action_log WHERE tenant_id=$1 AND id=$2',
      [tenantId,pending.action_log_id])).rows[0]
    expect(journal.approval_state).toBe('pending')
    expect(journal.intent_json).toMatchObject(rawIntent)
    expect(journal.plan_json.board_schema_approval).toMatchObject({intent:rawIntent.intent,
      tenant_id:tenantId,principal_id:userId,observed_schema_version:version})
    await expect(approvals.approveAction({tenantId,userId,actionLogId:pending.action_log_id!,
      modifiedPayload:{...rawIntent.payload,options:options.slice(0,6)}}))
      .rejects.toThrow('Board schema approval binding is invalid')
    expect(await readOptions()).toEqual(options.slice(0,6))
    const accepted = await approvals.approveAction({tenantId,userId,actionLogId:pending.action_log_id!})
    expect(accepted.execution_status).toBe('executed')
    expect(await readOptions()).toEqual(options)
    expect(await schemaVersion(entityType.entity_type.id)).toBe(version+1)
    await expect(approvals.approveAction({tenantId,userId,actionLogId:pending.action_log_id!}))
      .rejects.toThrow('Board schema approval is no longer pending.')
  })

  it('binds exact human approval once and rejects changed, replayed, expired, stale and agent requests', async () => {
    const entityType = await entitySchemaService.createEntityType(
      tenantId,
      { key: 'approval_probe', name_singular: 'Approval probe', name_plural: 'Approval probes' },
      { type: 'user', id: userId }
    )
    const initialVersion = entityType.entity_type.schema_version
    const pending = await requestFieldApproval({
      entityTypeId: entityType.entity_type.id,
      key: 'approved_once',
      expectedSchemaVersion: initialVersion,
    })
    expect(pending.status).toBe('needs_input')
    expect(pending.action_log_id).toBeTruthy()

    await expect(
      approvals.approveAction({
        tenantId,
        userId,
        actionLogId: pending.action_log_id!,
        modifiedPayload: {
          entity_type_id: entityType.entity_type.id,
          key: 'changed_payload',
          name: 'changed_payload',
          field_type: 'text',
          scope: 'object',
          confirmed: true,
          expected_schema_version: initialVersion,
        },
      })
    ).rejects.toThrow('Board schema approval binding is invalid, stale, expired, or changed.')

    const accepted = await approvals.approveAction({
      tenantId,
      userId,
      actionLogId: pending.action_log_id!,
    })
    expect(accepted.execution_status).toBe('executed')
    expect(await fieldExists(entityType.entity_type.id, 'approved_once')).toBe(true)

    await expect(
      approvals.approveAction({ tenantId, userId, actionLogId: pending.action_log_id! })
    ).rejects.toThrow('Board schema approval is no longer pending.')
    expect(await fieldExists(entityType.entity_type.id, 'approved_once')).toBe(true)

    const expiredVersion = await schemaVersion(entityType.entity_type.id)
    const expired = await requestFieldApproval({
      entityTypeId: entityType.entity_type.id,
      key: 'expired_approval',
      expectedSchemaVersion: expiredVersion,
    })
    expect(expired.action_log_id).toBeTruthy()
    await adminPool.query(
      `UPDATE public.action_log
          SET plan_json = jsonb_set(plan_json, '{board_schema_approval,expires_at}', to_jsonb($2::text))
        WHERE tenant_id = $1 AND id = $3`,
      [tenantId, new Date(Date.now() - 1000).toISOString(), expired.action_log_id]
    )
    await expect(
      approvals.approveAction({ tenantId, userId, actionLogId: expired.action_log_id! })
    ).rejects.toThrow('Board schema approval binding is invalid, stale, expired, or changed.')

    const staleVersion = await schemaVersion(entityType.entity_type.id)
    const stale = await requestFieldApproval({
      entityTypeId: entityType.entity_type.id,
      key: 'stale_approval',
      expectedSchemaVersion: staleVersion,
    })
    await entitySchemaService.createField(
      tenantId,
      {
        entity_type_id: entityType.entity_type.id,
        expected_schema_version: staleVersion,
        key: 'concurrent_change',
        name: 'Concurrent change',
        field_type: 'text',
        scope: 'object',
      },
      { type: 'user', id: userId }
    )
    const staleResult = await approvals.approveAction({
      tenantId,
      userId,
      actionLogId: stale.action_log_id!,
    })
    expect(staleResult.execution_status).toBe('error')
    expect(await fieldExists(entityType.entity_type.id, 'stale_approval')).toBe(false)

    const agentRequest = await coreEngine.execute({
      source: 'agent',
      lane: 'execution',
      tenant_id: tenantId,
      principal_type: 'human',
      principal_id: userId,
      raw_intent: {
        intent: 'boards.fields.create',
        payload: {
          entity_type_id: entityType.entity_type.id,
          key: 'agent_denied',
          name: 'Agent denied',
          field_type: 'text',
          scope: 'object',
          confirmed: true,
          expected_schema_version: await schemaVersion(entityType.entity_type.id),
        },
      },
      idempotency_key: `brd3-schema-agent:${randomUUID()}`,
      execution_mode: 'dry_run',
      dry_run_approval_requested: true,
    })
    expect(agentRequest.status).toBe('denied')
    expect(await fieldExists(entityType.entity_type.id, 'agent_denied')).toBe(false)
  })
})
