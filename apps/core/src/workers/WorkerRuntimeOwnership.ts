import { hotChatQueue } from '../config/demoHot'
import type {
  RootManagedRuntimeEnvironment,
  RuntimeEnvironment,
  WorkerReleaseChannel,
} from '../config/runtimeEnvironment'
import {
  getReviewCenterPredictionQueueName,
  getRuntimeHeartbeatQueueName,
  getRuntimeInteractiveQueueNames,
  getRuntimeQueueName,
  isReleaseSha,
  LEGACY_INTERACTIVE_QUEUE_NAMES,
  type RuntimeHeartbeatQueueKind,
  type RuntimeQueueJobProvenance,
} from '../queues/runtimeQueueNames'

export type WorkerProcessRole = 'main' | 'dev' | 'demo'
export type WorkerCompatibilityMode = 'disabled' | 'legacy_global_app_jobs'

export interface WorkerRuntimeOwnership {
  processName:
    | 'sara-core-worker-main'
    | 'sara-core-worker-dev'
    | 'sara-core-worker-dev-isolated'
    | 'sara-core-worker-demo'
    | 'sara-core-worker-demo-chat'
    | 'sara-core-worker-demo-hot-chat'
    | 'sara-core-worker-demo-proactive'
  processRole: WorkerProcessRole
  runtimeEnvironment: RuntimeEnvironment
  releaseChannel: WorkerReleaseChannel
  compatibilityMode: WorkerCompatibilityMode
  productionWorkerCutoverEnabled: boolean
}

export const DEMO_NON_HEARTBEAT_QUEUE_KEYS = [
  'ingest',
  'planner',
  'writer',
  'learner',
  'agentic',
  'workflow',
  'workplanner',
  'evidence_research',
  'ai_employee',
  'communication_rebuild',
] as const

export function resolveWorkerRuntimeOwnership(
  input: RootManagedRuntimeEnvironment
): WorkerRuntimeOwnership {
  const processName = input.workerProcessName
  const processRole =
    processName === 'sara-core-worker-main'
      ? 'main'
      : processName === 'sara-core-worker-dev' || processName === 'sara-core-worker-dev-isolated'
        ? 'dev'
        : processName === 'sara-core-worker-demo' || processName === 'sara-core-worker-demo-chat' || processName === 'sara-core-worker-demo-hot-chat' ||
          processName === 'sara-core-worker-demo-proactive'
          ? 'demo'
          : null
  if (!processRole) {
    throw new Error(
      'SARA_PROCESS_NAME must be exactly "sara-core-worker-main", "sara-core-worker-dev", "sara-core-worker-dev-isolated", "sara-core-worker-demo", "sara-core-worker-demo-chat", "sara-core-worker-demo-hot-chat", or "sara-core-worker-demo-proactive".'
    )
  }
  const ownedProcessName = processName as WorkerRuntimeOwnership['processName']
  if (!input.workerReleaseChannel) {
    throw new Error('SARA_WORKER_RELEASE_CHANNEL must be explicit for worker startup.')
  }

  const expectedEnvironment: RuntimeEnvironment =
    processRole === 'main' ? 'production' : processRole
  const expectedChannel: WorkerReleaseChannel = processRole
  if (
    input.runtimeEnvironment !== expectedEnvironment ||
    input.workerReleaseChannel !== expectedChannel
  ) {
    throw new Error(
      `Worker channel/process mismatch: ${ownedProcessName} requires environment=${expectedEnvironment} release_channel=${expectedChannel}.`
    )
  }
  if (processRole === 'main' && !input.productionWorkerCutoverEnabled) {
    throw new Error(
      'sara-core-worker-main remains disabled until SARA_PRODUCTION_WORKER_CUTOVER_ENABLED=true.'
    )
  }
  if (processRole === 'main' && input.legacyGlobalCompatibilityEnabled) {
    throw new Error('Legacy global compatibility is owned only by the pre-cutover dev worker.')
  }
  if (processRole === 'demo' && input.legacyGlobalCompatibilityEnabled) {
    throw new Error('Demo worker cannot own legacy global compatibility queues.')
  }
  if (
    ownedProcessName === 'sara-core-worker-dev-isolated' &&
    (input.legacyGlobalCompatibilityEnabled || input.productionWorkerCutoverEnabled)
  ) {
    throw new Error('Isolated Dev worker cannot own legacy queues or production cutover.')
  }
  if (
    processRole === 'dev' &&
    input.legacyGlobalCompatibilityEnabled &&
    input.productionWorkerCutoverEnabled
  ) {
    throw new Error('Legacy global compatibility must be disabled after production cutover.')
  }
  if (
    ownedProcessName === 'sara-core-worker-dev' &&
    !input.legacyGlobalCompatibilityEnabled &&
    !input.productionWorkerCutoverEnabled
  ) {
    throw new Error(
      'The pre-cutover dev worker must explicitly retain legacy global compatibility ownership.'
    )
  }

  return {
    processName: ownedProcessName,
    processRole,
    runtimeEnvironment: input.runtimeEnvironment,
    releaseChannel: input.workerReleaseChannel,
    compatibilityMode: input.legacyGlobalCompatibilityEnabled
      ? 'legacy_global_app_jobs'
      : 'disabled',
    productionWorkerCutoverEnabled: input.productionWorkerCutoverEnabled,
  }
}

export function assertEnabledQueuesAllowedForWorkerRole(input: {
  ownership: WorkerRuntimeOwnership
  configuredQueueKeys: readonly string[]
  enabledQueueKeys: readonly string[]
  configuredHeartbeatLanes: readonly string[]
  heartbeatEnabled: boolean
  enabledHeartbeatLanes?: readonly string[]
  queueNamesByKey?: Readonly<Record<string, string>>
  additionalOwnedQueueNames?: readonly string[]
}): void {
  if (input.ownership.runtimeEnvironment !== 'demo' && input.enabledQueueKeys.some(key => key === 'ai_employee_chat' || key === 'ai_employee_proactive')) {
    throw new Error('Dedicated Chat and proactive queues are enabled only for Demo.')
  }
  const isolatedInteractiveRole =
    input.ownership.processRole === 'demo' ||
    (input.ownership.processRole === 'dev' &&
      input.ownership.compatibilityMode !== 'legacy_global_app_jobs')
  if (!isolatedInteractiveRole) {
    return
  }

  if ((input.ownership.processName === 'sara-core-worker-demo-chat' || input.ownership.processName === 'sara-core-worker-demo-hot-chat') && (
    input.heartbeatEnabled || input.enabledQueueKeys.length !== 1 ||
    input.enabledQueueKeys[0] !== 'ai_employee_chat'
  )) {
    throw new Error('Demo Chat worker owns only ai_employee_chat and must disable heartbeat.')
  }

  if (input.ownership.processName === 'sara-core-worker-demo-proactive' && (
    input.heartbeatEnabled || input.enabledQueueKeys.length !== 1 ||
    input.enabledQueueKeys[0] !== 'ai_employee_proactive'
  )) {
    throw new Error('Demo Proactive worker owns only ai_employee_proactive and must disable heartbeat.')
  }

  const configuredQueueKeys = new Set(input.configuredQueueKeys)
  const configuredHeartbeatLanes = new Set(input.configuredHeartbeatLanes)
  const enabledHeartbeatLanes = input.enabledHeartbeatLanes ?? []
  const outsideRole = [
    ...input.enabledQueueKeys.filter((key) => !configuredQueueKeys.has(key)),
    ...enabledHeartbeatLanes
      .filter((lane) => !configuredHeartbeatLanes.has(lane))
      .map((lane) => `heartbeat:${lane}`),
  ]

  if (input.heartbeatEnabled && enabledHeartbeatLanes.length === 0) {
    outsideRole.push('heartbeat:lanes-not-explicitly-configured')
  }
  if (!input.heartbeatEnabled && enabledHeartbeatLanes.length > 0) {
    outsideRole.push('heartbeat:lanes-enabled-while-heartbeat-disabled')
  }

  if (enabledHeartbeatLanes.includes('artifact.render')) {
    for (const key of ['heartbeat_tick', 'artifact_render']) {
      if (!input.enabledQueueKeys.includes(key) || !configuredQueueKeys.has(key)) {
        outsideRole.push(`heartbeat:artifact.render:${key}-not-configured`)
      }
    }
  }

  if (enabledHeartbeatLanes.includes('connector.fetch')) {
    if (!input.enabledQueueKeys.includes('connector') || !configuredQueueKeys.has('connector')) {
      outsideRole.push('heartbeat:connector.fetch:connector-not-configured')
    }
  }

  const heartbeatQueueKindByKey: Record<string, RuntimeHeartbeatQueueKind> = {
    heartbeat_tick: 'tick',
    connector: 'connector',
    spam: 'spam',
    gate: 'gate',
    enrich: 'enrich',
    feed: 'feed',
    asset_extract: 'asset_extract',
    activity_aggregate: 'activity_aggregate',
    object_enrich: 'object_enrich',
    prepared_advance: 'prepared_advance',
    memory_firewall: 'memory_firewall',
    artifact_render: 'artifact_render',
  }
  if (input.ownership.processRole === 'demo') {
    for (const key of input.enabledQueueKeys) {
      const queueName = input.queueNamesByKey?.[key]
      if (queueName && queueName !== 'runtime-owned' && !queueName.startsWith('queue.demo.')) {
        outsideRole.push(`${key}:non-demo-physical-queue`)
      }
    }
    for (const queueName of input.additionalOwnedQueueNames ?? []) {
      if (!queueName.startsWith('queue.demo.')) {
        outsideRole.push(`additional:${queueName}:non-demo-physical-queue`)
      }
    }
  }
  for (const [key, kind] of Object.entries(heartbeatQueueKindByKey)) {
    if (
      input.enabledQueueKeys.includes(key) &&
      input.queueNamesByKey?.[key] !==
        getRuntimeHeartbeatQueueName(kind, input.ownership.runtimeEnvironment)
    ) {
      outsideRole.push(`${key}:runtime-queue-name-mismatch`)
    }
  }
  const preparedWikiQueueName = getRuntimeHeartbeatQueueName(
    'prepared_advance_wiki',
    input.ownership.runtimeEnvironment
  )
  const heartbeatDispatchQueueNames = [
    getRuntimeHeartbeatQueueName('dispatch', input.ownership.runtimeEnvironment),
    getRuntimeHeartbeatQueueName('dispatch_mail', input.ownership.runtimeEnvironment),
  ]
  for (const queueName of input.additionalOwnedQueueNames ?? []) {
    if (heartbeatDispatchQueueNames.includes(queueName)) {
      // Dispatch is derived from the existing tick registration, never a separately enabled
      // capability. Its worker may consume only the exact queue owned by this runtime.
      if (
        !input.heartbeatEnabled ||
        !input.enabledQueueKeys.includes('heartbeat_tick') ||
        !configuredQueueKeys.has('heartbeat_tick')
      ) {
        outsideRole.push(`additional:${queueName}:heartbeat-dispatch-not-enabled`)
      }
    } else if (queueName === preparedWikiQueueName) {
      if (!input.enabledQueueKeys.includes('prepared_advance')) {
        outsideRole.push(`additional:${queueName}:prepared-advance-not-enabled`)
      }
    } else {
      outsideRole.push(`additional:${queueName}:runtime-queue-name-mismatch`)
    }
  }
  if (
    input.enabledQueueKeys.includes('evidence_research') &&
    input.queueNamesByKey?.evidence_research !==
      getRuntimeQueueName(input.ownership.runtimeEnvironment, 'evidence_research')
  ) {
    outsideRole.push('evidence_research:runtime-queue-name-mismatch')
  }
  if (outsideRole.length > 0) {
    throw new Error(
      `${input.ownership.processName} isolated role cannot enable queues outside ${input.ownership.processRole} ownership/configuration: ${Array.from(
        new Set(outsideRole)
      )
        .sort()
        .join(', ')}.`
    )
  }
}

export function getInteractiveWorkerQueuePlan(ownership: WorkerRuntimeOwnership): {
  aiEmployee: string[]
  workPlannerCoordinator: string[]
} {
  const owned = getRuntimeInteractiveQueueNames(ownership.runtimeEnvironment)
  const aiEmployee = [owned.ai_employee]
  const workPlannerCoordinator = [owned.workplanner_coordinator]

  if (ownership.compatibilityMode === 'legacy_global_app_jobs') {
    aiEmployee.push(LEGACY_INTERACTIVE_QUEUE_NAMES.ai_employee)
    workPlannerCoordinator.push(LEGACY_INTERACTIVE_QUEUE_NAMES.workplanner_coordinator)
  }

  return { aiEmployee, workPlannerCoordinator }
}

export interface ValidatedWorkerJobProvenance {
  ingressEnvironment: RuntimeEnvironment | null
  ingressReleaseSha: string | null
  workerEnvironment: RuntimeEnvironment
  workerReleaseSha: string
  compatibilityMode: WorkerCompatibilityMode
}

export function assertInteractiveJobOwnership(input: {
  queueName: string
  data: RuntimeQueueJobProvenance & { source_type?: string; reason?: string; proactive_admission_id?: string; chat_turn_id?: string | null }
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
}): ValidatedWorkerJobProvenance {
  if (!isReleaseSha(input.workerReleaseSha)) {
    throw new Error('Worker release SHA is missing or invalid.')
  }

  if (input.ownership.processName === 'sara-core-worker-demo-hot-chat' &&
      (input.queueName !== hotChatQueue || input.data.ingress_release_sha !== input.workerReleaseSha ||
        input.data.source_type !== 'chat' || !input.data.chat_turn_id)) {
    throw new Error('DEMO_HOT_FOREIGN_DELIVERY')
  }
  const devQueues = getRuntimeInteractiveQueueNames('dev')
  const demoQueues = getRuntimeInteractiveQueueNames('demo')
  const productionQueues = getRuntimeInteractiveQueueNames('production')
  const admission = input.data.reason === 'proactive_admission' || input.data.proactive_admission_id !== undefined
  if (admission && (input.data.reason !== 'proactive_admission' || input.data.source_type !== 'chat' ||
      input.data.chat_turn_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.data.proactive_admission_id ?? '')))
    throw new Error('Proactive admission job requires its exact durable wake identity and no Chat turn.')
  if (input.queueName === demoQueues.ai_employee_chat && admission)
    throw new Error('Dedicated Chat queue rejects proactive admission jobs.')
  if (input.queueName === demoQueues.ai_employee_chat && input.data.source_type !== 'chat') {
    throw new Error('Dedicated Chat queue rejects non-Chat jobs.')
  }
  if (input.queueName === demoQueues.ai_employee_proactive &&
      (input.data.source_type !== 'chat' || (input.data.reason !== 'proactive_wakeup' && !admission))) {
    throw new Error('Dedicated Proactive queue rejects jobs other than proactive wakes.')
  }
  const queueEnvironment =
    input.queueName === devQueues.ai_employee ||
    input.queueName === devQueues.workplanner_coordinator ||
    input.queueName === getReviewCenterPredictionQueueName('dev')
      ? 'dev'
      : input.queueName === demoQueues.ai_employee ||
          input.queueName === demoQueues.ai_employee_chat ||
          input.queueName === demoQueues.ai_employee_proactive ||
          input.queueName === demoQueues.workplanner_coordinator ||
          input.queueName === getReviewCenterPredictionQueueName('demo')
        ? 'demo'
        : input.queueName === productionQueues.ai_employee ||
            input.queueName === productionQueues.workplanner_coordinator ||
            input.queueName === getReviewCenterPredictionQueueName('production')
          ? 'production'
          : null
  const isLegacyQueue =
    input.queueName === LEGACY_INTERACTIVE_QUEUE_NAMES.ai_employee ||
    input.queueName === LEGACY_INTERACTIVE_QUEUE_NAMES.workplanner_coordinator

  if (!queueEnvironment && !isLegacyQueue) {
    throw new Error(`Interactive worker received an unrecognized queue: ${input.queueName}.`)
  }

  if (queueEnvironment) {
    if (queueEnvironment !== input.ownership.runtimeEnvironment) {
      throw new Error(
        `Cross-environment interactive queue rejected: queue=${queueEnvironment} worker=${input.ownership.runtimeEnvironment}.`
      )
    }
    if (input.data.runtime_environment !== queueEnvironment) {
      throw new Error(
        `Interactive job runtime_environment mismatch: queue=${queueEnvironment} payload=${input.data.runtime_environment ?? 'missing'}.`
      )
    }
    if (!isReleaseSha(input.data.ingress_release_sha)) {
      throw new Error('Interactive job ingress_release_sha is missing or invalid.')
    }
  } else {
    if (
      input.ownership.processRole !== 'dev' ||
      input.ownership.compatibilityMode !== 'legacy_global_app_jobs'
    ) {
      throw new Error('Legacy global interactive queue requires explicit dev compatibility mode.')
    }
    if (
      input.data.runtime_environment !== undefined &&
      input.data.runtime_environment !== 'production'
    ) {
      throw new Error(
        `Legacy global interactive payload must be production or historical-unknown, received ${input.data.runtime_environment}.`
      )
    }
    if (
      input.data.runtime_environment !== undefined &&
      !isReleaseSha(input.data.ingress_release_sha)
    ) {
      throw new Error('Stamped legacy interactive job ingress_release_sha is missing or invalid.')
    }
  }

  return {
    ingressEnvironment: input.data.runtime_environment ?? null,
    ingressReleaseSha: isReleaseSha(input.data.ingress_release_sha)
      ? input.data.ingress_release_sha
      : null,
    workerEnvironment: input.ownership.runtimeEnvironment,
    workerReleaseSha: input.workerReleaseSha,
    compatibilityMode: isLegacyQueue ? 'legacy_global_app_jobs' : 'disabled',
  }
}
