import { randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { getDatabase } from '../config/database'
import { getDefaultNewChatAgentLoopVersionId } from '../ai-employees/registry'
import { executeCanonicalAgentArtifactCreateTool } from '../ai-employees/canonical/tools/executor/artifactCreate'
import { createRunForSessionService, finishRunForSessionService } from '../db/repositories/agentSession'
import { createChatSession } from '../services/chat/createChatSession'
import { chatService } from '../services/ChatService'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from '../services/standardEmployees'
import { createThreadSchema } from '../routes/chat/threadSchemas'
import { TenantAccessService } from '../services/TenantAccessService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

/** A private TEST thread supplies genuine server-owned causation to the canonical writer. */
export function createPlaygroundDocumentCreateService(request: FastifyRequest) {
  const create = async (_name: string, value: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId || !request.tenantMemberships?.some(m => m.tenant_id === tenantId))
      throw new Error('PLAYGROUND_ACTOR_REQUIRED')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DOCUMENT_ARGUMENTS_INVALID')
    const args = value as Record<string, unknown>
    if (Object.keys(args).some(k => !['format', 'spec'].includes(k)) || !['document', 'presentation'].includes(String(args.format)) ||
        !args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) throw new Error('DOCUMENT_ARGUMENTS_INVALID')
    const spec = args.spec as Record<string, unknown>
    const firstSlide = Array.isArray(spec.slides) ? spec.slides[0] : null
    const title = typeof spec.title === 'string' && spec.title.trim() ? spec.title :
      firstSlide && typeof firstSlide === 'object' && typeof (firstSlide as Record<string, unknown>).title === 'string'
        ? (firstSlide as Record<string, unknown>).title as string : 'Presentation'
    if (args.format === 'document' && (typeof spec.title !== 'string' || !spec.title.trim())) throw new Error('DOCUMENT_TITLE_REQUIRED')
    const db = getDatabase()
    const baseAgent = () => db.selectFrom('agent').select('id').where('tenant_id', '=', tenantId).where('status', '=', 'active')
    const agent = await baseAgent().where('agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY).executeTakeFirst()
      ?? await baseAgent().orderBy('updated_at', 'desc').executeTakeFirst()
    if (!agent) throw new Error('CHAT_AGENT_NOT_CONFIGURED')
    signal.throwIfAborted()
    const thread = await chatService.createThread({ ...createThreadSchema.parse({ title: `TEST 5.49 SDK doc.create ${randomUUID()}`, context_type: 'none' }),
      tenant_id: tenantId, owner_user_id: userId, visibility: 'private' })
    let sessionId: string | undefined
    let runId: string | undefined
    let succeeded = false
    try {
      const loop = getDefaultNewChatAgentLoopVersionId()
      const session = await createChatSession(db, tenantId, thread.id, agent.id, loop)
      sessionId = session.id
      runId = randomUUID()
      const now = new Date()
      await createRunForSessionService({ tenantId }, { id: runId, session_id: sessionId,
        run_type: 'manual', execution_mode: 'live', agent_loop_version: loop, decision_state_before: null,
        decision_state_after: null, stop_reason: null, prompt_hash: null, policy_id: null, model_id: null,
        tool_scope_hash: null, tool_scope_snapshot_json: {}, action_log_id: null, cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0, executed_action_count: 0, error_json: null,
        started_at: now, finished_at: null, created_at: now, updated_at: now })
      signal.throwIfAborted()
      const payload = { type: args.format, title, schema: `${args.format}.v1`, spec }
      const result = await executeCanonicalAgentArtifactCreateTool({ db, input: { tenantId, userId, agentId: agent.id,
        toolName: 'artifact_create', payload, runtime: { sessionId, runId, toolCallId: randomUUID(), throwIfStopped: async () => signal.throwIfAborted() } },
        parsed: { data: payload } } as Parameters<typeof executeCanonicalAgentArtifactCreateTool>[0])
      if (!result) throw new Error('DOCUMENT_CREATE_UNAVAILABLE')
      const parsed = JSON.parse(result) as { receipt?: { artifact_ref?: string }; [key: string]: unknown }
      if (!parsed.receipt?.artifact_ref) throw new Error(`DOCUMENT_CREATE_FAILED: ${result}`)
      succeeded = true
      return { ...parsed, complete: true }
    } finally {
      try {
        if (sessionId && runId) await finishRunForSessionService({ tenantId }, sessionId, runId,
          { stop_reason: succeeded ? 'completed' : 'failed', finished_at: new Date(), updated_at: new Date() })
      } finally {
        await chatService.updateThread(thread.id, tenantId, { is_archived: true }, userId)
      }
    }
  }
  return async (name: string, value: unknown, signal: AbortSignal) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) throw new Error('PLAYGROUND_ACTOR_REQUIRED')
    signal.throwIfAborted()
    const access = await new TenantAccessService({ db: getDatabase() }).resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
    const member = access.memberships.find(entry => entry.tenant_id === tenantId)
    if (!member) throw new Error('SDK_PRINCIPAL_NOT_AUTHORIZED')
    return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: member.role === 'platform_admin' ? 'user' : member.role, isPlatformAdmin: false },
      () => create(name, value, signal))
  }
}
