/**
 * Approval Service
 *
 * Implements two-person workflow for high-risk agent actions.
 * Requires human approval before certain tools can be executed.
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

import { getDatabase } from '../config/database'
import { workItemService } from './WorkItemService'

export interface CreateApprovalRequestInput {
  workItemId: string
  requestedByAgentId: string
  reason: string
}

export class ApprovalService {
  private db = getDatabase()

  /**
   * Request approval for a work item
   */
  async requestApproval(input: CreateApprovalRequestInput) {
    const id = crypto.randomUUID()

    await this.db
      .insertInto('ai_approval_request')
      .values({
        id,
        work_item_id: input.workItemId,
        requested_by_agent_id: input.requestedByAgentId,
        status: 'pending',
        reason: input.reason,
      })
      .execute()

    return this.getById(id)
  }

  /**
   * Approve a request
   */
  async approve(approvalId: string, approverId: string) {
    const request = await this.getById(approvalId)

    if (!request) {
      throw new Error('Approval request not found')
    }

    if (request.status !== 'pending') {
      throw new Error('Request already processed')
    }

    await this.db
      .updateTable('ai_approval_request')
      .set({
        status: 'approved',
        approver_id: approverId,
        responded_at: new Date(),
      })
      .where('id', '=', approvalId)
      .execute()

    // Unblock the work item
    await workItemService.start(request.work_item_id)

    return this.getById(approvalId)
  }

  /**
   * Reject a request
   */
  async reject(approvalId: string, approverId: string, reason: string) {
    const request = await this.getById(approvalId)

    if (!request) {
      throw new Error('Approval request not found')
    }

    if (request.status !== 'pending') {
      throw new Error('Request already processed')
    }

    await this.db
      .updateTable('ai_approval_request')
      .set({
        status: 'rejected',
        approver_id: approverId,
        response: reason,
        responded_at: new Date(),
      })
      .where('id', '=', approvalId)
      .execute()

    // Block the work item
    await workItemService.block(request.work_item_id, reason)

    return this.getById(approvalId)
  }

  /**
   * Get approval request by ID
   */
  async getById(id: string) {
    return this.db
      .selectFrom('ai_approval_request')
      .where('id', '=', id)
      .selectAll()
      .executeTakeFirst()
  }

  /**
   * Get pending requests for a user
   */
  async getPendingForUser(approverId: string) {
    return this.db
      .selectFrom('ai_approval_request')
      .where('approver_id', '=', approverId)
      .where('status', '=', 'pending')
      .selectAll()
      .execute()
  }
}

export const approvalService = new ApprovalService()
