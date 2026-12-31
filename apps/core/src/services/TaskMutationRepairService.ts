import crypto from 'crypto'
import { getDatabase } from '../config/database'
import type { AgentToolMutationRepairTable } from '../config/database'
import { SYSTEM_ACTOR_ID } from './logging/types'
import { taskService } from './TaskService'

type Db = ReturnType<typeof getDatabase>

type TaskStatus = 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'

type RepairStatus = AgentToolMutationRepairTable['status']

interface RepairableTaskRow {
  id: string
  tenant_id: string
  parent_task_id: string | null
  assigned_agent_id: string | null
  status: string
  deleted_at: Date | null
}

export interface TaskMutationRepairProcessInput {
  tenantId?: string | null
  parentTaskId?: string | null
  limit?: number
  dryRun?: boolean
  includeBlocked?: boolean
}

export interface TaskMutationRepairProcessResult {
  scanned: number
  repaired: number
  reconciled: number
  blocked: number
  failed: number
  planned: number
  results: Array<{
    repair_id: string
    status: 'repaired' | 'reconciled' | 'blocked' | 'failed' | 'planned'
    task_id: string | null
    message: string
  }>
}

const TASK_STATUSES = new Set<TaskStatus>([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
])

const TERMINAL_STATUSES = new Set(['done', 'cancelled'])
const REPAIR_KIND = 'task_create_assignment_after_create'

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function uuidValue(value: unknown): string | null {
  const string = stringValue(value)
  if (!string) return null
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(string)
    ? string
    : null
}

function statusValue(value: unknown): TaskStatus | null {
  const string = stringValue(value)
  return string && TASK_STATUSES.has(string as TaskStatus) ? (string as TaskStatus) : null
}

function parsedRepair(row: AgentToolMutationRepairTable): Record<string, unknown> | null {
  const parsedError = objectRecord(objectRecord(row.error_json)?.parsed_error)
  return objectRecord(objectRecord(parsedError?.detected)?.repair)
}

function requestedAssignedAgentId(row: AgentToolMutationRepairTable): string | null {
  const repair = parsedRepair(row)
  return (
    uuidValue(repair?.requested_assigned_agent_id) ||
    uuidValue(row.normalized_input_json.assigned_agent_id) ||
    uuidValue(row.original_input_json.assigned_agent_id)
  )
}

function requestedStatus(row: AgentToolMutationRepairTable): TaskStatus | null {
  const repair = parsedRepair(row)
  return (
    statusValue(repair?.requested_status) ||
    statusValue(row.normalized_input_json.status) ||
    statusValue(row.original_input_json.status)
  )
}

function requestedTitle(row: AgentToolMutationRepairTable): string | null {
  return stringValue(row.normalized_input_json.title) || stringValue(row.original_input_json.title)
}

function rowParentTaskId(row: AgentToolMutationRepairTable): string | null {
  const repair = parsedRepair(row)
  return (
    uuidValue(repair?.parent_task_id) ||
    uuidValue(row.parent_task_id) ||
    uuidValue(row.normalized_input_json.parent_task_id) ||
    uuidValue(row.original_input_json.parent_task_id)
  )
}

function rowTargetTaskId(row: AgentToolMutationRepairTable): string | null {
  const repair = parsedRepair(row)
  const parentTaskId = rowParentTaskId(row)
  const targetTaskId =
    uuidValue(repair?.target_task_id) ||
    uuidValue(repair?.result_entity_id) ||
    uuidValue(row.result_entity_id) ||
    uuidValue(row.target_task_id)

  return targetTaskId && targetTaskId !== parentTaskId ? targetTaskId : null
}

function nextRetryAt(attempts: number): Date {
  return new Date(Date.now() + Math.max(1, attempts) * 60_000)
}

export class TaskMutationRepairService {
  constructor(private readonly db: Db = getDatabase()) {}

  async processPendingTaskMutationRepairs(
    input: TaskMutationRepairProcessInput = {}
  ): Promise<TaskMutationRepairProcessResult> {
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
    const rows = input.dryRun
      ? await this.loadRows(input, limit)
      : await this.claimRows(input, limit)
    const result: TaskMutationRepairProcessResult = {
      scanned: rows.length,
      repaired: 0,
      reconciled: 0,
      blocked: 0,
      failed: 0,
      planned: 0,
      results: [],
    }

    for (const row of rows) {
      const outcome = await this.processOne(row, Boolean(input.dryRun))
      result.results.push(outcome)
      result[outcome.status] += 1
    }

    return result
  }

  private async loadRows(input: TaskMutationRepairProcessInput, limit: number) {
    const statuses: RepairStatus[] = input.includeBlocked
      ? ['pending', 'retrying', 'blocked']
      : ['pending', 'retrying']
    let query = this.db
      .selectFrom('agent_tool_mutation_repair')
      .selectAll()
      .where('tool_name', '=', 'task_create')
      .where('status', 'in', statuses)
      .orderBy('created_at', 'asc')
      .limit(limit)

    if (!input.includeBlocked) query = query.where('next_retry_at', '<=', new Date())
    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)
    if (input.parentTaskId) query = query.where('parent_task_id', '=', input.parentTaskId)

    return (await query.execute()) as AgentToolMutationRepairTable[]
  }

  private async claimRows(input: TaskMutationRepairProcessInput, limit: number) {
    return this.db.transaction().execute(async (trx) => {
      const statuses: RepairStatus[] = input.includeBlocked
        ? ['pending', 'retrying', 'blocked']
        : ['pending', 'retrying']
      let query = trx
        .selectFrom('agent_tool_mutation_repair')
        .selectAll()
        .where('tool_name', '=', 'task_create')
        .where('status', 'in', statuses)
        .orderBy('created_at', 'asc')
        .limit(limit)
        .forUpdate()

      if (!input.includeBlocked) query = query.where('next_retry_at', '<=', new Date())
      if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)
      if (input.parentTaskId) query = query.where('parent_task_id', '=', input.parentTaskId)

      const rows = (await query.execute()) as AgentToolMutationRepairTable[]
      const now = new Date()
      for (const row of rows) {
        await trx
          .updateTable('agent_tool_mutation_repair')
          .set({
            status: 'retrying',
            attempts: row.attempts + 1,
            last_attempt_at: now,
            updated_at: now,
          })
          .where('id', '=', row.id)
          .execute()
        row.status = 'retrying'
        row.attempts += 1
        row.last_attempt_at = now
        row.updated_at = now
      }
      return rows
    })
  }

  private async processOne(
    row: AgentToolMutationRepairTable,
    dryRun: boolean
  ): Promise<TaskMutationRepairProcessResult['results'][number]> {
    try {
      const kind = stringValue(parsedRepair(row)?.kind)
      const requestedAgentId = requestedAssignedAgentId(row)
      if (kind && kind !== REPAIR_KIND) {
        return this.finish(row, 'blocked', null, `Unsupported repair kind: ${kind}`, dryRun)
      }
      if (!requestedAgentId) {
        return this.finish(
          row,
          'blocked',
          null,
          'No requested AI assignee in original payload',
          dryRun
        )
      }

      const target = await this.resolveTargetTask(row)
      if (!target.task) {
        return this.finish(row, 'blocked', null, target.reason, dryRun)
      }

      const task = target.task
      if (task.deleted_at || TERMINAL_STATUSES.has(task.status)) {
        return this.finish(
          row,
          'blocked',
          task.id,
          'Target task is deleted or terminal; not reviving automatically',
          dryRun
        )
      }

      const requestedTaskStatus = requestedStatus(row)
      const needsAssignee = task.assigned_agent_id !== requestedAgentId
      const needsStatus = Boolean(requestedTaskStatus && task.status !== requestedTaskStatus)

      if (!needsAssignee && !needsStatus) {
        return this.finish(
          row,
          'reconciled',
          task.id,
          'Task already matches requested repair state',
          dryRun
        )
      }

      if (dryRun) {
        return {
          repair_id: row.id,
          status: 'planned',
          task_id: task.id,
          message: `Would repair task assignment${needsStatus ? ' and status' : ''}`,
        }
      }

      await taskService.update(
        task.id,
        {
          assignedAgentId: requestedAgentId,
          ...(requestedTaskStatus ? { status: requestedTaskStatus } : {}),
        },
        {
          traceId: crypto.randomUUID(),
          actorType: 'system',
          actorId: SYSTEM_ACTOR_ID,
          source: 'task_tool_repair',
        },
        row.tenant_id
      )

      const verified = await this.loadTask(row.tenant_id, task.id)
      if (
        !verified ||
        verified.assigned_agent_id !== requestedAgentId ||
        (requestedTaskStatus && verified.status !== requestedTaskStatus)
      ) {
        throw new Error('Repair update did not persist requested assignment/status')
      }

      return this.finish(row, 'repaired', task.id, 'Task assignment repair applied', dryRun)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return this.fail(row, message, dryRun)
    }
  }

  private async resolveTargetTask(row: AgentToolMutationRepairTable): Promise<{
    task: RepairableTaskRow | null
    reason: string
  }> {
    const exactTaskId = rowTargetTaskId(row)
    if (exactTaskId) {
      const task = await this.loadTask(row.tenant_id, exactTaskId)
      return task
        ? { task, reason: 'Exact target task found' }
        : { task: null, reason: 'Exact target task no longer exists' }
    }

    const parentTaskId = rowParentTaskId(row)
    const title = requestedTitle(row)
    if (!parentTaskId || !title) {
      return { task: null, reason: 'Legacy repair row lacks target task id and match keys' }
    }

    const lowerBound = new Date(row.created_at.getTime() - 2 * 60_000)
    const upperBound = new Date(row.created_at.getTime() + 30_000)
    const candidates = (await this.db
      .selectFrom('task')
      .select(['id', 'tenant_id', 'parent_task_id', 'assigned_agent_id', 'status', 'deleted_at'])
      .where('tenant_id', '=', row.tenant_id)
      .where('parent_task_id', '=', parentTaskId)
      .where('title', '=', title)
      .where('created_at', '>=', lowerBound)
      .where('created_at', '<=', upperBound)
      .where('deleted_at', 'is', null)
      .where('status', 'not in', ['done', 'cancelled'])
      .execute()) as RepairableTaskRow[]

    if (candidates.length === 1) {
      return { task: candidates[0], reason: 'Matched legacy repair row by parent/title/time' }
    }
    if (candidates.length === 0) {
      return { task: null, reason: 'No matching legacy task found' }
    }
    return { task: null, reason: `Ambiguous legacy task match (${candidates.length} candidates)` }
  }

  private async loadTask(tenantId: string, taskId: string): Promise<RepairableTaskRow | null> {
    return (await this.db
      .selectFrom('task')
      .select(['id', 'tenant_id', 'parent_task_id', 'assigned_agent_id', 'status', 'deleted_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirst()) as RepairableTaskRow | null
  }

  private async finish(
    row: AgentToolMutationRepairTable,
    status: 'repaired' | 'reconciled' | 'blocked',
    taskId: string | null,
    message: string,
    dryRun: boolean
  ): Promise<TaskMutationRepairProcessResult['results'][number]> {
    if (!dryRun) {
      const dbStatus: RepairStatus = status === 'repaired' ? 'succeeded' : status
      await this.db
        .updateTable('agent_tool_mutation_repair')
        .set({
          status: dbStatus,
          result_entity_type: taskId ? 'task' : row.result_entity_type,
          result_entity_id: taskId ?? row.result_entity_id,
          error_json: {
            ...(objectRecord(row.error_json) ?? {}),
            repair_result: { status, message, task_id: taskId },
          },
          resolved_at: new Date(),
          next_retry_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', row.id)
        .execute()
    }

    return {
      repair_id: row.id,
      status,
      task_id: taskId,
      message,
    }
  }

  private async fail(
    row: AgentToolMutationRepairTable,
    message: string,
    dryRun: boolean
  ): Promise<TaskMutationRepairProcessResult['results'][number]> {
    if (!dryRun) {
      const exhausted = row.max_attempts > 0 && row.attempts >= row.max_attempts
      await this.db
        .updateTable('agent_tool_mutation_repair')
        .set({
          status: exhausted ? 'failed' : 'pending',
          error_json: {
            ...(objectRecord(row.error_json) ?? {}),
            repair_result: { status: exhausted ? 'failed' : 'pending', message },
          },
          next_retry_at: exhausted ? null : nextRetryAt(row.attempts),
          updated_at: new Date(),
        })
        .where('id', '=', row.id)
        .execute()
    }

    return {
      repair_id: row.id,
      status: 'failed',
      task_id: rowTargetTaskId(row),
      message,
    }
  }
}

export const taskMutationRepairService = new TaskMutationRepairService()
