import { describe, expect, it } from 'vitest'
import {
  demoRequestChatExecutionInternals,
  resolveDemoRequestChatExecutionEnabled,
} from './demoRequestChatExecution'

function enabledDemoEnvironment(overrides: Record<string, string | undefined> = {}) {
  return {
    ...demoRequestChatExecutionInternals.REQUIRED_DEMO_IDENTITY,
    SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED: 'true',
    ...overrides,
  }
}

function isolatedDemoEnvironment(
  processName = 'sara-core-demo',
  overrides: Record<string, string | undefined> = {}
) {
  const identity = demoRequestChatExecutionInternals.ISOLATED_DEMO_CORE_IDENTITIES.find(
    (candidate) => candidate.processName === processName
  )
  if (!identity) throw new Error(`Unknown isolated Demo Core process ${processName}`)
  return {
    SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED: 'true',
    ...demoRequestChatExecutionInternals.REQUIRED_ISOLATED_DEMO_CORE_IDENTITY,
    SARA_PROCESS_NAME: identity.processName,
    PORT: identity.port,
    SARA_SCHEMA_V1_SOURCE_ROOT: '/srv/sara/sara-demo',
    ...overrides,
  }
}

describe('Demo request Chat execution gate', () => {
  it('is disabled by default so Dev and production retain queue ownership', () => {
    expect(resolveDemoRequestChatExecutionEnabled({})).toBe(false)
    expect(
      resolveDemoRequestChatExecutionEnabled({
        SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED: 'false',
      })
    ).toBe(false)
  })

  it('accepts only the exact root-managed API-only Demo identity', () => {
    expect(resolveDemoRequestChatExecutionEnabled(enabledDemoEnvironment())).toBe(true)
  })

  it.each(['sara-core-demo', 'sara-core-demo-candidate'])(
    'accepts isolated API-only Demo Core %s with no worker or background execution',
    (processName) => {
      expect(resolveDemoRequestChatExecutionEnabled(isolatedDemoEnvironment(processName))).toBe(true)
    }
  )

  it.each([
    ['SARA_RUNTIME_ENVIRONMENT', 'dev'],
    ['SARA_WORKTREE_KEY', 'WT-DEMO-MUTABLE'],
    ['SARA_CORE_API_ONLY', 'false'],
    ['SARA_WORKER_PROCESS_ENABLED', 'true'],
    ['SARA_WORKER_ENABLED_QUEUES', 'ai_employee'],
    ['HEARTBEAT_ENABLED', 'true'],
    ['HEARTBEAT_ENABLED_LANES', 'chat'],
    ['DAM_JOB_RUNNER_ENABLED', 'true'],
    ['LEGACY_SYNC_QUEUE_ENABLED', 'true'],
    ['LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED', 'true'],
    ['TOOL_CATALOG_SYNC_ON_STARTUP', 'true'],
    ['SARA_SCHEMA_V1_CONTRACT_MODE', 'migrate'],
    ['SARA_SCHEMA_V1_SOURCE_ROOT', 'relative/demo'],
    ['HOST', '0.0.0.0'],
    ['PORT', '3001'],
  ])('rejects isolated Demo Core when %s is %s', (key, value) => {
    expect(() =>
      resolveDemoRequestChatExecutionEnabled(isolatedDemoEnvironment('sara-core-demo', { [key]: value }))
    ).toThrow('restricted to the root-managed API-only Demo Core')
  })

  it('rejects Demo worker and unknown Core process identities even when bridge opt-in is true', () => {
    expect(() =>
      resolveDemoRequestChatExecutionEnabled(
        isolatedDemoEnvironment('sara-core-demo', { SARA_PROCESS_NAME: 'sara-core-worker-demo' })
      )
    ).toThrow('restricted to the root-managed API-only Demo Core')
  })

  it.each([
    ['SARA_PROCESS_NAME', 'sara-core-dev'],
    ['SARA_WORKTREE_KEY', 'WT-DEV'],
    ['PORT', '3041'],
    ['SARA_CORE_API_ONLY', 'false'],
    ['SARA_WORKER_PROCESS_ENABLED', 'true'],
    ['SARA_WORKER_ENABLED_QUEUES', 'ai_employee'],
    ['HEARTBEAT_ENABLED', 'true'],
    ['DAM_JOB_RUNNER_ENABLED', 'true'],
  ])('fails closed when %s is %s', (key, value) => {
    expect(() =>
      resolveDemoRequestChatExecutionEnabled(enabledDemoEnvironment({ [key]: value }))
    ).toThrow('restricted to the root-managed API-only Demo Core')
  })

  it('rejects a malformed opt-in instead of treating it as disabled', () => {
    expect(() =>
      resolveDemoRequestChatExecutionEnabled({
        SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED: 'yes',
      })
    ).toThrow('must be exactly "true" or "false"')
  })
})
