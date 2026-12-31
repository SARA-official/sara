import { hotChatQueue, isDemoHot } from '../config/demoHot'
import { resolveRunSettings } from '../ai-employees/canonical/sources/shared/runSettings'
import {
  getCapturedLegacyGlobalCompatibilityEnabled,
  getCapturedProductionWorkerCutoverEnabled,
  getCapturedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../config/runtimeEnvironment'
import { HEARTBEAT_LANE_QUEUES, HEARTBEAT_TICK_QUEUE } from '../heartbeat/types'

export const LEGACY_INTERACTIVE_QUEUE_NAMES = {
  ai_employee: 'queue.ai_employee.run',
  workplanner_coordinator: 'queue.workplanner.run',
} as const

export type RuntimeInteractiveQueueKind =
  | 'ai_employee'
  | 'ai_employee_chat'
  | 'ai_employee_proactive'
  | 'workplanner_coordinator'
  | 'workplanner_database'
  | 'workplanner_preparation'
  | 'workplanner_model'
  | 'workplanner_synthesis'

export const RUNTIME_HEARTBEAT_QUEUE_NAMES = {
  tick: HEARTBEAT_TICK_QUEUE,
  dispatch: `${HEARTBEAT_TICK_QUEUE}.dispatch`,
  dispatch_mail: `${HEARTBEAT_TICK_QUEUE}.dispatch_mail`,
  artifact_render: HEARTBEAT_LANE_QUEUES.ARTIFACT_RENDER,
  connector: HEARTBEAT_LANE_QUEUES.CONNECTOR,
  spam: HEARTBEAT_LANE_QUEUES.SPAM,
  gate: HEARTBEAT_LANE_QUEUES.GATE,
  enrich: HEARTBEAT_LANE_QUEUES.ENRICH,
  feed: HEARTBEAT_LANE_QUEUES.FEED,
  asset_extract: HEARTBEAT_LANE_QUEUES.ASSET_EXTRACT,
  activity_aggregate: HEARTBEAT_LANE_QUEUES.ACTIVITY_AGGREGATE,
  object_enrich: HEARTBEAT_LANE_QUEUES.OBJECT_ENRICH,
  prepared_advance: HEARTBEAT_LANE_QUEUES.PREPARED_ADVANCE,
  prepared_advance_wiki: `${HEARTBEAT_LANE_QUEUES.PREPARED_ADVANCE}.wiki`,
  memory_firewall: HEARTBEAT_LANE_QUEUES.MEMORY_FIREWALL,
} as const

export type RuntimeHeartbeatQueueKind = keyof typeof RUNTIME_HEARTBEAT_QUEUE_NAMES

export type PreparedAdvanceInputKind = 'shared' | 'ordinary' | 'wiki'

export interface PreparedAdvanceQueueInput {
  kind: PreparedAdvanceInputKind
  queueName: string
  concurrency: number
}

export interface PreparedAdvanceQueuePlan {
  isolated: boolean
  totalConcurrency: number
  inputs: readonly PreparedAdvanceQueueInput[]
}

/** Demo-specific physical namespace; Dev and Main retain their established shared names. */
export function getRuntimeQueueName(
  runtimeEnvironment: RuntimeEnvironment,
  suffix: string
): string {
  return runtimeEnvironment === 'demo' ? `queue.demo.${suffix}` : `queue.${suffix}`
}

export function getCommunicationRebuildQueueName(runtimeEnvironment: RuntimeEnvironment): string {
  return getRuntimeQueueName(runtimeEnvironment, 'communication.rebuild')
}

/** Demo is isolated; Dev and Main retain the existing shared heartbeat names. */
export function getRuntimeHeartbeatQueueName(
  kind: RuntimeHeartbeatQueueKind,
  runtimeEnvironment: RuntimeEnvironment
): string {
  const establishedQueueName = RUNTIME_HEARTBEAT_QUEUE_NAMES[kind]
  if (runtimeEnvironment !== 'demo') return establishedQueueName
  return getRuntimeQueueName(runtimeEnvironment, establishedQueueName.slice('queue.'.length))
}

/**
 * Demo uses the existing total prepared concurrency as the explicit isolation activation. Two
 * slots are the minimum that can reserve one for Wiki and leave one for ordinary prepared work.
 * Dev and production keep their established single physical input for every concurrency value.
 */
export function resolvePreparedAdvanceQueuePlan(
  runtimeEnvironment: RuntimeEnvironment,
  totalConcurrency: number
): PreparedAdvanceQueuePlan {
  if (!Number.isSafeInteger(totalConcurrency) || totalConcurrency < 1 || totalConcurrency > 8) {
    throw new Error('Prepared advance worker concurrency must be an integer from 1 through 8.')
  }

  const ordinaryQueueName = getRuntimeHeartbeatQueueName('prepared_advance', runtimeEnvironment)
  if (runtimeEnvironment !== 'demo' || totalConcurrency === 1) {
    return {
      isolated: false,
      totalConcurrency,
      inputs: [{ kind: 'shared', queueName: ordinaryQueueName, concurrency: totalConcurrency }],
    }
  }

  return {
    isolated: true,
    totalConcurrency,
    inputs: [
      { kind: 'ordinary', queueName: ordinaryQueueName, concurrency: totalConcurrency - 1 },
      {
        kind: 'wiki',
        queueName: getRuntimeHeartbeatQueueName('prepared_advance_wiki', runtimeEnvironment),
        concurrency: 1,
      },
    ],
  }
}

const runtimeQueueSuffixes: Record<RuntimeInteractiveQueueKind, string> = {
  ai_employee: 'ai_employee.run',
  ai_employee_chat: 'ai_employee.chat',
  ai_employee_proactive: 'ai_employee.proactive',
  workplanner_coordinator: 'workplanner.coordinator',
  workplanner_database: 'workplanner.database',
  workplanner_preparation: 'workplanner.preparation',
  workplanner_model: 'workplanner.model',
  workplanner_synthesis: 'workplanner.synthesis',
}

export interface RuntimeQueueJobProvenance {
  /**
   * Optional only so pre-isolation jobs already waiting on legacy queues can be
   * drained in the explicitly enabled compatibility mode.
   */
  runtime_environment?: RuntimeEnvironment
  ingress_release_sha?: string
}

export function getRuntimeInteractiveQueueName(
  runtimeEnvironment: RuntimeEnvironment,
  kind: RuntimeInteractiveQueueKind
): string {
  if (isDemoHot && runtimeEnvironment === 'demo' && kind === 'ai_employee_chat') return hotChatQueue
  return `queue.${runtimeEnvironment}.${runtimeQueueSuffixes[kind]}`
}

export function getReviewCenterPredictionQueueName(runtimeEnvironment: RuntimeEnvironment): string {
  return `queue.${runtimeEnvironment}.review_center_prediction`
}

export function getReviewCenterPredictionJobId(input: {
  tenantId: string
  reviewItemId: string
  expectedRevision: number
  expectedSourceHash: string
  reviewerId: string
}): string {
  const identity = [
    input.tenantId,
    input.reviewItemId,
    input.expectedRevision,
    input.expectedSourceHash,
    input.reviewerId,
  ].join(':')
  return `review-prediction-${createHash('sha256').update(identity).digest('hex')}`
}

export function getProposalReviewPredictionJobId(input: {
  tenantId: string
  userId: string
  proposalId: string
  expectedSourceHash: string
}): string {
  const identity = [input.tenantId, input.userId, input.proposalId, input.expectedSourceHash].join(
    ':'
  )
  return `proposal-review-prediction-${createHash('sha256').update(identity).digest('hex')}`
}

export function getActionApprovalPredictionJobId(input: {
  tenantId: string
  userId: string
  actionLogId: string
  expectedSourceHash: string
}): string {
  const identity = [input.tenantId, input.userId, input.actionLogId, input.expectedSourceHash].join(
    ':'
  )
  return `action-approval-prediction-${createHash('sha256').update(identity).digest('hex')}`
}

export function getRuntimeInteractiveQueueNames(
  runtimeEnvironment: RuntimeEnvironment
): Record<RuntimeInteractiveQueueKind, string> {
  return {
    ai_employee: getRuntimeInteractiveQueueName(runtimeEnvironment, 'ai_employee'),
    ai_employee_chat: getRuntimeInteractiveQueueName(runtimeEnvironment, 'ai_employee_chat'),
    ai_employee_proactive: getRuntimeInteractiveQueueName(runtimeEnvironment, 'ai_employee_proactive'),
    workplanner_coordinator: getRuntimeInteractiveQueueName(
      runtimeEnvironment,
      'workplanner_coordinator'
    ),
    workplanner_database: getRuntimeInteractiveQueueName(
      runtimeEnvironment,
      'workplanner_database'
    ),
    workplanner_preparation: getRuntimeInteractiveQueueName(
      runtimeEnvironment,
      'workplanner_preparation'
    ),
    workplanner_model: getRuntimeInteractiveQueueName(runtimeEnvironment, 'workplanner_model'),
    workplanner_synthesis: getRuntimeInteractiveQueueName(
      runtimeEnvironment,
      'workplanner_synthesis'
    ),
  }
}

export function resolveInteractiveProducerQueueName(input: {
  runtimeEnvironment: RuntimeEnvironment
  kind: 'ai_employee' | 'workplanner_coordinator'
  productionWorkerCutoverEnabled: boolean
}): string {
  if (input.runtimeEnvironment === 'production' && !input.productionWorkerCutoverEnabled) {
    return LEGACY_INTERACTIVE_QUEUE_NAMES[input.kind]
  }
  return getRuntimeInteractiveQueueName(input.runtimeEnvironment, input.kind)
}

/** Only Demo splits interactive Chat and proactive wakes from the background execution input. */
export function resolveAiEmployeeProducerQueueName(input: {
  runtimeEnvironment: RuntimeEnvironment
  sourceType?: 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
  lane?: 'proactive'
  productionWorkerCutoverEnabled: boolean
}): string {
  return input.runtimeEnvironment === 'demo' && input.sourceType !== undefined &&
    resolveRunSettings(input.sourceType).start === 'now'
    ? getRuntimeInteractiveQueueName('demo', input.lane === 'proactive' ? 'ai_employee_proactive' : 'ai_employee_chat')
    : resolveInteractiveProducerQueueName({ ...input, kind: 'ai_employee' })
}

export function resolveInteractiveObserverQueueNames(input: {
  runtimeEnvironment: RuntimeEnvironment
  kind: 'ai_employee' | 'workplanner_coordinator'
  productionWorkerCutoverEnabled: boolean
  legacyGlobalCompatibilityEnabled: boolean
}): string[] {
  if (input.runtimeEnvironment === 'demo' && input.legacyGlobalCompatibilityEnabled) {
    throw new Error('Demo runtime cannot observe legacy global compatibility queues.')
  }

  const names =
    input.runtimeEnvironment === 'production'
      ? input.productionWorkerCutoverEnabled
        ? [getRuntimeInteractiveQueueName('production', input.kind)]
        : [LEGACY_INTERACTIVE_QUEUE_NAMES[input.kind]]
      : input.runtimeEnvironment === 'dev' && input.legacyGlobalCompatibilityEnabled
        ? [
            getRuntimeInteractiveQueueName('dev', input.kind),
            LEGACY_INTERACTIVE_QUEUE_NAMES[input.kind],
          ]
        : [getRuntimeInteractiveQueueName(input.runtimeEnvironment, input.kind)]

  return [...new Set(names)]
}

export function resolveCapturedInteractiveObserverQueueNames(
  kind: 'ai_employee' | 'ai_employee_chat' | 'ai_employee_proactive' | 'workplanner_coordinator'
): string[] {
  if (kind === 'ai_employee_chat' || kind === 'ai_employee_proactive') {
    const runtimeEnvironment = getCapturedRuntimeEnvironment()
    return runtimeEnvironment === 'demo'
      ? [getRuntimeInteractiveQueueName('demo', kind)]
      : resolveCapturedInteractiveObserverQueueNames('ai_employee')
  }
  const names = resolveInteractiveObserverQueueNames({
    runtimeEnvironment: getCapturedRuntimeEnvironment(),
    kind,
    productionWorkerCutoverEnabled: getCapturedProductionWorkerCutoverEnabled(),
    legacyGlobalCompatibilityEnabled: getCapturedLegacyGlobalCompatibilityEnabled(),
  })
  if (kind === 'ai_employee' && getCapturedRuntimeEnvironment() === 'demo') {
    names.push(getRuntimeInteractiveQueueName('demo', 'ai_employee_chat'))
    names.push(getRuntimeInteractiveQueueName('demo', 'ai_employee_proactive'))
  }
  return names
}

export function isReleaseSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

export function withIngressRuntimeProvenance<T extends object>(
  data: T,
  provenance: { runtimeEnvironment: RuntimeEnvironment; ingressReleaseSha: string }
): T & Required<RuntimeQueueJobProvenance> {
  if (!isReleaseSha(provenance.ingressReleaseSha)) {
    throw new Error('Interactive queue ingress release SHA is missing or invalid.')
  }
  return {
    ...data,
    runtime_environment: provenance.runtimeEnvironment,
    ingress_release_sha: provenance.ingressReleaseSha,
  }
}
import { createHash } from 'node:crypto'
