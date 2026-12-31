/**
 * Work Items API Client
 *
 * Provides methods for interacting with the AI work items API.
 * Supports work item management and approval workflows.
 *
 * Reference: docs/milestones/18-ai-employees.md
 */

import { getAuthHeaders } from '../auth-utils';
import { getApiBaseUrl } from '../api-config';

// Work item types
export type WorkItemStatus = 'open' | 'in_progress' | 'blocked' | 'done';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface WorkItem {
  id: string;
  project_id: string | null;
  assigned_agent_id: string | null;
  source_thread_id: string | null;
  required_skills: string[];
  required_tools: string[];
  status: WorkItemStatus;
  started_at: string | null;
  completed_at: string | null;
  final_post_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRequest {
  id: string;
  work_item_id: string;
  requested_by_agent_id: string | null;
  approver_id: string | null;
  status: ApprovalStatus;
  reason: string | null;
  response: string | null;
  responded_at: string | null;
  created_at: string;
}

export interface CreateWorkItemInput {
  project_id: string;
  assigned_agent_id: string;
  source_thread_id?: string;
  required_skills?: string[];
  required_tools?: string[];
}

export interface WorkItemFilters {
  agent_id?: string;
  project_id?: string;
  status?: WorkItemStatus;
}

/**
 * Get work items with optional filters
 */
export async function getWorkItems(filters?: WorkItemFilters): Promise<WorkItem[]> {
  const params = new URLSearchParams();
  if (filters?.agent_id) params.set('agent_id', filters.agent_id);
  if (filters?.project_id) params.set('project_id', filters.project_id);
  if (filters?.status) params.set('status', filters.status);

  const queryString = params.toString();
  const url = `${getApiBaseUrl()}/api/work-items${queryString ? `?${queryString}` : ''}`;

  const response = await fetch(url, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch work items: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Get a single work item by ID
 */
export async function getWorkItemById(id: string): Promise<WorkItem> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/${id}`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch work item: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Get active work items for an agent
 */
export async function getActiveWorkItemsForAgent(agentId: string): Promise<WorkItem[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/agent/${agentId}/active`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch active work items: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Check if agent can accept new work
 */
export async function canAgentAcceptWork(agentId: string, maxConcurrent = 5): Promise<{ canAccept: boolean; maxConcurrent: number }> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/agent/${agentId}/can-accept-work?max_concurrent=${maxConcurrent}`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to check work capacity: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Create a new work item
 */
export async function createWorkItem(input: CreateWorkItemInput): Promise<WorkItem> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw new Error(`Failed to create work item: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Start working on a work item
 */
export async function startWorkItem(id: string): Promise<WorkItem> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/${id}/start`, {
    method: 'POST',
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to start work item: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Complete a work item with result
 */
export async function completeWorkItem(id: string, finalPostId: string): Promise<WorkItem> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/${id}/complete`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ final_post_id: finalPostId }),
  });

  if (!response.ok) {
    throw new Error(`Failed to complete work item: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Block a work item with reason
 */
export async function blockWorkItem(id: string, reason: string): Promise<WorkItem> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/${id}/block`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ reason }),
  });

  if (!response.ok) {
    throw new Error(`Failed to block work item: ${response.statusText}`);
  }

  return response.json();
}

// ============================================================
// Approval Request Functions
// ============================================================

/**
 * Get pending approval requests
 */
export async function getPendingApprovalRequests(approverId: string): Promise<ApprovalRequest[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/approvals/pending?approver_id=${approverId}`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch approval requests: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Get approval request by ID
 */
export async function getApprovalRequestById(approvalId: string): Promise<ApprovalRequest> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/approvals/${approvalId}`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch approval request: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Create an approval request
 */
export async function createApprovalRequest(input: {
  work_item_id: string;
  requested_by_agent_id: string;
  reason: string;
}): Promise<ApprovalRequest> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/approvals`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw new Error(`Failed to create approval request: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Approve an approval request
 */
export async function approveRequest(approvalId: string, approverId: string): Promise<ApprovalRequest> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/approvals/${approvalId}/approve`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ approver_id: approverId }),
  });

  if (!response.ok) {
    throw new Error(`Failed to approve request: ${response.statusText}`);
  }

  return response.json();
}

/**
 * Reject an approval request
 */
export async function rejectRequest(approvalId: string, approverId: string, reason: string): Promise<ApprovalRequest> {
  const response = await fetch(`${getApiBaseUrl()}/api/work-items/approvals/${approvalId}/reject`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ approver_id: approverId, reason }),
  });

  if (!response.ok) {
    throw new Error(`Failed to reject request: ${response.statusText}`);
  }

  return response.json();
}
