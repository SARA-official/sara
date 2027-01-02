/**
 * Temporary request-owned Chat execution for root-managed Demo Core processes.
 *
 * This bridge exists only until Demo owns an isolated worker/runtime. The root launcher must opt
 * in and prove the exact API-only Demo identity. A present-but-invalid opt-in is fatal: silently
 * falling back to a shared queue would cross the Demo/Dev ownership boundary this bridge closes.
 */

export const DEMO_REQUEST_CHAT_EXECUTION_FLAG = 'SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED' as const

export type DemoRequestChatExecutionEnvironment = Readonly<Record<string, string | undefined>>

const capturedRootEnvironment: DemoRequestChatExecutionEnvironment = Object.freeze({
  SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED: process.env.SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED,
  SARA_RUNTIME_ENVIRONMENT: process.env.SARA_RUNTIME_ENVIRONMENT,
  SARA_PROCESS_NAME: process.env.SARA_PROCESS_NAME,
  SARA_WORKTREE_KEY: process.env.SARA_WORKTREE_KEY,
  SARA_CORE_API_ONLY: process.env.SARA_CORE_API_ONLY,
  SARA_WORKER_PROCESS_ENABLED: process.env.SARA_WORKER_PROCESS_ENABLED,
  SARA_WORKER_ENABLED_QUEUES: process.env.SARA_WORKER_ENABLED_QUEUES,
  SARA_SCHEMA_V1_CONTRACT_MODE: process.env.SARA_SCHEMA_V1_CONTRACT_MODE,
  SARA_SCHEMA_V1_SOURCE_ROOT: process.env.SARA_SCHEMA_V1_SOURCE_ROOT,
  HEARTBEAT_ENABLED: process.env.HEARTBEAT_ENABLED,
  SARA_HEARTBEAT_ENABLED: process.env.SARA_HEARTBEAT_ENABLED,
  HEARTBEAT_ENABLED_LANES: process.env.HEARTBEAT_ENABLED_LANES,
  DAM_JOB_RUNNER_ENABLED: process.env.DAM_JOB_RUNNER_ENABLED,
  LEGACY_SYNC_QUEUE_ENABLED: process.env.LEGACY_SYNC_QUEUE_ENABLED,
  LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED: process.env.LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED,
  TOOL_CATALOG_SYNC_ON_STARTUP: process.env.TOOL_CATALOG_SYNC_ON_STARTUP,
  HOST: process.env.HOST,
  PORT: process.env.PORT,
  PUBLIC_URL: process.env.PUBLIC_URL,
})

const REQUIRED_DEMO_IDENTITY = {
  SARA_RUNTIME_ENVIRONMENT: 'dev',
  SARA_PROCESS_NAME: 'sara-core-demo',
  SARA_WORKTREE_KEY: 'WT-DEMO-MUTABLE',
  SARA_CORE_API_ONLY: 'true',
  SARA_WORKER_PROCESS_ENABLED: 'false',
  SARA_WORKER_ENABLED_QUEUES: '',
  HEARTBEAT_ENABLED: 'false',
  SARA_HEARTBEAT_ENABLED: 'false',
  HEARTBEAT_ENABLED_LANES: '',
  DAM_JOB_RUNNER_ENABLED: 'false',
  LEGACY_SYNC_QUEUE_ENABLED: 'false',
  LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED: 'false',
  TOOL_CATALOG_SYNC_ON_STARTUP: 'false',
  HOST: '127.0.0.1',
  PORT: '3011',
  PUBLIC_URL: 'https://demo.hosted-sara.example',
} as const

const ISOLATED_DEMO_CORE_IDENTITIES = [
  { processName: 'sara-core-demo', port: '3011' },
  { processName: 'sara-core-demo-candidate', port: '3111' },
] as const

const REQUIRED_ISOLATED_DEMO_CORE_IDENTITY = {
  SARA_RUNTIME_ENVIRONMENT: 'demo',
  SARA_WORKTREE_KEY: 'demo',
  SARA_CORE_API_ONLY: 'true',
  SARA_WORKER_PROCESS_ENABLED: 'false',
  HEARTBEAT_ENABLED: 'false',
  SARA_HEARTBEAT_ENABLED: 'false',
  HEARTBEAT_ENABLED_LANES: '',
  DAM_JOB_RUNNER_ENABLED: 'false',
  LEGACY_SYNC_QUEUE_ENABLED: 'false',
  LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED: 'false',
  TOOL_CATALOG_SYNC_ON_STARTUP: 'false',
  HOST: '127.0.0.1',
  SARA_SCHEMA_V1_CONTRACT_MODE: 'governed-demo-source',
} as const

function identityMismatches(
  expected: Readonly<Record<string, string>>,
  source: DemoRequestChatExecutionEnvironment
): string[] {
  return Object.entries(expected).flatMap(([key, value]) => {
    const actual = source[key]
    return actual === value ? [] : [`${key}=${JSON.stringify(actual ?? null)}`]
  })
}

function isolatedDemoCoreMismatches(source: DemoRequestChatExecutionEnvironment): string[] {
  const processIdentity = ISOLATED_DEMO_CORE_IDENTITIES.find(
    (identity) => identity.processName === source.SARA_PROCESS_NAME
  )
  const mismatches = identityMismatches(
    {
      ...REQUIRED_ISOLATED_DEMO_CORE_IDENTITY,
      SARA_PROCESS_NAME: processIdentity?.processName ?? 'sara-core-demo',
      PORT: processIdentity?.port ?? '3011',
    },
    source
  )
  if (!processIdentity) {
    mismatches.push(`SARA_PROCESS_NAME=${JSON.stringify(source.SARA_PROCESS_NAME ?? null)}`)
  }
  if (source.SARA_WORKER_ENABLED_QUEUES?.trim()) {
    mismatches.push(
      `SARA_WORKER_ENABLED_QUEUES=${JSON.stringify(source.SARA_WORKER_ENABLED_QUEUES)}`
    )
  }
  if (!source.SARA_SCHEMA_V1_SOURCE_ROOT?.startsWith('/')) {
    mismatches.push(
      `SARA_SCHEMA_V1_SOURCE_ROOT=${JSON.stringify(source.SARA_SCHEMA_V1_SOURCE_ROOT ?? null)}`
    )
  }
  return mismatches
}

export function resolveDemoRequestChatExecutionEnabled(
  source: DemoRequestChatExecutionEnvironment
): boolean {
  const flag = source[DEMO_REQUEST_CHAT_EXECUTION_FLAG]?.trim().toLowerCase()
  if (!flag || flag === 'false') return false
  if (flag !== 'true') {
    throw new Error(`${DEMO_REQUEST_CHAT_EXECUTION_FLAG} must be exactly "true" or "false".`)
  }

  const mutableDemoMismatches = identityMismatches(REQUIRED_DEMO_IDENTITY, source)
  const isolatedDemoMismatches = isolatedDemoCoreMismatches(source)
  if (mutableDemoMismatches.length > 0 && isolatedDemoMismatches.length > 0) {
    const mismatches = [
      ...mutableDemoMismatches.map((item) => `mutable: ${item}`),
      ...isolatedDemoMismatches.map((item) => `isolated: ${item}`),
    ]
    throw new Error(
      `${DEMO_REQUEST_CHAT_EXECUTION_FLAG}=true is restricted to the root-managed API-only Demo Core; invalid identity: ${mismatches.join(', ')}`
    )
  }
  return true
}

const capturedDemoRequestChatExecutionEnabled =
  resolveDemoRequestChatExecutionEnabled(capturedRootEnvironment)

export function isDemoRequestChatExecutionEnabled(): boolean {
  return capturedDemoRequestChatExecutionEnabled
}

export const demoRequestChatExecutionInternals = {
  REQUIRED_DEMO_IDENTITY,
  ISOLATED_DEMO_CORE_IDENTITIES,
  REQUIRED_ISOLATED_DEMO_CORE_IDENTITY,
}
