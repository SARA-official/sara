import { BOARD_ENTITY_SCHEMA_MODES_V1 } from '@sara/contracts'
import { afterEach, expect, test, vi } from 'vitest'

const ORIGINAL_ENV = { ...process.env }

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
  vi.resetModules()
})

test('rollout flags default to enabled when unset', async () => {
  process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test'
  delete process.env.CORE_ENGINE_ENABLED
  delete process.env.CHAT_COMMAND_ENABLED
  delete process.env.STRICT_COMMAND_SCHEMA
  delete process.env.CORE_ENGINE_CANARY_ENABLED
  delete process.env.CORE_ENGINE_CANARY_TENANT_IDS
  delete process.env.CORE_ENGINE_CANARY_CHANNELS
  delete process.env.CAPABILITY_ENGINE_ENABLED
  delete process.env.CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED
  delete process.env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED
  delete process.env.TOOL_BROKER_CONTROLLED_WRITES_TENANT_ALLOWLIST
  delete process.env.SARA_BOARD_MEMBERSHIP_MODE
  delete process.env.SARA_BOARD_ENTITY_SCHEMA_MODE
  delete process.env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED

  const { env } = await import('./env')
  expect(env.CORE_ENGINE_ENABLED).toBe(true)
  expect(env.CHAT_COMMAND_ENABLED).toBe(true)
  expect(env.STRICT_COMMAND_SCHEMA).toBe(true)
  expect(env.CORE_ENGINE_CANARY_ENABLED).toBe(false)
  expect(env.CORE_ENGINE_CANARY_TENANT_IDS).toEqual([])
  expect(env.CORE_ENGINE_CANARY_CHANNELS).toEqual([])
  expect(env.CAPABILITY_ENGINE_ENABLED).toBe(true)
  expect(env.CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED).toBe(false)
  expect(env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED).toBe(true)
  expect(env.TOOL_BROKER_CONTROLLED_WRITES_TENANT_ALLOWLIST).toEqual([])
  expect(env.SARA_BOARD_MEMBERSHIP_MODE).toBe('legacy')
  expect(env.SARA_BOARD_ENTITY_SCHEMA_MODE).toBe('legacy')
  expect(env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED).toBe(false)
})

test('rollout flags parse false-like string values', async () => {
  process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test'
  process.env.CORE_ENGINE_ENABLED = 'false'
  process.env.CHAT_COMMAND_ENABLED = 'off'
  process.env.STRICT_COMMAND_SCHEMA = '0'
  process.env.CORE_ENGINE_CANARY_ENABLED = 'true'
  process.env.CORE_ENGINE_CANARY_TENANT_IDS = 't1,t2'
  process.env.CORE_ENGINE_CANARY_CHANNELS = 'chat,agent'
  process.env.CAPABILITY_ENGINE_ENABLED = 'false'
  process.env.CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED = 'yes'
  process.env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED = 'true'
  process.env.TOOL_BROKER_CONTROLLED_WRITES_TENANT_ALLOWLIST =
    '11111111-1111-4111-8111-111111111111, 22222222-2222-4222-8222-222222222222'
  process.env.SARA_BOARD_MEMBERSHIP_MODE = 'membership'
  process.env.SARA_BOARD_ENTITY_SCHEMA_MODE = 'schema'
  process.env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED = 'yes'

  const { env } = await import('./env')
  expect(env.CORE_ENGINE_ENABLED).toBe(false)
  expect(env.CHAT_COMMAND_ENABLED).toBe(false)
  expect(env.STRICT_COMMAND_SCHEMA).toBe(false)
  expect(env.CORE_ENGINE_CANARY_ENABLED).toBe(true)
  expect(env.CORE_ENGINE_CANARY_TENANT_IDS).toEqual(['t1', 't2'])
  expect(env.CORE_ENGINE_CANARY_CHANNELS).toEqual(['chat', 'agent'])
  expect(env.CAPABILITY_ENGINE_ENABLED).toBe(false)
  expect(env.CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED).toBe(true)
  expect(env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED).toBe(true)
  expect(env.TOOL_BROKER_CONTROLLED_WRITES_TENANT_ALLOWLIST).toEqual([
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ])
  expect(env.SARA_BOARD_MEMBERSHIP_MODE).toBe('membership')
  expect(env.SARA_BOARD_ENTITY_SCHEMA_MODE).toBe('schema')
  expect(env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED).toBe(true)
})

test('removed zero-consumer flags are absent from the validated environment', async () => {
  process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test'

  const { env } = await import('./env')

  expect('ANCHOR_FIRST_RESOLUTION' in env).toBe(false)
  expect('CORE_ENGINE_ENFORCE_NO_BYPASS' in env).toBe(false)
  expect('REPLAY_GATE_ENFORCED' in env).toBe(false)
  expect('CHAT_ALLOW_ENV_KEY_FALLBACK' in env).toBe(false)
  expect('PREPARED_OBJECTS_MEMORY_PROMOTION_ENABLED' in env).toBe(false)
  expect('CHAT_SIDECAR_DECISION_ENABLED' in env).toBe(false)
  expect('CHAT_STREAM_LEGACY_SEARCH_FALLBACK_ENABLED' in env).toBe(false)
  expect('CAPABILITY_ENGINE_CHAT_HANDOFF_ENABLED' in env).toBe(false)
  expect('CAPABILITY_CHAT_EXECUTION_ENABLED' in env).toBe(false)
})

/**
 * env-loader.ts restates the three stages as a literal rather than importing them, because it sits
 * on the boot path of every consumer of `env` and pulling the contracts package in for three
 * strings would be a real cost. These two tests are what keep the restatement honest: the accepted
 * set and the frozen wire contract are one fact, checked, rather than two facts that agree today.
 */
test('the accepted entity-schema stages are exactly the frozen contract enum', async () => {
  expect([...BOARD_ENTITY_SCHEMA_MODES_V1]).toEqual(['legacy', 'read_only', 'schema'])

  for (const mode of BOARD_ENTITY_SCHEMA_MODES_V1) {
    vi.resetModules()
    process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test'
    process.env.SARA_BOARD_ENTITY_SCHEMA_MODE = mode

    const { loadEnv } = await import('./env-loader')
    expect(loadEnv().SARA_BOARD_ENTITY_SCHEMA_MODE).toBe(mode)
  }
})

test('a stage outside the frozen contract fails validation instead of booting', async () => {
  vi.resetModules()
  process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:5432/test'
  process.env.SARA_BOARD_ENTITY_SCHEMA_MODE = 'entities'

  // validateEnv() calls process.exit(1) on a ZodError rather than throwing, so the assertion has
  // to be on the exit, not on a rejection. Stubbing it to throw is what lets the test observe the
  // refusal at all; without the stub the test process would leave here and report nothing.
  const exit = vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
    throw new Error(`process.exit:${String(code)}`)
  })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

  const { loadEnv } = await import('./env-loader')
  expect(() => loadEnv()).toThrow('process.exit:1')
  expect(errors.mock.calls.flat().join(' ')).toContain('SARA_BOARD_ENTITY_SCHEMA_MODE')

  exit.mockRestore()
  errors.mockRestore()
})
