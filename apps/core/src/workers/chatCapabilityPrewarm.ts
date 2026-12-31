import type { Kysely } from 'kysely'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { redactSensitiveForLog } from '../services/logging/SensitiveLogRedaction'
import type { WorkerRuntimeOwnership } from './WorkerRuntimeOwnership'

const DEMO_OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'

let warmThread: ((payload: string) => void) | undefined

/** A browser need not still be attached when the worker settles the answer. */
export function prewarmCompletedChat(tenantId: string, userId: string, threadId: string) {
  warmThread?.([tenantId, userId, threadId].join('/'))
}

/** Warm the existing actor-bound DATA alongside the running dedicated Demo consumer. */
export async function prewarmDemoChatCapabilityGraph(input: {
  getDb: () => Kysely<any>
  ownership: Pick<WorkerRuntimeOwnership, 'processName' | 'runtimeEnvironment'>
  enabledQueueKeys: readonly string[]
  tenantIds: readonly string[]
  waitForConsumers: () => Promise<void>
}): Promise<void> {
  const ownedQueue = input.ownership.processName === 'sara-core-worker-demo-chat' || input.ownership.processName === 'sara-core-worker-demo-hot-chat'
    ? 'ai_employee_chat'
    : input.ownership.processName === 'sara-core-worker-demo-proactive' ? 'ai_employee_proactive' : null
  if (input.ownership.runtimeEnvironment !== 'demo' ||
      !ownedQueue || !input.enabledQueueKeys.includes(ownedQueue)) return

  await input.waitForConsumers()
  const db = input.getDb()
  const configuredTenants = new Set(input.tenantIds)
  const tenantIds = configuredTenants.delete(DEMO_OWNER_TENANT_ID)
    ? [DEMO_OWNER_TENANT_ID, ...configuredTenants]
    : [...configuredTenants]

  // Multiple tenants warm concurrently, but resolve the worker modules only once.
  const readers = () => Promise.all([
    import('../toolbroker/capabilities/CapabilityGraphSnapshotService'),
    import('../services/OwnIdentityService'),
    import('../ai-employees/canonical/sources/chat/capabilities'),
    ownedQueue === 'ai_employee_chat' ? import('../db/operations/chatMemoryInstructions') : null,
  ])
  let loading: ReturnType<typeof readers> | undefined

  async function warmTenant(tenantId: string, request?: { userId: string; threadId: string }): Promise<void> {
    const logFields = (event: string, part: string) => ({
      event,
      part,
      process_name: input.ownership.processName,
      tenant_id: tenantId,
      process_uptime_ms: Math.round(process.uptime() * 1000),
    })
    const logProgress = (event: string, part: string) => {
      console.info('[Chat capability graph prewarm]', JSON.stringify(logFields(event, part)))
    }
    const warmPart = async <T>(part: string, run: () => Promise<T>): Promise<T> => {
      try {
        const result = await run()
        logProgress('completed', part)
        return result
      } catch (error) {
        logProgress('failed', part)
        throw error
      }
    }

    logProgress('started', 'tenant')
    try {
      const context = { tenantId, tenantRole: 'worker', isPlatformAdmin: false }
      // A notification is only a hint. Check the actor and thread in this worker,
      // including a thread opened before there is a first turn or session.
      const actor = request ? await runWithDatabaseTenantContext({ ...context, userId: request.userId }, async () => {
        const { chatService } = await import('../services/ChatService')
        const member = await db.selectFrom('user_roles').select('role')
          .where('tenant_id', '=', tenantId).where('user_id', '=', request.userId)
          .where('role', 'in', ['admin', 'user']).executeTakeFirst()
        if (!member) return
        const thread = await chatService.getThreadById(request.threadId, tenantId, request.userId)
        if (!thread || thread.is_archived) return
        return { requested_by_user_id: request.userId, thread_id: thread.id, agent_session_id: thread.last_agent_session_id }
      }) : await warmPart('actor_lookup', () =>
        runWithDatabaseTenantContext({ ...context, userId: null }, () => db
          .selectFrom('chat_turn')
          .select(['requested_by_user_id', 'thread_id', 'agent_session_id'])
          .where('tenant_id', '=', tenantId)
          .where('requested_by_user_id', 'is not', null)
          .orderBy('created_at', 'desc')
          // A tenant has one current graph head. Predict its next actor from the latest
          // trusted turn; this is a cache warmup choice, never a bound on Chat's data access.
          .limit(1)
          .executeTakeFirst())
      )
      if (!actor?.requested_by_user_id) {
        console.info('[Chat capability graph prewarm]', JSON.stringify({
          ...logFields('skipped', 'tenant'), reason: 'no_previous_chat_actor',
        }))
        return
      }

      const userId = actor.requested_by_user_id
      await runWithDatabaseTenantContext({ ...context, userId }, async () => {
        const [{ CapabilityGraphSnapshotService }, { ownIdentityService }, { loadChatCapabilities }, instructions] =
          await (loading ??= readers())
        await warmPart('graph_snapshot', () => new CapabilityGraphSnapshotService(db).getCurrentSnapshot(tenantId))
        const sessionId = actor.agent_session_id
        await Promise.all([
          ...(instructions && (sessionId || request)
            ? [warmPart('user_context', () => instructions.prewarmChatInstructions(db, {
                tenantId, actorId: userId, threadId: actor.thread_id, sessionId: sessionId ?? undefined,
              }))] : []),
          warmPart('workspace_identity', () => ownIdentityService.getWorkspaceIdentityBlock(tenantId, userId)),
          // Populate only the canonical schema DATA caches. Live authority is still re-read.
          warmPart('capability_readiness', () => loadChatCapabilities(db, tenantId)),
        ])
      })
      logProgress('completed', 'tenant')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      // Do not log SQL, parameters, Error objects or credential-bearing messages.
      console.warn('[Chat capability graph prewarm]', JSON.stringify(redactSensitiveForLog({
        ...logFields('failed', 'tenant'),
        code: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
          ? code : 'CAPABILITY_GRAPH_PREWARM_FAILED',
      })))
      // This optimization never owns admission: a real Chat still checks the fresh stamp
      // through the same graph service, while a no-data Lean answer needs no graph at all.
    }
  }

  if (ownedQueue === 'ai_employee_chat') {
    const { onChatPrewarmHint } = await import('../ai-runtime/RuntimeConfigurationRevision')
    const warming = new Set<string>()
    warmThread = payload => {
      const fields = payload.split('/')
      if (fields.length !== 3 || !fields.every(id => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) return
      const [tenantId, userId, threadId] = fields as [string, string, string]
      if (!tenantIds.includes(tenantId) || warming.has(payload)) return
      warming.add(payload)
      void warmTenant(tenantId, { userId, threadId }).finally(() => warming.delete(payload))
    }
    onChatPrewarmHint(warmThread)
    await Promise.all(tenantIds.map(id => warmTenant(id)))
    return
  }

  for (const tenantId of tenantIds) {
    await warmTenant(tenantId)
  }
}
