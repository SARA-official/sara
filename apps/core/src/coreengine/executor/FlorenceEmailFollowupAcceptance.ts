import { proposalSourceAccess } from '../../services/ProposalAccess'
import { lockOwnedInboundEmailIdentity } from '../../db/repositories/emailMessage'
import { sql, type Transaction } from 'kysely'
import { z } from 'zod'

import { getDatabase, type AIProposalTable, type Database } from '../../config/database'
import { proposalService } from '../../services/ProposalService'
import { taskService, type CreateTaskInput } from '../../services/TaskService'
import type { RequestActorContext } from '../../services/logging/types'
import { OperationError } from '../../utils/errors'

type ProposalTask = { id: string; created?: boolean }

export interface FlorenceAcceptanceDependencies {
  withLock<T>(key: string, work: () => Promise<T>): Promise<T>
  getProposal(id: string, tenantId: string): Promise<AIProposalTable | undefined>
  getSource(tenantId: string, userId: string, sourceId: string): Promise<{ id: string } | undefined>
  getTask(tenantId: string, proposalId: string): Promise<ProposalTask | undefined>
  acceptProposal(
    id: string,
    tenantId: string,
    reviewerUserId?: string
  ): Promise<AIProposalTable | null>
  createTask(input: CreateTaskInput, actorContext: RequestActorContext): Promise<ProposalTask>
  afterCommit?(
    result: {
      proposal: AIProposalTable | null
      task: ProposalTask | null
      newlyAccepted: boolean
      taskCreated: boolean
    },
    tenantId: string
  ): Promise<void>
}

function productionDependencies(userId: string): FlorenceAcceptanceDependencies {
  // One instance per Accept invocation: all callbacks inside withLock use the same transaction.
  let activeTransaction: Transaction<Database> | null = null
  const database = () => activeTransaction ?? getDatabase()
  return {
    withLock: (key, work) =>
      getDatabase()
        .transaction()
        .execute(async (trx) => {
          activeTransaction = trx
          try {
            await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx)
            return await work()
          } finally {
            activeTransaction = null
          }
        }),
    getProposal: (id, tenantId) =>
      database()
        .selectFrom('ai_proposal')
        .selectAll()
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .where(proposalSourceAccess(userId, { write: true }))
        .forUpdate()
        .executeTakeFirst(),
    getSource: (tenantId, userId, sourceId) =>
      lockOwnedInboundEmailIdentity({ tenantId, trx: activeTransaction ?? undefined }, userId, sourceId),
    getTask: async (tenantId, proposalId) => {
      const tasks = await database()
        .selectFrom('task')
        .select(['id', 'deleted_at'])
        .where('tenant_id', '=', tenantId)
        .where('origin_proposal_id', '=', proposalId)
        .limit(2)
        .execute()
      if (tasks.length > 1) {
        throw new OperationError('Multiple Tasks have the same origin proposal', 'CONFLICT', 409)
      }
      if (tasks[0]?.deleted_at) {
        throw new OperationError('Origin proposal Task has been archived', 'CONFLICT', 409)
      }
      return tasks[0]
    },
    acceptProposal: (id, tenantId, reviewerUserId) => {
      if (!activeTransaction) throw new Error('Florence Accept transaction is missing')
      return proposalService.acceptWithinTransaction(
        activeTransaction,
        id,
        tenantId,
        reviewerUserId
      )
    },
    createTask: async (input, actorContext) => {
      if (!activeTransaction) throw new Error('Florence Accept transaction is missing')
      return taskService.createWithinTransaction(activeTransaction, input, actorContext)
    },
    afterCommit: async (result, tenantId) => {
      // Effects are emitted only after the proposal and Task have committed together.
      if (result.newlyAccepted && result.proposal) {
        await proposalService.afterProposalTransitionCommitted(result.proposal)
      }
      if (result.taskCreated && result.task) {
        await taskService.afterTaskCreateCommitted(result.task.id, tenantId)
      }
    },
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isFlorenceMailProposal(proposal: AIProposalTable): boolean {
  const metrics = record(proposal.performance_metrics)
  const source = record(record(proposal.plan).source)
  return (
    metrics.source_feature === 'mails' ||
    metrics.source_entity_type === 'email_message' ||
    source.source_feature === 'mails' ||
    source.source_entity_type === 'email_message'
  )
}

function taskInputForProposal(
  proposal: AIProposalTable,
  tenantId: string,
  userId: string
): { sourceId: string; taskInput: CreateTaskInput } {
  const metrics = record(proposal.performance_metrics)
  const source = record(record(proposal.plan).source)
  const sourceId = source.source_entity_id
  if (
    proposal.type !== 'next_action' ||
    proposal.auto_execute ||
    metrics.source_feature !== 'mails' ||
    metrics.source_route !== '/feed' ||
    metrics.source_entity_type !== 'email_message' ||
    metrics.source_entity_id !== sourceId ||
    source.source_feature !== 'mails' ||
    source.source_route !== '/feed' ||
    source.source_entity_type !== 'email_message' ||
    source.source_type !== 'email_message' ||
    source.source_id !== sourceId ||
    source.tenant_id !== tenantId ||
    source.user_id !== userId ||
    typeof source.hat_id !== 'string' ||
    !source.hat_id ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    !Array.isArray(proposal.actions) ||
    proposal.actions.length !== 1
  ) {
    throw new OperationError(
      'Email follow-up proposal has no exact authorized source/action',
      'POLICY_VIOLATION',
      403
    )
  }

  const action = record(proposal.actions[0])
  const preview = record(action.payload_preview)
  if (
    action.tool !== 'task.create' ||
    action.intent !== 'tasks.create' ||
    action.requires_approval !== true ||
    typeof preview.title !== 'string' ||
    !preview.title.trim() ||
    (preview.description !== undefined && typeof preview.description !== 'string') ||
    (preview.due_date !== undefined &&
      preview.due_date !== null &&
      typeof preview.due_date !== 'string')
  ) {
    throw new OperationError(
      'Email follow-up proposal has no exact Task action',
      'POLICY_VIOLATION',
      403
    )
  }

  const parsedDueDate =
    preview.due_date === undefined || preview.due_date === null
      ? null
      : z.string().datetime({ offset: true }).safeParse(preview.due_date)
  if (parsedDueDate && !parsedDueDate.success) {
    throw new OperationError('Email follow-up due date is invalid', 'VALIDATION_ERROR', 400)
  }
  const dueDate = parsedDueDate?.success ? new Date(parsedDueDate.data) : undefined
  const description = [
    typeof preview.description === 'string' ? preview.description.trim() : undefined,
    `Source email: email_message:${sourceId}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  return {
    sourceId,
    taskInput: {
      tenantId,
      originProposalId: proposal.id,
      hatId: source.hat_id,
      title: preview.title.trim(),
      description,
      status: 'todo',
      dueDate,
    },
  }
}

/** Called only by the existing CoreEngine proposal.accept action. */
export async function acceptFlorenceEmailFollowup(
  input: {
    proposalId: string
    tenantId: string
    userId: string
    reviewerUserId?: string
    actorContext: RequestActorContext
  },
  deps: FlorenceAcceptanceDependencies = productionDependencies(input.userId)
): Promise<{
  handled: boolean
  proposal: AIProposalTable | null
  task: ProposalTask | null
  newlyAccepted: boolean
  taskCreated: boolean
}> {
  const initial = await deps.getProposal(input.proposalId, input.tenantId)
  if (!initial) {
    throw new OperationError('Proposal not found for tenant', 'NOT_FOUND', 404)
  }
  if (!isFlorenceMailProposal(initial)) {
    return { handled: false, proposal: null, task: null, newlyAccepted: false, taskCreated: false }
  }
  if (input.actorContext.actorType !== 'user') {
    throw new OperationError(
      'Email follow-up acceptance requires the mailbox user',
      'POLICY_VIOLATION',
      403
    )
  }

  const result = await deps.withLock(
    `florence-email-followup:${input.tenantId}:${input.proposalId}`,
    async () => {
      const proposal = await deps.getProposal(input.proposalId, input.tenantId)
      if (!proposal || !isFlorenceMailProposal(proposal)) {
        throw new OperationError('Email follow-up proposal not found for tenant', 'NOT_FOUND', 404)
      }
      const { sourceId, taskInput } = taskInputForProposal(proposal, input.tenantId, input.userId)
      if (proposal.status !== 'proposed' && proposal.status !== 'accepted') {
        throw new OperationError('Email follow-up proposal is not acceptable', 'CONFLICT', 409)
      }

      if (!(await deps.getSource(input.tenantId, input.userId, sourceId))) {
        throw new OperationError(
          'Source email is no longer readable by this user',
          'NOT_FOUND',
          404
        )
      }

      const existingTask = await deps.getTask(input.tenantId, proposal.id)
      if (existingTask) {
        if (proposal.status !== 'accepted') {
          throw new OperationError('Email follow-up Task exists before acceptance', 'CONFLICT', 409)
        }
        return {
          handled: true,
          proposal,
          task: existingTask,
          newlyAccepted: false,
          taskCreated: false,
        }
      }

      const accepted =
        proposal.status === 'accepted'
          ? proposal
          : await deps.acceptProposal(proposal.id, input.tenantId, input.reviewerUserId)
      if (!accepted || accepted.status !== 'accepted' || accepted.tenant_id !== input.tenantId) {
        throw new OperationError('Email follow-up acceptance failed', 'CONFLICT', 409)
      }
      const task = await deps.createTask(taskInput, input.actorContext)
      return {
        handled: true,
        proposal: accepted,
        task,
        newlyAccepted: proposal.status === 'proposed',
        taskCreated: task.created !== false,
      }
    }
  )
  try {
    await deps.afterCommit?.(result, input.tenantId)
  } catch (error) {
    // Both business rows are already committed; never report a false failure that invites
    // another Task. The canonical post-commit services report their own delivery failures.
    console.error('[FlorenceEmailFollowupAcceptance] Post-commit projection failed', error)
  }
  return result
}
