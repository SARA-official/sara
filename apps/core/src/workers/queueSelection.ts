import type { WorkerRuntimeEffectiveSettings } from '../services/PlatformRuntimeSettingsService'
import type { WorkerRuntimeOwnership } from './WorkerRuntimeOwnership'
import {
  DEMO_NON_HEARTBEAT_QUEUE_KEYS,
  getInteractiveWorkerQueuePlan,
} from './WorkerRuntimeOwnership'
import {
  getRuntimeHeartbeatQueueName,
  getReviewCenterPredictionQueueName,
  getRuntimeInteractiveQueueName,
} from '../queues/runtimeQueueNames'

export const HEARTBEAT_WORKER_QUEUE_KEYS = [
  'heartbeat_tick',
  'connector',
  'spam',
  'gate',
  'enrich',
  'feed',
  'asset_extract',
  'activity_aggregate',
  'object_enrich',
  'prepared_advance',
  'memory_firewall',
  'artifact_render',
] as const

export type WorkerQueueKey =
  | 'ai_employee_chat'
  | 'ai_employee_proactive'
  | (typeof DEMO_NON_HEARTBEAT_QUEUE_KEYS)[number]
  | (typeof HEARTBEAT_WORKER_QUEUE_KEYS)[number]

type WorkerQueueSettings = Pick<
  WorkerRuntimeEffectiveSettings,
  'SARA_WORKER_ENABLED_QUEUES' | 'HEARTBEAT_ENABLED' | 'HEARTBEAT_ENABLED_LANES'
>

type WorkerQueueSettingsState<T extends WorkerQueueSettings = WorkerQueueSettings> = {
  effective_settings: T
  effective_env: Partial<
    Record<'SARA_WORKER_ENABLED_QUEUES' | 'HEARTBEAT_ENABLED' | 'HEARTBEAT_ENABLED_LANES', string>
  >
}

export function isExplicitlyConfiguredEmptyDemoQueueGate(
  ownership: WorkerRuntimeOwnership,
  envSource: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    ownership.processRole === 'demo' &&
    ownership.processName === 'sara-core-worker-demo' &&
    Object.hasOwn(envSource, 'SARA_WORKER_ENABLED_QUEUES') &&
    envSource.SARA_WORKER_ENABLED_QUEUES?.trim() === ''
  )
}

export function enforceExplicitEmptyDemoQueueGate<T extends WorkerQueueSettingsState>(
  state: T,
  explicitlyConfiguredEmptyDemoGate: boolean
): T {
  if (!explicitlyConfiguredEmptyDemoGate) return state

  return {
    ...state,
    effective_settings: {
      ...state.effective_settings,
      SARA_WORKER_ENABLED_QUEUES: [],
      HEARTBEAT_ENABLED: false,
      HEARTBEAT_ENABLED_LANES: [],
    },
    effective_env: {
      ...state.effective_env,
      SARA_WORKER_ENABLED_QUEUES: '',
      HEARTBEAT_ENABLED: 'false',
      HEARTBEAT_ENABLED_LANES: '',
    },
  }
}

/** Dedicated Demo execution partitions are deployment-local, not shared runtime overrides. */
export function enforceDemoChatQueuePartition<T extends WorkerQueueSettingsState>(
  state: T,
  ownership: WorkerRuntimeOwnership,
  configured: WorkerQueueSettings
): T {
  if (ownership.runtimeEnvironment !== 'demo') return state
  const chatRole = ownership.processName === 'sara-core-worker-demo-chat' || ownership.processName === 'sara-core-worker-demo-hot-chat'
  const proactiveRole = ownership.processName === 'sara-core-worker-demo-proactive'
  if (!chatRole && !proactiveRole && !configured.SARA_WORKER_ENABLED_QUEUES.some(key =>
    key === 'ai_employee_chat' || key === 'ai_employee_proactive')) return state
  const partitionKey = proactiveRole ? 'ai_employee_proactive' : 'ai_employee_chat'
  if ((chatRole || proactiveRole) && (configured.SARA_WORKER_ENABLED_QUEUES.length !== 1 ||
      configured.SARA_WORKER_ENABLED_QUEUES[0] !== partitionKey || configured.HEARTBEAT_ENABLED ||
      configured.HEARTBEAT_ENABLED_LANES.length > 0)) {
    throw new Error(`Demo dedicated worker requires explicit ${partitionKey}-only queues and disabled heartbeat.`)
  }
  return {
    ...state,
    effective_settings: { ...state.effective_settings,
      SARA_WORKER_ENABLED_QUEUES: [...configured.SARA_WORKER_ENABLED_QUEUES],
      HEARTBEAT_ENABLED: configured.HEARTBEAT_ENABLED,
      HEARTBEAT_ENABLED_LANES: [...configured.HEARTBEAT_ENABLED_LANES],
    },
    effective_env: { ...state.effective_env,
      SARA_WORKER_ENABLED_QUEUES: configured.SARA_WORKER_ENABLED_QUEUES.join(','),
      HEARTBEAT_ENABLED: String(configured.HEARTBEAT_ENABLED),
      HEARTBEAT_ENABLED_LANES: configured.HEARTBEAT_ENABLED_LANES.join(','),
    },
  }
}

export function getWorkerQueueRegistrationKeys(
  runtimeSettings: WorkerQueueSettings,
  explicitlyConfiguredEmptyDemoGate = false
): Set<WorkerQueueKey> {
  if (explicitlyConfiguredEmptyDemoGate) return new Set()

  const configured = runtimeSettings.SARA_WORKER_ENABLED_QUEUES as WorkerQueueKey[]
  if (configured.length > 0) return new Set(configured)

  const defaultKeys = runtimeSettings.HEARTBEAT_ENABLED
    ? [...DEMO_NON_HEARTBEAT_QUEUE_KEYS, ...HEARTBEAT_WORKER_QUEUE_KEYS]
    : [...DEMO_NON_HEARTBEAT_QUEUE_KEYS]
  return new Set(defaultKeys)
}

export function isWorkerQueueEnabled(
  registrationKeys: ReadonlySet<WorkerQueueKey>,
  key: WorkerQueueKey
): boolean {
  return registrationKeys.has(key)
}

export function shouldStartWorkerDamRunner(input: {
  processName?: WorkerRuntimeOwnership['processName']
  runtimeEnvironment: WorkerRuntimeOwnership['runtimeEnvironment']
  damRunnerEnabled: boolean
  assetExtractQueueEnabled: boolean
  assetExtractLaneEnabled: boolean
  assetExtractEnabled: boolean
}): boolean {
  return (
    (input.runtimeEnvironment === 'demo' ||
      (input.runtimeEnvironment === 'dev' && input.processName === 'sara-core-worker-dev-isolated' &&
        process.env.SARA_DEPLOYMENT_MODE === 'foss')) &&
    input.damRunnerEnabled &&
    input.assetExtractQueueEnabled &&
    input.assetExtractLaneEnabled &&
    input.assetExtractEnabled
  )
}

export function getOwnedWorkerQueues(input: {
  runtimeSettings: WorkerQueueSettings
  ownership: WorkerRuntimeOwnership
  registrationKeys: ReadonlySet<WorkerQueueKey>
  queueNames: Readonly<Record<WorkerQueueKey, string>>
  specializedPoolsEnabled: boolean
  specializedPoolQueueNames: readonly string[]
  registeredPoolQueueNames: readonly string[]
  preparedAdvanceQueueNames?: readonly string[]
}): string[] {
  const {
    runtimeSettings,
    ownership,
    registrationKeys,
    queueNames,
    specializedPoolsEnabled,
    specializedPoolQueueNames,
    registeredPoolQueueNames,
    preparedAdvanceQueueNames,
  } = input
  if (registrationKeys.size === 0) return []

  const keys: WorkerQueueKey[] = runtimeSettings.HEARTBEAT_ENABLED
    ? [...DEMO_NON_HEARTBEAT_QUEUE_KEYS, ...HEARTBEAT_WORKER_QUEUE_KEYS]
    : [...DEMO_NON_HEARTBEAT_QUEUE_KEYS]
  if (registrationKeys.has('ai_employee_chat')) keys.push('ai_employee_chat')
  if (registrationKeys.has('ai_employee_proactive')) keys.push('ai_employee_proactive')
  const interactiveQueues = getInteractiveWorkerQueuePlan(ownership)
  const specializedQueues =
    specializedPoolsEnabled && registrationKeys.has('workplanner') ? specializedPoolQueueNames : []

  return [
    ...keys.flatMap((key) => {
      if (!registrationKeys.has(key)) return []
      if (key === 'heartbeat_tick')
        return [
          queueNames.heartbeat_tick,
          getRuntimeHeartbeatQueueName('dispatch', ownership.runtimeEnvironment),
          getRuntimeHeartbeatQueueName('dispatch_mail', ownership.runtimeEnvironment),
        ]
      if (key === 'ai_employee') return interactiveQueues.aiEmployee
      if (key === 'ai_employee_chat' || key === 'ai_employee_proactive') return [getRuntimeInteractiveQueueName(ownership.runtimeEnvironment, key)]
      if (key === 'workplanner') return interactiveQueues.workPlannerCoordinator
      if (key === 'prepared_advance') {
        return preparedAdvanceQueueNames ?? [queueNames.prepared_advance]
      }
      return [queueNames[key]]
    }),
    ...specializedQueues,
    ...(registrationKeys.has('ai_employee')
      ? [getReviewCenterPredictionQueueName(ownership.runtimeEnvironment)]
      : []),
    ...registeredPoolQueueNames,
  ].filter((queueName, index, queues) => queues.indexOf(queueName) === index)
}
