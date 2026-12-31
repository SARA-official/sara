import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { AIModelRuntimeConfigurationError } from './AIModelRuntimeResolver'
import { AgentRuntimeService } from './AgentRuntimeService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

function taskDatabase(input: { ownerUserId: string | null; assignedAgentId: string | null }) {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => ({
        rows: query.sql.includes('from "agent_model_config"')
          ? [{ model: 'agent-model', max_tokens: 1000 }]
          : query.sql.includes('from task as task')
            ? [{ user_id: input.ownerUserId, assigned_agent_id: input.assignedAgentId }]
            : [],
      }),
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used for model resolution')
      },
    }) as never
  return new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function runtime(userId: string | null) {
  return {
    execution: {
      source: 'settings_standard',
      tenant_id: TENANT,
      user_id: userId,
      provider: 'openai',
      provider_name: 'openai',
      model: 'tenant-default-model',
      credentialId: '55555555-5555-4555-8555-555555555555',
      apiKey: 'test-only-credential',
      baseURL: null,
      maxTokens: 1000,
      ignored_models: [],
    },
    metadata: {} as never,
  }
}

afterEach(() => vi.restoreAllMocks())

describe('Task model authority', () => {
  it('resolves an ownerless assigned Task from tenant + employee + exact Task, without a user or agent model override', async () => {
    const db = taskDatabase({ ownerUserId: null, assignedAgentId: AGENT })
    const resolve = vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockResolvedValue(runtime(null))
    try {
      const selected = await new AgentRuntimeService(db as never).resolveAgentModelRuntime(
        TENANT,
        AGENT,
        TASK
      )
      expect(resolve).toHaveBeenCalledWith({
        workload: 'agent.execution',
        userId: null,
        tenantId: TENANT,
        agentId: AGENT,
        requestId: `task:${TASK}`,
        legacyRuntimeKey: 'global.default',
        maxTokens: 1000,
      })
      expect(selected.user_id).toBeNull()
      expect(selected.model).toBe('tenant-default-model')
    } finally {
      await db.destroy()
    }
  })

  it('rejects a Task assigned to a different employee before resolving a model or credential', async () => {
    const db = taskDatabase({ ownerUserId: null, assignedAgentId: USER })
    const resolve = vi.spyOn(persistentAIWorkloadResolver, 'resolve')
    try {
      await expect(
        new AgentRuntimeService(db as never).resolveAgentModelRuntime(TENANT, AGENT, TASK)
      ).rejects.toThrow('Task does not belong to this tenant and AI employee.')
      expect(resolve).not.toHaveBeenCalled()
    } finally {
      await db.destroy()
    }
  })

  it('retains the human owner model path and surfaces missing tenant model configuration', async () => {
    const ownerDb = taskDatabase({ ownerUserId: USER, assignedAgentId: AGENT })
    const resolve = vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockResolvedValue(runtime(USER))
    try {
      await new AgentRuntimeService(ownerDb as never).resolveAgentModelRuntime(TENANT, AGENT, TASK)
      expect(resolve).toHaveBeenCalledWith({
        workload: 'agent.execution',
        userId: USER,
        tenantId: TENANT,
        legacyRuntimeKey: 'global.default',
        overrideModel: 'agent-model',
        overrideSource: 'agent_override',
        maxTokens: 1000,
      })
    } finally {
      await ownerDb.destroy()
    }

    const headlessDb = taskDatabase({ ownerUserId: null, assignedAgentId: AGENT })
    resolve.mockRejectedValueOnce(
      new AIModelRuntimeConfigurationError(
        'AI_RUNTIME_MODEL_NOT_CONFIGURED',
        'No tenant model configured.',
        null,
        null
      )
    )
    try {
      await expect(
        new AgentRuntimeService(headlessDb as never).resolveAgentModelRuntime(TENANT, AGENT, TASK)
      ).rejects.toMatchObject({ code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' })
    } finally {
      await headlessDb.destroy()
    }
  })
})
