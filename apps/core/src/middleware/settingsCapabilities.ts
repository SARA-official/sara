import type { FastifyReply, FastifyRequest } from 'fastify'
import { requireAuth, requirePlatformAdmin, setProtectedResponseNoStore } from './auth'

export type WorkspaceSettingsCapability =
  | 'workspace.ai_runtime.read'
  | 'workspace.ai_runtime.manage'
  | 'workspace.ai_runtime.force_delete'
  | 'workspace.prompt_policy.read'
  | 'workspace.prompt_policy.manage'
  | 'workspace.prompt_policy.publish'
  | 'workspace.prompt_evaluation.execute'
  | 'workspace.modules.manage'
  | 'workspace.runtime_diagnostics.read'
  | 'workspace.runtime_sessions.process'
  | 'workspace.search_policy.manage'
  | 'workspace.integration_credentials.manage'
  | 'workspace.limits.read'
  | 'workspace.limits.manage'
  | 'workspace.labs.access'

function selectedTenantId(request: FastifyRequest): string | null {
  return typeof request.tenantId === 'string' && request.tenantId.length > 0
    ? request.tenantId
    : null
}

export function workspaceCapabilityGranted(
  request: FastifyRequest,
  capability: WorkspaceSettingsCapability
): boolean {
  if (!request.user || !selectedTenantId(request)) return false
  if (request.isPlatformAdmin || request.user.is_platform_admin) return true
  if (capability === 'workspace.limits.read') return true
  const role = request.tenantRole ?? request.user.tenant_role
  return role === 'admin'
}

export function requireWorkspaceCapability(capability: WorkspaceSettingsCapability) {
  return async function workspaceCapabilityHook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    setProtectedResponseNoStore(reply)
    if (!request.user) {
      await requireAuth(request, reply)
      if (!request.user) return
    }
    if (!selectedTenantId(request)) {
      return reply.status(400).send({
        error: 'Active tenant is required',
        code: 'ACTIVE_TENANT_REQUIRED',
      })
    }
    if (!workspaceCapabilityGranted(request, capability)) {
      return reply.status(403).send({
        error: 'Workspace capability required',
        code: 'WORKSPACE_CAPABILITY_REQUIRED',
        capability,
      })
    }
  }
}

/** Provisional tenant-admin mapping; persisted delegation is outside Pareto. */
export const requireWorkspaceSettingsAdmin = requireWorkspaceCapability(
  'workspace.ai_runtime.manage'
)
/** Email-gate batch/model administration uses the existing workspace AI-management capability. */
export const requireWorkspaceEmailGateAdmin = requireWorkspaceCapability(
  'workspace.ai_runtime.manage'
)
export const requireWorkspaceSettingsRead = requireWorkspaceCapability('workspace.ai_runtime.read')
export const requireWorkspaceAiRuntimeRead = requireWorkspaceCapability('workspace.ai_runtime.read')
export const requireWorkspaceAiRuntimeManage = requireWorkspaceCapability(
  'workspace.ai_runtime.manage'
)
export const requireWorkspaceAiRuntimeForceDelete = requireWorkspaceCapability(
  'workspace.ai_runtime.force_delete'
)
export const requireWorkspacePromptRead = requireWorkspaceCapability('workspace.prompt_policy.read')
export const requireWorkspacePromptManage = requireWorkspaceCapability(
  'workspace.prompt_policy.manage'
)
export const requireWorkspacePromptPublish = requireWorkspaceCapability(
  'workspace.prompt_policy.publish'
)
export const requireWorkspacePromptEvaluate = requireWorkspaceCapability(
  'workspace.prompt_evaluation.execute'
)
export const requireWorkspaceModulesManage = requireWorkspaceCapability('workspace.modules.manage')
export const requireWorkspaceRuntimeDiagnostics = requireWorkspaceCapability(
  'workspace.runtime_diagnostics.read'
)
export const requireWorkspaceRuntimeProcess = requireWorkspaceCapability(
  'workspace.runtime_sessions.process'
)
export const requireWorkspaceSearchManage = requireWorkspaceCapability(
  'workspace.search_policy.manage'
)
export const requireWorkspaceIntegrationCredentials = requireWorkspaceCapability(
  'workspace.integration_credentials.manage'
)
export const requireWorkspaceLimitsRead = requireWorkspaceCapability('workspace.limits.read')
export const requireWorkspaceLimitsManage = requireWorkspaceCapability('workspace.limits.manage')
export const requireWorkspaceLabsAccess = requireWorkspaceCapability('workspace.labs.access')
export const requirePlatformDiagnostics = requirePlatformAdmin
