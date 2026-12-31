import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import type { TeamReadAuthorizationContext } from '../read-model/contracts'
import type {
  TaskResponsibilityMandateReadPort,
  TeamReadAuthorizationPort,
  TeamReadSubject,
} from '../read-model/ports'
import type { TenantAccessService } from '../../services/TenantAccessService'
import {
  SHARED_WORK_RESPONSIBILITY_VERSION,
  SharedWorkResponsibilityError,
  type SharedWorkResponsibilityMandate,
} from './responsibility'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RESPONSIBILITY_REF = /^responsibility:[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/

interface MandateRow {
  readonly task_id: string
  readonly task_tenant_id: string
  readonly mandate_tenant_id: string | null
  readonly mandate_task_id: string | null
  readonly responsibility_ref: string | null
  readonly responsible_employee_id: string | null
  readonly mandate_version: string | number | bigint | null
}

function positiveSafeVersion(value: MandateRow['mandate_version']): number {
  const version = Number(value)
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_VERSION_INVALID',
      'Persisted mandate version must be a positive safe integer.'
    )
  }
  return version
}

/** Reads only the tenant/task-scoped mandate columns written by explicit CoreEngine Task commands. */
export class TaskResponsibilityMandateReadAdapter implements TaskResponsibilityMandateReadPort {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async loadTaskResponsibilityMandate(input: {
    readonly tenantId: string
    readonly taskId: string
  }): Promise<{
    readonly taskExists: boolean
    readonly mandate: SharedWorkResponsibilityMandate | null
  }> {
    if (!UUID.test(input.tenantId) || !UUID.test(input.taskId)) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_REF_INVALID',
        'Authenticated tenant and Task identifiers must be UUIDs.'
      )
    }
    const tenantId = input.tenantId.toLowerCase()
    const taskId = input.taskId.toLowerCase()
    const row = await this.db
      .selectFrom('task as task')
      .leftJoin('task_responsibility_mandate as mandate', (join) =>
        join
          .onRef('mandate.tenant_id', '=', 'task.tenant_id')
          .onRef('mandate.task_id', '=', 'task.id')
      )
      .select([
        'task.id as task_id',
        'task.tenant_id as task_tenant_id',
        'mandate.tenant_id as mandate_tenant_id',
        'mandate.task_id as mandate_task_id',
        'mandate.responsibility_ref as responsibility_ref',
        'mandate.responsible_employee_id as responsible_employee_id',
        'mandate.mandate_version as mandate_version',
      ])
      .where('task.tenant_id', '=', tenantId)
      .where('task.id', '=', taskId)
      .where('task.deleted_at', 'is', null)
      .executeTakeFirst()
    if (!row) return { taskExists: false, mandate: null }

    const persisted = row as MandateRow
    if (persisted.task_tenant_id.toLowerCase() !== tenantId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_TENANT_MISMATCH',
        'Persisted Task belongs to another tenant.'
      )
    }
    if (persisted.task_id.toLowerCase() !== taskId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_SCOPE_MISMATCH',
        'Persisted Task does not match the requested Task.'
      )
    }
    const mandateFields = [
      persisted.mandate_tenant_id,
      persisted.mandate_task_id,
      persisted.responsibility_ref,
      persisted.responsible_employee_id,
      persisted.mandate_version,
    ]
    if (mandateFields.every((field) => field === null)) {
      return { taskExists: true, mandate: null }
    }
    if (mandateFields.some((field) => field === null)) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_REF_INVALID',
        'Persisted mandate row is incomplete.'
      )
    }
    if (persisted.mandate_tenant_id!.toLowerCase() !== tenantId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_TENANT_MISMATCH',
        'Persisted mandate belongs to another tenant.'
      )
    }
    if (persisted.mandate_task_id!.toLowerCase() !== taskId) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_SCOPE_MISMATCH',
        'Persisted mandate belongs to another Task.'
      )
    }
    if (
      persisted.responsibility_ref !== `responsibility:${taskId}` ||
      !RESPONSIBILITY_REF.test(persisted.responsibility_ref!)
    ) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_REF_INVALID',
        'Persisted mandate reference does not match the canonical Task responsibility reference.'
      )
    }
    if (!UUID.test(persisted.responsible_employee_id!)) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_REF_INVALID',
        'Persisted responsible employee identifier is invalid.'
      )
    }
    return {
      taskExists: true,
      mandate: {
        schemaVersion: SHARED_WORK_RESPONSIBILITY_VERSION,
        tenantId,
        responsibilityRef: persisted.responsibility_ref! as `responsibility:${string}`,
        responsibleEmployeeId: persisted.responsible_employee_id!.toLowerCase(),
        mandateVersion: positiveSafeVersion(persisted.mandate_version!),
        scope: { kind: 'task', taskRef: `task:${taskId}` },
      },
    }
  }
}

/** Admin-only gate; all other subjects fail closed and tenant scope remains server supplied. */
export class TaskResponsibilityAdminOnlyAuthorizationPort implements TeamReadAuthorizationPort {
  constructor(private readonly tenantAccess?: Pick<TenantAccessService, 'isPlatformAdmin'>) {}

  async canRead(
    input: TeamReadAuthorizationContext & { readonly subject: TeamReadSubject }
  ): Promise<boolean> {
    if (input.subject.kind !== 'task_responsibility') return false
    const tenantAccess =
      this.tenantAccess ?? (await import('../../services/TenantAccessService')).tenantAccessService
    return tenantAccess.isPlatformAdmin(input.actorId)
  }
}
