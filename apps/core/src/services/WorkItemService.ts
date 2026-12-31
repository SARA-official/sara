/**
 * Work Item Service
 *
 * Manages AI-Employee work items to prevent runaway agents.
 * Links all agent actions to trackable work items.
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

import { getDatabase } from '../config/database';

export interface CreateWorkItemInput {
  projectId: string;
  assignedAgentId: string;
  sourceThreadId?: string;
  requiredSkills: string[];
  requiredTools: string[];
}

export class WorkItemService {
  private db() {
    return getDatabase();
  }

  /**
   * Create a new work item for an agent
   */
  async create(input: CreateWorkItemInput) {
    const id = crypto.randomUUID();

    await this.db()
      .insertInto('ai_work_item')
      .values({
        id,
        project_id: input.projectId,
        assigned_agent_id: input.assignedAgentId,
        source_thread_id: input.sourceThreadId,
        required_skills: JSON.stringify(input.requiredSkills),
        required_tools: JSON.stringify(input.requiredTools),
        status: 'open',
      })
      .execute();

    return this.getById(id);
  }

  /**
   * Start working on a work item
   */
  async start(workItemId: string) {
    await this.db()
      .updateTable('ai_work_item')
      .set({
        status: 'in_progress',
        started_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', workItemId)
      .execute();

    return this.getById(workItemId);
  }

  /**
   * Mark work item as blocked
   */
  async block(workItemId: string, reason: string) {
    await this.db()
      .updateTable('ai_work_item')
      .set({
        status: 'blocked',
        updated_at: new Date(),
      })
      .where('id', '=', workItemId)
      .execute();

    return this.getById(workItemId);
  }

  /**
   * Complete work item with final forum post
   */
  async complete(workItemId: string, finalPostId: string) {
    await this.db()
      .updateTable('ai_work_item')
      .set({
        status: 'done',
        final_post_id: finalPostId,
        completed_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', workItemId)
      .execute();

    return this.getById(workItemId);
  }

  /**
   * Get work item by ID
   */
  async getById(id: string) {
    return this.db()
      .selectFrom('ai_work_item')
      .where('id', '=', id)
      .selectAll()
      .executeTakeFirst();
  }

  /**
   * Get active work items for an agent
   */
  async getActiveForAgent(agentId: string) {
    return this.db()
      .selectFrom('ai_work_item')
      .where('assigned_agent_id', '=', agentId)
      .where('status', 'in', ['open', 'in_progress'])
      .selectAll()
      .execute();
  }

  /**
   * Check if agent has too many active work items (prevent runaway)
   */
  async canAcceptNewWork(agentId: string, maxConcurrent = 5): Promise<boolean> {
    const active = await this.getActiveForAgent(agentId);
    return active.length < maxConcurrent;
  }
}

export const workItemService = new WorkItemService();
