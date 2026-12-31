import { isHotWorker } from '../config/demoHot'
import { isOutboundDrainActivated } from '../services/outbound/delivery/OutboundSendDrain'
import { outboundSendService } from '../services/OutboundSendService'
import { startEventLoopLagProbe } from '../observability/eventLoopLagProbe'
import type { HeartbeatDispatchJobData } from '../heartbeat/types'
/**
 * BullMQ Worker Processes
 *
 * Worker implementations for processing jobs from queues
 * Following spec Chapter 4.2.2: The Asynchronous Event Bus (BullMQ)
 *
 * Workers:
 * - ingest-worker: Normalizes payloads from Webhooks
 * - planner-worker: Runs the "Planner" Agent (Reasoning)
 * - writer-worker: Runs the "Writer" Agent (Drafting)
 * - learner-worker: Background jobs for Diff calculation and Embedding generation
 * - agentic-worker: Runs deterministic observe/plan/act/reflect loop steps
 * - heartbeat-worker: Processes heartbeat tick jobs (dispatcher-only)
 */

import { Job, Queue, QueueEvents, UnrecoverableError } from 'bullmq'
import { getBullMQRedisConnection, getRedisConnection } from '../config/redis'
import { env } from '../config/env'
import {
  DrainableWorker as Worker,
  startWorkerDrainControl,
  workerDrainLoop,
  type WorkerDrainActiveJob,
  type WorkerDrainParticipant,
} from './workerDrainControl'
import { listRunningChatMemoryPasses } from '../services/chat/memory-pass/ChatMemoryPassTrigger'
import { beginMemoryPassHandover, endMemoryPassHandover, MEMORY_PASS_HANDOVER_MS } from '../services/chat/memory-pass/ChatMemoryPassHandover'
import {
  getCapturedRuntimeEnvironment,
  resolveRootManagedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import { getDatabase } from '../config/database'
import { captureLogolytics, summarizeLogolyticsChatTurn } from '../observability/logolytics'
import { recordStepTiming, timeStepAwait, withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import {
  bridgeProbeElapsedMs,
  bridgeProbeIso,
  logBridgeBootstrapStage,
} from '../config/bridge-bootstrap-probe'
import {
  formatDbStatementSnapshot,
  isDbStatementCounterLoggingEnabled,
  withDbStatementCounter,
} from '../config/db-statement-counter'
import {
  createHeartbeatConfig,
  describePreparedAdvanceWorkLanes,
  isHeartbeatLaneEnabled,
} from '../heartbeat/config'
import { createPreparedAdvanceRefill } from '../heartbeat/preparedAdvanceRefill'
import {
  incrementOutcomeCounter,
  runWithExpectedOutcomes,
  type ExpectedOutcomeResult,
} from './expectedOutcomes'
import { startProcessOverviewRefresh } from '../processes/processOverviewRefresh'
import { processOverviewSnapshotService } from '../services/ProcessOverviewSnapshot'
import { HEARTBEAT_LANE_QUEUES, HEARTBEAT_TICK_QUEUE } from '../heartbeat/types'
import type {
  IngestJobData,
  PlannerJobData,
  WriterJobData,
  LearnerJobData,
  AgenticRunJobData,
  WorkflowRunJobData,
  WorkPlannerJobData,
  WorkPlannerPoolJobData,
  EvidenceResearchJobData,
  HeartbeatTickJobData,
  AiEmployeeRunJobData,
  ReviewCenterPredictionQueueJobData,
  LaneExecutorJobData,
} from '../queues'
import {
  getHeartbeatTickQueue,
  getHeartbeatDispatchQueue,
  getHeartbeatPreparedAdvanceQueue,
  getHeartbeatPreparedAdvanceWikiQueue,
  getWorkPlannerQueue,
  isReleaseSha,
  type RuntimeQueueJobProvenance,
} from '../queues'
import { ensureHeartbeatTickRepeatable } from '../heartbeat/tickJob'
import { agenticEngineService } from '../services/AgenticEngineService'
import { workflowRuntimeService } from '../services/workflow/WorkflowRuntimeService'
import { communicationRebuildJobService } from '../services/CommunicationRebuildJobService'
import { damJobRunnerService } from '../services/DamJobRunnerService'
import { evidenceResearchRunService } from '../services/EvidenceResearchRunService'
import { workPlannerService } from '../workplanner/WorkPlannerService'
import { getKnowledgeJobService } from '../services/KnowledgeJobService'
import { getKnowledgeEmbeddingBatchService } from '../services/KnowledgeEmbeddingBatchService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  createRuntimeInstanceHeartbeat,
  getRuntimeBuildMetadata,
  type RuntimeInstanceHeartbeatService,
} from '../services/RuntimeInstanceHeartbeatService'
import {
  applyWorkerRuntimeEffectiveEnv,
  platformRuntimeSettingsService,
  type WorkerRuntimeEffectiveSettings,
} from '../services/PlatformRuntimeSettingsService'
import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'
import { recordAiEmployeeQueueWait } from './aiEmployeeQueueWait'
import { prewarmDemoChatCapabilityGraph } from './chatCapabilityPrewarm'
import { aiEmployeeChatRunRecoveryService } from '../services/AiEmployeeChatRunRecoveryService'
import { executeAiEmployeeRunJob } from '../services/AiEmployeeRunExecutor'
import { recordScheduledWakePreRunFailure } from '../ai-employees/agentTrigger'
import { resolveRunnableAgentLoopVersionId } from '../ai-employees/registry'
import { isSessionWakeCausePreRunFenced } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import {
  captureActionApprovalPrediction,
  captureProposalReviewPrediction,
  captureReviewCenterPrediction,
} from '../services/review-center/ReviewCenterPredictionService'
import { chatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { assertLaneExecutionSucceeded } from './laneResult'
import { registerProviderKeyIssueNotifier } from '../services/ProviderKeyIssueNotifier'
import { assertDemoProcessingCutoff, runAfterBackgroundProcessingCutoff } from './processingCutoff'
import { processWorkPlannerQueueJob } from '../workplanner/WorkPlannerQueueWorker'
import { RedisLeasedSemaphoreAuthority } from '../workplanner/runtime/RedisLeasedSemaphoreAuthority'
import {
  createWorkPlannerPoolProcessor,
  type WorkPlannerPoolCoordinatorAuthority,
  type WorkPlannerPoolExecutionPort,
} from '../workplanner/runtime/WorkPlannerPoolProcessor'
import {
  assertWorkPlannerSpecializedPoolActivation,
  workPlannerPoolLimitsFromEnvironment,
  queueKindForLogicalPool,
  workPlannerLogicalPools,
  workerConcurrencyForLogicalPool,
  type WorkPlannerLogicalPool,
} from '../workplanner/runtime/WorkPlannerPoolSettings'
import { WorkPlannerPoolWorkerRegistry } from '../workplanner/runtime/WorkPlannerPoolWorkerRegistry'
import {
  getCommunicationRebuildQueueName,
  getReviewCenterPredictionQueueName,
  getRuntimeHeartbeatQueueName,
  getRuntimeInteractiveQueueName,
  getRuntimeQueueName,
  resolvePreparedAdvanceQueuePlan,
  type PreparedAdvanceInputKind,
} from '../queues/runtimeQueueNames'
import { BullWorkPlannerPoolQueueTransport } from '../workplanner/runtime/BullWorkPlannerPoolQueueTransport'
import { WorkPlannerPoolDispatchAdapter } from '../workplanner/runtime/WorkPlannerPoolDispatchAdapter'
import { WorkPlannerPoolExecutionAdapter } from '../workplanner/runtime/WorkPlannerPoolExecutionAdapter'
import { WorkPlannerPoolCoordinatorAdapter } from '../workplanner/runtime/WorkPlannerPoolCoordinatorAdapter'
import { WorkPlannerPoolCoordinatorResumeAdapter } from '../workplanner/runtime/WorkPlannerPoolCoordinatorResumeAdapter'
import { workPlannerChatHandoffService } from '../workplanner/WorkPlannerChatHandoffService'
import { inspectWorkPlannerRuntimeHealthForInvocation } from '../workplanner/WorkPlannerRecovery'
import {
  scanWorkPlannerOutboxTenants,
  WorkPlannerQueueOutboxService,
} from '../workplanner/WorkPlannerQueueOutboxService'
import { EvidenceResearchBrokerService } from '../toolbroker/EvidenceResearchBrokerService'
import {
  assertEnabledQueuesAllowedForWorkerRole,
  assertInteractiveJobOwnership,
  getInteractiveWorkerQueuePlan,
  resolveWorkerRuntimeOwnership,
  type ValidatedWorkerJobProvenance,
  type WorkerRuntimeOwnership,
} from './WorkerRuntimeOwnership'
import {
  getOwnedWorkerQueues as selectOwnedWorkerQueues,
  enforceExplicitEmptyDemoQueueGate,
  enforceDemoChatQueuePartition,
  getWorkerQueueRegistrationKeys,
  isExplicitlyConfiguredEmptyDemoQueueGate,
  isWorkerQueueEnabled,
  shouldStartWorkerDamRunner,
  type WorkerQueueKey,
} from './queueSelection'
import type { ArtifactRenderJobData } from '../artifacts/worker/types'
import { finishWorkerImportTiming, logWorkerImportTiming } from './importTiming'

import {
  getBackgroundProcessingCutoff,
  getWorkerQueueDefinitions,
  preparedAdvanceRefill,
  runPlatformWorkerContext,
} from './workerJobContext'
import {
  createAgenticWorker,
  createEvidenceResearchWorker,
  createIngestWorker,
  createLearnerWorker,
  createPlannerWorker,
  createWorkflowRuntimeWorker,
  createWriterWorker,
} from './factories/coreWorkers'
import {
  createWorkPlannerWorker,
  startWorkPlannerSpecializedPools,
  stopWorkPlannerSpecializedPools,
  workPlannerPoolQueueTransport,
  workPlannerPoolWorkerRegistry,
} from './factories/workPlannerWorkers'
import {
  createHeartbeatDispatchWorker,
  createHeartbeatWorker,
  heartbeatDispatchArrivalEvents,
  removeLegacyHeartbeatTickRepeatables,
  startPreparedAdvanceArrivalEvents,
  stopPreparedAdvanceArrivalEvents,
} from './factories/heartbeatWorkers'
import {
  createAiEmployeeWorker,
  createReviewCenterPredictionWorker,
} from './factories/aiEmployeeWorkers'
import {
  createActivityAggregateWorker,
  createArtifactRenderWorker,
  createAssetExtractWorker,
  createConnectorWorker,
  createEnrichWorker,
  createFeedWorker,
  createGateWorker,
  createMemoryFirewallWorker,
  createObjectEnrichWorker,
  createPreparedAdvanceWorker,
  createSpamWorker,
} from './factories/laneWorkers'

export * from './factories/coreWorkers'
export * from './factories/workPlannerWorkers'
export * from './factories/heartbeatWorkers'
export * from './factories/aiEmployeeWorkers'
export * from './factories/laneWorkers'


const workerImportsReadyMs = Math.round(process.uptime() * 1000)
finishWorkerImportTiming()

function logSkippedWorker(key: WorkerQueueKey): void {
  console.log(`⏸️ Worker queue "${key}" skipped by SARA_WORKER_ENABLED_QUEUES`)
}

function getOwnedWorkerQueues(
  runtimeSettings: WorkerRuntimeEffectiveSettings,
  ownership: WorkerRuntimeOwnership,
  registrationKeys = getWorkerQueueRegistrationKeys(runtimeSettings),
  queueNames = getWorkerQueueDefinitions(ownership.runtimeEnvironment)
): string[] {
  const preparedAdvanceQueuePlan = resolvePreparedAdvanceQueuePlan(
    ownership.runtimeEnvironment,
    env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
  )
  return selectOwnedWorkerQueues({
    runtimeSettings,
    ownership,
    registrationKeys,
    queueNames,
    specializedPoolsEnabled: env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED,
    specializedPoolQueueNames: workPlannerLogicalPools.map((logicalPool) =>
      getRuntimeInteractiveQueueName(
        ownership.runtimeEnvironment,
        queueKindForLogicalPool(logicalPool)
      )
    ),
    registeredPoolQueueNames: workPlannerPoolWorkerRegistry
      .snapshots()
      .map((entry) => entry.queue_name),
    preparedAdvanceQueueNames: preparedAdvanceQueuePlan.inputs.map((input) => input.queueName),
  })
}

export function getWorkPlannerSpecializedPoolRuntimeSnapshot() {
  return workPlannerPoolWorkerRegistry.snapshots()
}

/**
 * Worker instances (singleton pattern)
 */
let ingestWorkerInstance: Worker<IngestJobData> | null = null
let plannerWorkerInstance: Worker<PlannerJobData> | null = null
let writerWorkerInstance: Worker<WriterJobData> | null = null
let learnerWorkerInstance: Worker<LearnerJobData> | null = null
let agenticWorkerInstance: Worker<AgenticRunJobData> | null = null
let workflowRuntimeWorkerInstance: Worker<WorkflowRunJobData> | null = null
let workPlannerWorkerInstances: Worker<WorkPlannerJobData>[] = []
let evidenceResearchWorkerInstance: Worker<EvidenceResearchJobData> | null = null
let heartbeatDispatchWorkerInstance: Worker<HeartbeatDispatchJobData> | null = null
let heartbeatMailDispatchWorkerInstance: Worker<HeartbeatDispatchJobData> | null = null
let heartbeatWorkerInstance: Worker<HeartbeatTickJobData> | null = null
let aiEmployeeWorkerInstances: Worker<AiEmployeeRunJobData>[] = []
let reviewCenterPredictionWorkerInstance: Worker<ReviewCenterPredictionQueueJobData> | null = null
let connectorWorkerInstance: Worker<LaneExecutorJobData> | null = null
let spamWorkerInstance: Worker<LaneExecutorJobData> | null = null
let gateWorkerInstance: Worker<LaneExecutorJobData> | null = null
let enrichWorkerInstance: Worker<LaneExecutorJobData> | null = null
let feedWorkerInstance: Worker<LaneExecutorJobData> | null = null
let assetExtractWorkerInstance: Worker<LaneExecutorJobData> | null = null
let activityAggregateWorkerInstance: Worker<LaneExecutorJobData> | null = null
let objectEnrichWorkerInstance: Worker<LaneExecutorJobData> | null = null
let preparedAdvanceWorkerInstances: Worker<LaneExecutorJobData>[] = []
let memoryFirewallWorkerInstance: Worker<LaneExecutorJobData> | null = null
let artifactRenderWorkerInstance: Worker<ArtifactRenderJobData> | null = null
let runtimeHeartbeatInstance: RuntimeInstanceHeartbeatService | null = null
let processOverviewRefresh: ReturnType<typeof startProcessOverviewRefresh> | null = null
let processOverviewRefreshInput: Parameters<typeof startProcessOverviewRefresh>[0] | null = null
let resumeDamRunner = false

/**
 * Start all workers
 */
export async function startAllWorkers(): Promise<void> {
  if (
    ingestWorkerInstance ||
    plannerWorkerInstance ||
    writerWorkerInstance ||
    learnerWorkerInstance ||
    agenticWorkerInstance ||
    workflowRuntimeWorkerInstance ||
    workPlannerWorkerInstances.length > 0 ||
    workPlannerPoolWorkerRegistry.size > 0 ||
    evidenceResearchWorkerInstance ||
    heartbeatWorkerInstance ||
    heartbeatDispatchWorkerInstance ||
    heartbeatMailDispatchWorkerInstance ||
    aiEmployeeWorkerInstances.length > 0 ||
    reviewCenterPredictionWorkerInstance ||
    connectorWorkerInstance ||
    spamWorkerInstance ||
    gateWorkerInstance ||
    enrichWorkerInstance ||
    feedWorkerInstance ||
    assetExtractWorkerInstance ||
    activityAggregateWorkerInstance ||
    objectEnrichWorkerInstance ||
    preparedAdvanceWorkerInstances.length > 0 ||
    memoryFirewallWorkerInstance ||
    artifactRenderWorkerInstance
  ) {
    console.log('⚠️  Workers already running')
    return
  }

  const ownership = resolveWorkerRuntimeOwnership(resolveRootManagedRuntimeEnvironment())
  const explicitlyConfiguredEmptyDemoGate = isExplicitlyConfiguredEmptyDemoQueueGate(ownership)
  assertWorkPlannerSpecializedPoolActivation({
    enabled: env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED,
    runtimeEnvironment: ownership.runtimeEnvironment,
  })
  const workerReleaseSha = getRuntimeBuildMetadata().build_commit
  if (!isReleaseSha(workerReleaseSha)) {
    throw new Error('Worker startup requires an exact 40-character runtime build release SHA.')
  }
  console.log(
    `🚀 Starting workers process=${ownership.processName} role=${ownership.processRole} environment=${ownership.runtimeEnvironment} compatibility_mode=${ownership.compatibilityMode}...`
  )
  // A provider key that hits its quota, needs billing or is rejected notifies a person from this
  // process too: background lanes make their model calls here, not in the API process (F49).
  if (!isHotWorker) registerProviderKeyIssueNotifier()
  const loadedWorkerRuntimeSettingsState = await runPlatformWorkerContext(() =>
    platformRuntimeSettingsService.getWorkerRuntimeSettings()
  )
  const workerSettingsLoadedMs = Math.round(process.uptime() * 1000)
  const locallyGatedWorkerRuntimeSettingsState = enforceExplicitEmptyDemoQueueGate(
    loadedWorkerRuntimeSettingsState,
    explicitlyConfiguredEmptyDemoGate
  )
  const workerRuntimeSettingsState = enforceDemoChatQueuePartition(
    locallyGatedWorkerRuntimeSettingsState, ownership, env
  )
  assertDemoProcessingCutoff({
    runtimeEnvironment: ownership.runtimeEnvironment,
    renderedCutoff: env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    effectiveCutoff: (
      workerRuntimeSettingsState.effective_env as Readonly<Record<string, string | undefined>>
    )['SARA_BACKGROUND_PROCESSING_CUTOFF_UTC'],
  })
  applyWorkerRuntimeEffectiveEnv(workerRuntimeSettingsState)
  if (!isHotWorker) preparedAdvanceRefill.start()
  const workerRuntimeSettings = workerRuntimeSettingsState.effective_settings
  const workerRuntimeEnv = {
    ...process.env,
    ...workerRuntimeSettingsState.effective_env,
  }

  const workerQueueRegistrationKeys = getWorkerQueueRegistrationKeys(
    workerRuntimeSettings,
    explicitlyConfiguredEmptyDemoGate
  )
  const enabledWorkerQueueKeys = Array.from(workerQueueRegistrationKeys)
  const workerQueueNames = getWorkerQueueDefinitions(ownership.runtimeEnvironment)
  const preparedAdvanceQueuePlan = resolvePreparedAdvanceQueuePlan(
    ownership.runtimeEnvironment,
    env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
  )
  const additionalPreparedAdvanceQueueNames = preparedAdvanceQueuePlan.inputs
    .map((input) => input.queueName)
    .filter((queueName) => queueName !== workerQueueNames.prepared_advance)
  assertEnabledQueuesAllowedForWorkerRole({
    ownership,
    configuredQueueKeys: env.SARA_WORKER_ENABLED_QUEUES,
    enabledQueueKeys: enabledWorkerQueueKeys,
    configuredHeartbeatLanes: env.HEARTBEAT_ENABLED_LANES,
    heartbeatEnabled: workerRuntimeSettings.HEARTBEAT_ENABLED,
    enabledHeartbeatLanes: workerRuntimeSettings.HEARTBEAT_ENABLED_LANES,
    queueNamesByKey: workerQueueNames,
    additionalOwnedQueueNames: [
      ...(isWorkerQueueEnabled(workerQueueRegistrationKeys, 'prepared_advance')
        ? additionalPreparedAdvanceQueueNames
        : []),
      ...(workerRuntimeSettings.HEARTBEAT_ENABLED &&
      isWorkerQueueEnabled(workerQueueRegistrationKeys, 'heartbeat_tick')
        ? [
            getRuntimeHeartbeatQueueName('dispatch', ownership.runtimeEnvironment),
            getRuntimeHeartbeatQueueName('dispatch_mail', ownership.runtimeEnvironment),
          ]
        : []),
    ],
  })
  if (
    explicitlyConfiguredEmptyDemoGate ||
    workerRuntimeSettings.SARA_WORKER_ENABLED_QUEUES.length > 0
  ) {
    console.log(
      `🎚️ Worker queue gate enabled: ${Array.from(workerQueueRegistrationKeys).sort().join(', ')}`
    )
  }
  if (workerRuntimeSettingsState.updated_at) {
    console.log(`🎚️ Worker runtime overrides updated_at=${workerRuntimeSettingsState.updated_at}`)
  }

  const heartbeatConfig = workerRuntimeSettings.HEARTBEAT_ENABLED
    ? createHeartbeatConfig(workerRuntimeEnv as any)
    : null
  runtimeHeartbeatInstance = createRuntimeInstanceHeartbeat({
    runtimeRole: 'core_worker',
    processName: ownership.processName,
    heartbeatEnabled: workerRuntimeSettings.HEARTBEAT_ENABLED,
    queues: getOwnedWorkerQueues(
      workerRuntimeSettings,
      ownership,
      workerQueueRegistrationKeys,
      workerQueueNames
    ),
    refreshIntervalMs: 15_000,
    config: {
      ...(ownership.runtimeEnvironment === 'demo' ? { worker_drain_control: 'redis-v1' } : {}),
      background_processing_cutoff_utc: getBackgroundProcessingCutoff() ?? null,
      worker_registered_queue_keys: Array.from(workerQueueRegistrationKeys),
      heartbeat_tenant_allowlist: workerRuntimeSettings.HEARTBEAT_TENANT_ALLOWLIST,
      heartbeat_allow_all_tenants: workerRuntimeSettings.HEARTBEAT_ALLOW_ALL_TENANTS,
      heartbeat_interval_seconds: heartbeatConfig?.intervalSeconds ?? null,
      heartbeat_lease_seconds: heartbeatConfig?.leaseSeconds ?? null,
      heartbeat_worker_id: heartbeatConfig?.workerId ?? null,
      heartbeat_batch_sizes: heartbeatConfig?.batchSizes ?? null,
      heartbeat_activity_aggregate_enabled: heartbeatConfig?.activityAggregateEnabled ?? null,
      heartbeat_asset_extract_enabled: heartbeatConfig?.assetExtractEnabled ?? null,
      heartbeat_object_enrich_enabled: heartbeatConfig?.objectEnrichEnabled ?? null,
      heartbeat_memory_firewall_enabled: heartbeatConfig?.memoryFirewallEnabled ?? null,
      heartbeat_enabled_lanes: heartbeatConfig?.enabledLanes ?? null,
      heartbeat_prepared_work_tenant_allowlist:
        workerRuntimeSettings.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
      heartbeat_prepared_advance_work_lanes: heartbeatConfig?.preparedAdvanceWorkLanes ?? null,
      heartbeat_prepared_advance_worker_concurrency:
        env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY,
      heartbeat_prepared_advance_queue_isolation: preparedAdvanceQueuePlan.isolated,
      heartbeat_prepared_work_allow_all_tenants:
        workerRuntimeSettings.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS,
      worker_enabled_queues: workerRuntimeSettings.SARA_WORKER_ENABLED_QUEUES,
      worker_runtime_settings_updated_at: workerRuntimeSettingsState.updated_at,
      runtime_environment: ownership.runtimeEnvironment,
      worker_process_role: ownership.processRole,
      worker_release_channel: ownership.releaseChannel,
      worker_compatibility_mode: ownership.compatibilityMode,
      production_worker_cutover_enabled: ownership.productionWorkerCutoverEnabled,
    },
  })
  await runtimeHeartbeatInstance.start()
  startEventLoopLagProbe()
  console.log(
    `💓 Runtime heartbeat: role=core_worker process=${ownership.processName} environment=${ownership.runtimeEnvironment} compatibility_mode=${ownership.compatibilityMode} instance=${runtimeHeartbeatInstance.getRuntimeInstanceId()}`
  )
  console.log(
    `💓 Worker queues owned: ${getOwnedWorkerQueues(workerRuntimeSettings, ownership, workerQueueRegistrationKeys, workerQueueNames).join(', ')}`
  )

  try {
    const workerAssetPipelineEnabled = shouldStartWorkerDamRunner({
      processName: ownership.processName,
      runtimeEnvironment: ownership.runtimeEnvironment,
      damRunnerEnabled: workerRuntimeSettings.DAM_JOB_RUNNER_ENABLED,
      assetExtractQueueEnabled: isWorkerQueueEnabled(workerQueueRegistrationKeys, 'asset_extract'),
      assetExtractLaneEnabled: heartbeatConfig?.enabledLanes.includes('asset.extract') === true,
      assetExtractEnabled: heartbeatConfig?.assetExtractEnabled === true,
    })
    resumeDamRunner = workerAssetPipelineEnabled
    if (workerAssetPipelineEnabled) {
      await damJobRunnerService.start()
    } else if (
      ownership.runtimeEnvironment === 'demo' &&
      workerRuntimeSettings.DAM_JOB_RUNNER_ENABLED
    ) {
      console.warn(
        '[DAM Worker] Suppressed because Demo asset_extract queue and asset.extract lane are not both enabled.'
      )
    }

    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'ingest')) {
      ingestWorkerInstance = await createIngestWorker()
    } else {
      logSkippedWorker('ingest')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'planner')) {
      plannerWorkerInstance = await createPlannerWorker()
    } else {
      logSkippedWorker('planner')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'writer')) {
      writerWorkerInstance = await createWriterWorker()
    } else {
      logSkippedWorker('writer')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'learner')) {
      learnerWorkerInstance = await createLearnerWorker()
    } else {
      logSkippedWorker('learner')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'agentic')) {
      agenticWorkerInstance = await createAgenticWorker()
    } else {
      logSkippedWorker('agentic')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'workflow')) {
      workflowRuntimeWorkerInstance = await createWorkflowRuntimeWorker()
    } else {
      logSkippedWorker('workflow')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'workplanner')) {
      if (env.WORKPLANNER_SPECIALIZED_POOLS_ENABLED) {
        await startWorkPlannerSpecializedPools({ ownership, workerReleaseSha })
      } else {
        console.log('⏸️ Specialized WorkPlanner pools disabled')
      }
      for (const queueName of getInteractiveWorkerQueuePlan(ownership).workPlannerCoordinator) {
        workPlannerWorkerInstances.push(
          await createWorkPlannerWorker({ queueName, ownership, workerReleaseSha })
        )
      }
    } else {
      logSkippedWorker('workplanner')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'evidence_research')) {
      evidenceResearchWorkerInstance = await createEvidenceResearchWorker()
    } else {
      logSkippedWorker('evidence_research')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'ai_employee')) {
      for (const queueName of getInteractiveWorkerQueuePlan(ownership).aiEmployee) {
        aiEmployeeWorkerInstances.push(
          await createAiEmployeeWorker({ queueName, ownership, workerReleaseSha })
        )
      }
      reviewCenterPredictionWorkerInstance = await createReviewCenterPredictionWorker({
        queueName: getReviewCenterPredictionQueueName(ownership.runtimeEnvironment),
        ownership,
        workerReleaseSha,
      })
    } else {
      logSkippedWorker('ai_employee')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'ai_employee_chat')) {
      aiEmployeeWorkerInstances.push(await createAiEmployeeWorker({
        queueName: getRuntimeInteractiveQueueName(ownership.runtimeEnvironment, 'ai_employee_chat'),
        ownership,
        workerReleaseSha,
      }))
    } else {
      logSkippedWorker('ai_employee_chat')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'ai_employee_proactive')) {
      aiEmployeeWorkerInstances.push(await createAiEmployeeWorker({
        queueName: getRuntimeInteractiveQueueName(ownership.runtimeEnvironment, 'ai_employee_proactive'),
        ownership,
        workerReleaseSha,
      }))
    } else {
      logSkippedWorker('ai_employee_proactive')
    }
    if (workerRuntimeSettings.HEARTBEAT_ENABLED) {
      const activeHeartbeatConfig =
        heartbeatConfig ?? createHeartbeatConfig(workerRuntimeEnv as any)
      console.log(
        `💓 Heartbeat scheduler: queue=${workerQueueNames.heartbeat_tick} interval=${activeHeartbeatConfig.intervalSeconds}s worker=${activeHeartbeatConfig.workerId}`
      )
      console.log(`💓 Heartbeat lanes enabled: ${activeHeartbeatConfig.enabledLanes.join(', ')}`)
      console.log(
        `💓 Prepared advance work lanes: ${describePreparedAdvanceWorkLanes(
          activeHeartbeatConfig.preparedAdvanceWorkLanes
        )}`
      )
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'heartbeat_tick')) {
        if (ownership.runtimeEnvironment !== 'demo') {
          await removeLegacyHeartbeatTickRepeatables()
        }
        await ensureHeartbeatTickRepeatable(getHeartbeatTickQueue(), activeHeartbeatConfig)
        heartbeatDispatchWorkerInstance = await createHeartbeatDispatchWorker()
        heartbeatMailDispatchWorkerInstance = await createHeartbeatDispatchWorker('dispatch_mail')
        heartbeatWorkerInstance = await createHeartbeatWorker(workerQueueNames.heartbeat_tick)
      } else {
        logSkippedWorker('heartbeat_tick')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'connector')) {
        connectorWorkerInstance = await createConnectorWorker()
      } else {
        logSkippedWorker('connector')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'spam')) {
        spamWorkerInstance = await createSpamWorker()
      } else {
        logSkippedWorker('spam')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'gate')) {
        gateWorkerInstance = await createGateWorker()
      } else {
        logSkippedWorker('gate')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'enrich')) {
        enrichWorkerInstance = await createEnrichWorker()
      } else {
        logSkippedWorker('enrich')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'feed')) {
        feedWorkerInstance = await createFeedWorker()
      } else {
        logSkippedWorker('feed')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'asset_extract')) {
        const assetExtractConcurrency =
          ownership.runtimeEnvironment === 'demo'
            ? 1
            : env.HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY
        assetExtractWorkerInstance = await createAssetExtractWorker(
          workerQueueNames.asset_extract,
          assetExtractConcurrency
        )
      } else {
        logSkippedWorker('asset_extract')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'activity_aggregate')) {
        activityAggregateWorkerInstance = await createActivityAggregateWorker()
      } else {
        logSkippedWorker('activity_aggregate')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'object_enrich')) {
        objectEnrichWorkerInstance = await createObjectEnrichWorker()
      } else {
        logSkippedWorker('object_enrich')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'prepared_advance')) {
        try {
          for (const input of preparedAdvanceQueuePlan.inputs) {
            preparedAdvanceWorkerInstances.push(
              await createPreparedAdvanceWorker(input.queueName, input.concurrency, input.kind)
            )
          }
        } catch (error) {
          await Promise.all(preparedAdvanceWorkerInstances.map((worker) => worker.close()))
          preparedAdvanceWorkerInstances = []
          throw error
        }
        console.log(
          `Prepared advance inputs ${preparedAdvanceQueuePlan.inputs
            .map((input) => `${input.kind}:${input.queueName}@${input.concurrency}`)
            .join(
              ','
            )} total=${preparedAdvanceQueuePlan.totalConcurrency} isolation=${preparedAdvanceQueuePlan.isolated ? 'active' : 'inactive'}`
        )
      } else {
        logSkippedWorker('prepared_advance')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'memory_firewall')) {
        memoryFirewallWorkerInstance = await createMemoryFirewallWorker()
      } else {
        logSkippedWorker('memory_firewall')
      }
      if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'artifact_render')) {
        artifactRenderWorkerInstance = await createArtifactRenderWorker(
          workerQueueNames.artifact_render
        )
      } else {
        logSkippedWorker('artifact_render')
      }
    } else {
      console.log('💓 Heartbeat disabled via HEARTBEAT_ENABLED=false')
    }
    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'communication_rebuild')) {
      await communicationRebuildJobService.start()
    } else {
      logSkippedWorker('communication_rebuild')
    }

    if (isWorkerQueueEnabled(workerQueueRegistrationKeys, 'agentic')) {
      try {
        const recovery = await runPlatformWorkerContext(() =>
          agenticEngineService.requeueStaleRuns({
            olderThanMs: 90_000,
            limit: 500,
          })
        )
        if (recovery.requeued > 0) {
          console.log(
            `♻️ Requeued ${recovery.requeued} stale agentic runs (cutoff ${recovery.stale_before})`
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`⚠️ Failed to requeue stale agentic runs on startup: ${message}`)
      }
    }

    processOverviewRefreshInput = {
      heartbeatEnabled: workerRuntimeSettings.HEARTBEAT_ENABLED,
      ownsHeartbeatQueue: isWorkerQueueEnabled(workerQueueRegistrationKeys, 'heartbeat_tick'),
      intervalMs: workerRuntimeSettings.PROCESS_OVERVIEW_REFRESH_INTERVAL_MS,
      refresh: (signal) => runPlatformWorkerContext(() => processOverviewSnapshotService.refresh(signal)),
    }
    if (!isHotWorker) processOverviewRefresh = startProcessOverviewRefresh(processOverviewRefreshInput)
    console.log('✅ All workers started')
    logWorkerImportTiming(ownership.processName, workerImportsReadyMs)

    // The dedicated consumers start on their own. Warming stays outside startup and drain.
    void prewarmDemoChatCapabilityGraph({
      getDb: getDatabase,
      ownership,
      enabledQueueKeys: enabledWorkerQueueKeys,
      tenantIds: workerRuntimeSettings.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
      waitForConsumers: async () => {
        await Promise.all(aiEmployeeWorkerInstances.map((worker) => worker.waitUntilReady()))
        const consumersReadyMs = Math.round(process.uptime() * 1000)
        console.info(
          `[Worker startup] process=${ownership.processName} imports_ready_ms=${workerImportsReadyMs}` +
          ` settings_loaded_ms=${workerSettingsLoadedMs} consumers_ready_ms=${consumersReadyMs}`
        )
      },
    }).catch(() => {
      console.warn(
        `[Chat capability graph prewarm] process=${ownership.processName} code=CAPABILITY_GRAPH_PREWARM_START_FAILED`
      )
    })
  } catch (error) {
    await preparedAdvanceRefill.stop()
    await stopPreparedAdvanceArrivalEvents()
    await processOverviewRefresh?.stop()
    processOverviewRefresh = null
    await damJobRunnerService.stop().catch((cleanupError) => {
      console.warn(
        '⚠️ Failed to stop DAM runner after worker startup failure:',
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      )
    })
    await stopWorkPlannerSpecializedPools().catch((cleanupError) => {
      console.warn(
        '⚠️ Failed to clean up specialized WorkPlanner pools after startup failure:',
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      )
    })
    await runtimeHeartbeatInstance.markError(error).catch((markError) => {
      console.warn(
        '⚠️ Failed to mark worker runtime heartbeat error:',
        markError instanceof Error ? markError.message : String(markError)
      )
    })
    throw error
  }
}

/** The same ordinary worker list is used for graceful shutdown and drain. */
function getWorkerInstances(): Worker<any>[] {
  return [
    ingestWorkerInstance,
    plannerWorkerInstance,
    writerWorkerInstance,
    learnerWorkerInstance,
    agenticWorkerInstance,
    workflowRuntimeWorkerInstance,
    ...workPlannerWorkerInstances,
    evidenceResearchWorkerInstance,
    heartbeatWorkerInstance,
    heartbeatDispatchWorkerInstance,
    heartbeatMailDispatchWorkerInstance,
    ...aiEmployeeWorkerInstances,
    reviewCenterPredictionWorkerInstance,
    connectorWorkerInstance,
    spamWorkerInstance,
    gateWorkerInstance,
    enrichWorkerInstance,
    feedWorkerInstance,
    assetExtractWorkerInstance,
    activityAggregateWorkerInstance,
    objectEnrichWorkerInstance,
    ...preparedAdvanceWorkerInstances,
    memoryFirewallWorkerInstance,
    artifactRenderWorkerInstance,
  ].filter((w): w is Worker<any> => w !== null)
}

function getDrainWorkers(): Worker<any>[] {
  const pools = workPlannerPoolWorkerRegistry.snapshots().map((entry) =>
    workPlannerPoolWorkerRegistry.getWorker(entry.queue_name) as Worker<any>
  )
  const rebuild = communicationRebuildJobService.getWorker()
  return [...getWorkerInstances(), ...pools, ...(rebuild ? [rebuild] : [])]
}

function getWorkerDrainParticipants(
  workers: Worker<any>[],
  emailIndexSweep: { drain(): Promise<void>; resume(): void },
): WorkerDrainParticipant[] {
  return [
    ...workers.map((worker) => ({
      name: worker.name,
      pause: () => worker.pauseForDrain(),
      resume: () => worker.resumeAfterDrain(),
      readActiveJobs: () => worker.readRunningProcessors(),
    })),
    workerDrainLoop('workplanner-specialized-dispatch', () => {
      workPlannerService.configureSpecializedDispatch(null)
    }, () => {
      if (workPlannerPoolQueueTransport) {
        workPlannerService.configureSpecializedDispatch(new WorkPlannerPoolDispatchAdapter({
          runtimeEnvironment: getCapturedRuntimeEnvironment(),
          transport: workPlannerPoolQueueTransport,
        }))
      }
    }),
    workerDrainLoop('chat-memory-pass', beginMemoryPassHandover, endMemoryPassHandover),
    workerDrainLoop('prepared-advance-refill', () => preparedAdvanceRefill.stop(), () => { if (!isHotWorker) preparedAdvanceRefill.start() }),
    workerDrainLoop('prepared-advance-arrival', stopPreparedAdvanceArrivalEvents, async (isReleased) => {
      if (heartbeatDispatchWorkerInstance && !heartbeatDispatchArrivalEvents) {
        await startPreparedAdvanceArrivalEvents()
        if (!isReleased()) await stopPreparedAdvanceArrivalEvents()
      }
    }),
    workerDrainLoop('process-overview-refresh', async () => {
      const overview = processOverviewRefresh
      await overview?.stop()
      if (processOverviewRefresh === overview) processOverviewRefresh = null
    }, () => {
      if (!isHotWorker && processOverviewRefreshInput && !processOverviewRefresh) {
        processOverviewRefresh = startProcessOverviewRefresh(processOverviewRefreshInput)
      }
    }),
    workerDrainLoop('dam-job-runner', () => damJobRunnerService.drain(), async (isReleased) => {
      if (resumeDamRunner) {
        await damJobRunnerService.start()
        if (!isReleased()) await damJobRunnerService.stop()
      }
    }),
    workerDrainLoop('email-index-sweep', () => emailIndexSweep.drain(), () => emailIndexSweep.resume()),
  ]
}

async function readWorkerDrainActiveJobs(workers: Worker<any>[]): Promise<WorkerDrainActiveJob[]> {
  const redis = getBullMQRedisConnection()
  const queues = new Map(workers.map((worker) => [worker.name, worker]))
  const active = await Promise.all([...queues.values()].map(async (worker) => {
    // Read the complete active list of each owned queue, including specialized pools.
    const ids = await redis.lrange(worker.toKey('active'), 0, -1)
    return Promise.all(ids.map(async (jobId) => ({
      queue: worker.name,
      job_id: jobId,
      name: await redis.hget(worker.toKey(jobId), 'name'),
    })))
  }))
  return active.flat()
}

export function startWorkerDrainMonitoring(emailIndexSweep: {
  drain(): Promise<void>
  resume(): void
}) {
  // App/Dev workers and API-only Core never participate in the Demo swap protocol.
  if (getCapturedRuntimeEnvironment() !== 'demo' || !runtimeHeartbeatInstance) return
  const workers = getDrainWorkers()
  return startWorkerDrainControl({
    runtimeInstanceId: runtimeHeartbeatInstance.getRuntimeInstanceId(),
    redis: getBullMQRedisConnection(),
    participants: getWorkerDrainParticipants(workers, emailIndexSweep),
    readActiveJobs: () => readWorkerDrainActiveJobs(workers),
    readLocalJobs: () => listRunningChatMemoryPasses().map((pass) => ({
      queue: 'in-process:chat-memory-pass', job_id: pass.turn_id, name: 'chat_memory_pass', started_at: pass.started_at,
    })),
    onError: (error) => console.error(
      'Worker drain control failed:', error instanceof Error ? error.message : String(error)
    ),
  })
}

/**
 * Stop all workers
 */
export async function stopAllWorkers(): Promise<void> {
  console.log('🛑 Stopping all workers...')
  // Memory passes give their jobs back while the answers still running are finished.
  beginMemoryPassHandover()
  await preparedAdvanceRefill.stop()
  await stopPreparedAdvanceArrivalEvents()
  await processOverviewRefresh?.stop()
  processOverviewRefresh = null
  workPlannerService.configureSpecializedDispatch(null)
  await damJobRunnerService.stop()

  const workers = getWorkerInstances()

  await Promise.all(
    workers.map(async (worker) => {
      await worker.close()
      console.log(`🔌 Worker "${worker.name}" stopped`)
    })
  )
  await stopWorkPlannerSpecializedPools()
  await communicationRebuildJobService.stop()
  const passesAtStart = listRunningChatMemoryPasses()
  const waitStartedAt = Date.now()
  const deadline = waitStartedAt + MEMORY_PASS_HANDOVER_MS
  while (listRunningChatMemoryPasses().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  console.log(`[chat-memory-pass] shutdown wait: waited_ms=${Date.now() - waitStartedAt} passes_at_start=${passesAtStart.length} passes_left=${listRunningChatMemoryPasses().length} turn_ids=${passesAtStart.map((pass) => pass.turn_id).join(',')}`)
  if (runtimeHeartbeatInstance) {
    await runtimeHeartbeatInstance.stop()
    runtimeHeartbeatInstance = null
  }

  // Reset instances
  ingestWorkerInstance = null
  plannerWorkerInstance = null
  writerWorkerInstance = null
  learnerWorkerInstance = null
  agenticWorkerInstance = null
  workflowRuntimeWorkerInstance = null
  workPlannerWorkerInstances = []
  evidenceResearchWorkerInstance = null
  heartbeatWorkerInstance = null
  heartbeatDispatchWorkerInstance = null
  heartbeatMailDispatchWorkerInstance = null
  aiEmployeeWorkerInstances = []
  reviewCenterPredictionWorkerInstance = null
  connectorWorkerInstance = null
  spamWorkerInstance = null
  gateWorkerInstance = null
  enrichWorkerInstance = null
  feedWorkerInstance = null
  assetExtractWorkerInstance = null
  activityAggregateWorkerInstance = null
  objectEnrichWorkerInstance = null
  preparedAdvanceWorkerInstances = []
  memoryFirewallWorkerInstance = null
  artifactRenderWorkerInstance = null

  console.log('✅ All workers stopped')
}
