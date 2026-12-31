import { AsyncLocalStorage } from 'node:async_hooks'
import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabase } from '../../config/database'
import { logMaintenanceJob } from '../../jobs/logMaintenanceJob'
import { recordedAuthor } from '../DatabaseTenantContext'
import type { MutationContext } from './types'

type DbExecutor = Kysely<Database> | Transaction<Database>

/** Server-only attribution, scoped to one admitted canonical output write. */
export interface PrincipalMailAuditProvenance {
  kind: 'principal_mail'
  principal_user_id: string
  principal_display_name: string | null
  session_id: string | null
  run_id: string | null
  step_id: string | null
  tool_name: string
  source_mail_refs: Array<{ kind: string; entity_type?: string; entity_id?: string }>
}

interface PrincipalMailAuditScope {
  tenantId: string
  agentId: string
  provenance: PrincipalMailAuditProvenance
}
const principalMailAuditScope = new AsyncLocalStorage<PrincipalMailAuditScope>()

export function runWithPrincipalMailAudit<T>(scope: PrincipalMailAuditScope, work: () => T): T {
  return principalMailAuditScope.run(scope, work)
}

/** Trusted acceptance attribution; carried outside business/model payloads. */
export interface RunTestProvenanceScope {
  tenantId: string
  userId: string
  run_origin: 'acceptance' | 'lane_test'
  test_actor?: string
}
const runTestProvenanceScope = new AsyncLocalStorage<RunTestProvenanceScope | null>()

export function runWithTestProvenance<T>(scope: RunTestProvenanceScope | null, work: () => T): T {
  return runTestProvenanceScope.run(scope, work)
}

export function getRunTestProvenance(tenantId: string, userId: string) {
  const scope = runTestProvenanceScope.getStore()
  if (!scope) return null
  if (scope.tenantId !== tenantId || scope.userId !== userId) {
    throw new Error('RUN_TEST_PROVENANCE_IDENTITY_MISMATCH')
  }
  return {
    run_origin: scope.run_origin,
    ...(scope.test_actor ? { test_actor: scope.test_actor } : {}),
  }
}

type AuditAction = 'create' | 'update' | 'delete' | 'soft_delete' | 'restore'
type AuditOp = 'I' | 'U' | 'D'
type AuditStatus = 'success' | 'conflict' | 'failed'

interface AuditRevisionInput {
  tableName: string
  recordPk: string
  op: AuditOp
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
}

interface AuditMutationInput {
  action: AuditAction
  entityType: string
  entityId: string
  parentEntityType?: string | null
  parentEntityId?: string | null
  status?: AuditStatus
  revisions: AuditRevisionInput[]
}

interface ComputedDiff {
  patch: Record<string, unknown>
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  changedFields: string[]
}

function sanitizeValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString()
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item))
  }

  if (value && typeof value === 'object') {
    const obj: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      obj[key] = sanitizeValue(nested)
    }
    return obj
  }

  return value
}

function toRecord(value: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!value) {
    return {}
  }
  return sanitizeValue(value) as Record<string, unknown>
}

function computeDiff(revision: AuditRevisionInput): ComputedDiff {
  const beforeRow = toRecord(revision.before)
  const afterRow = toRecord(revision.after)

  if (revision.op === 'I') {
    const changedFields = Object.keys(afterRow).sort()
    return {
      patch: afterRow,
      before: null,
      after: afterRow,
      changedFields,
    }
  }

  if (revision.op === 'D') {
    const changedFields = Object.keys(beforeRow).sort()
    const patch: Record<string, unknown> = {}
    for (const key of changedFields) {
      patch[key] = null
    }
    return {
      patch,
      before: beforeRow,
      after: null,
      changedFields,
    }
  }

  const keys = new Set<string>([...Object.keys(beforeRow), ...Object.keys(afterRow)])

  const changedFields: string[] = []
  const patch: Record<string, unknown> = {}
  const beforeChanged: Record<string, unknown> = {}
  const afterChanged: Record<string, unknown> = {}

  for (const key of keys) {
    const beforeValue = beforeRow[key]
    const afterValue = afterRow[key]
    if (JSON.stringify(beforeValue) !== JSON.stringify(afterValue)) {
      changedFields.push(key)
      patch[key] = afterValue
      beforeChanged[key] = beforeValue
      afterChanged[key] = afterValue
    }
  }

  changedFields.sort()

  return {
    patch,
    before: beforeChanged,
    after: afterChanged,
    changedFields,
  }
}

export class AuditLogService {
  private db = getDatabase()

  getDb(): Kysely<Database> {
    return this.db
  }

  /**
   * Attach provenance to a canonical writer that has no normal revision. The caller supplies its
   * own write transaction; no-op outside an admitted mail-derived output. A replay of one durable
   * step/object reuses its audit entry, including calendar projection upserts.
   */
  async logPrincipalMailProvenance(
    executor: DbExecutor,
    input: { tenantId: string; tableName: string; recordPk: string; parentEntityType?: string; parentEntityId?: string }
  ): Promise<void> {
    const scope = principalMailAuditScope.getStore()
    if (!scope) return
    if (!executor.isTransaction) throw new Error('MAIL_AUDIT_TRANSACTION_REQUIRED')
    if (scope.tenantId !== input.tenantId) throw new Error('MAIL_AUDIT_TENANT_MISMATCH')
    const provenance = scope.provenance
    const identity = provenance.run_id && provenance.step_id
      ? `${input.tenantId}:${provenance.run_id}:${provenance.step_id}:${input.tableName}:${input.recordPk}`
      : null
    if (identity) {
      await sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`.execute(executor)
      const existing = await executor.selectFrom('audit_revisions')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('table_name', '=', input.tableName)
        .where('record_pk', '=', input.recordPk)
        .where(sql<boolean>`patch -> 'principal_mail_provenance' @> ${JSON.stringify({ run_id: provenance.run_id, step_id: provenance.step_id })}::jsonb`)
        .executeTakeFirst()
      if (existing) return
    }
    await this.logMutation(executor, {
      tenantId: input.tenantId,
      traceId: crypto.randomUUID(),
      actorType: 'ai_employee', actorId: scope.agentId, source: 'canonical-agent:principal-mail',
    }, {
      action: 'update', entityType: input.tableName, entityId: input.recordPk,
      parentEntityType: input.parentEntityType, parentEntityId: input.parentEntityId,
      revisions: [{ tableName: input.tableName, recordPk: input.recordPk, op: 'U', before: {}, after: {} }],
    })
  }

  async logMutation(
    executor: DbExecutor,
    context: MutationContext,
    input: AuditMutationInput
  ): Promise<void> {
    if (input.revisions.length === 0) {
      return
    }

    const scope = principalMailAuditScope.getStore()
    if (scope && !executor.isTransaction) throw new Error('MAIL_AUDIT_TRANSACTION_REQUIRED')
    if (scope && scope.tenantId !== context.tenantId) throw new Error('MAIL_AUDIT_TENANT_MISMATCH')
    const activityCreatedAt = new Date()
    await logMaintenanceJob.ensureCurrentPartitions(
      ['audit_activity', 'audit_revisions'],
      activityCreatedAt
    )

    const author = recordedAuthor(context.actorType, context.actorId)
    const activity = await executor
      .insertInto('audit_activity')
      .values({
        tenant_id: context.tenantId,
        trace_id: context.traceId,
        actor_type: principalMailAuditScope.getStore() ? 'ai_employee' : author.actorType,
        actor_id: principalMailAuditScope.getStore()?.agentId ?? author.actorId,
        source: context.source,
        action: input.action,
        status: input.status ?? 'success',
        entity_type: input.entityType,
        entity_id: input.entityId,
        parent_entity_type: input.parentEntityType ?? null,
        parent_entity_id: input.parentEntityId ?? null,
        ip: context.ip ?? null,
        user_agent: context.userAgent ?? null,
        created_at: activityCreatedAt,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow()

    for (const revision of input.revisions) {
      const diff = computeDiff(revision)
      // Like mail provenance, this is audit metadata, never a Task column or changed field.
      // Only the original committed creation may label a Task; replays/updates cannot retag it.
      if (input.action === 'create' && input.entityType === 'task' &&
          revision.tableName === 'task' && revision.op === 'I' && runTestProvenanceScope.getStore()) {
        if (!executor.isTransaction || context.actorType !== 'user') {
          throw new Error('RUN_TEST_PROVENANCE_REQUIRES_USER_TRANSACTION')
        }
        // Insert diffs share their initial patch/after object; keep metadata out of after.
        diff.patch = {
          ...diff.patch,
          run_provenance: getRunTestProvenance(context.tenantId, context.actorId),
        }
      }
      const mailScope = principalMailAuditScope.getStore()
      if (mailScope) {
        if (mailScope.tenantId !== context.tenantId) throw new Error('MAIL_AUDIT_TENANT_MISMATCH')
        diff.patch.principal_mail_provenance = mailScope.provenance
      }

      await executor
        .insertInto('audit_revisions')
        .values({
          tenant_id: context.tenantId,
          activity_id: activity.id,
          activity_created_at: activity.created_at,
          table_name: revision.tableName,
          record_pk: revision.recordPk,
          op: revision.op,
          patch: diff.patch,
          before: diff.before,
          after: diff.after,
          changed_fields: diff.changedFields,
          created_at: new Date(),
        })
        .execute()
    }
  }
}

export const auditLogService = new AuditLogService()
