import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { getWorkPlannerQueue } from '../queues'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import {
  enqueueWorkPlannerQueueJob,
  type WorkPlannerQueueLike,
} from '../workplanner/WorkPlannerQueueTransport'
import { WORKPLANNER_PLAN_VERSION, type WorkPlannerPlan } from '../workplanner/types'
import { TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA } from './CaseResearchBrokerService'
import { ToolBrokerRunService } from './ToolBrokerRunService'
import {
  CHAT_UPLOAD_MAX_FILES_PER_MESSAGE,
  CHAT_UPLOAD_PREPARATION_CHUNK_SIZE,
} from '@sara/contracts'

export const CHAT_UPLOAD_PREPARATION_CAPABILITY_ID = 'sara.chat.upload.prepare'
export const CHAT_UPLOAD_PREPARATION_CAPABILITY_VERSION = '1.0.0'
export const CHAT_UPLOAD_PREPARATION_ADAPTER_ID = 'sara.asset-text.workplanner'
export const CHAT_UPLOAD_PREPARATION_RESULT_SCHEMA = 'sara.toolbroker.chat-upload-prepare.v1'

export interface ChatUploadPreparationAsset {
  asset_id: string
  asset_version_id: string
  filename: string
}

export interface StartChatUploadPreparationInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId: string
  agentSessionRunId: string
  toolBrokerSessionId?: string | null
  capabilityGraphSnapshotId?: string | null
  sourceMessageId: string
  assets: ChatUploadPreparationAsset[]
}

export interface ChatUploadPreparationHandoff {
  schema: typeof TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA
  broker_run_id: string
  workplanner_run_id: string
  state: 'queued'
}

function stableIdempotencyKey(input: StartChatUploadPreparationInput): string {
  const payload = JSON.stringify({
    source_message_id: input.sourceMessageId,
    capability: CHAT_UPLOAD_PREPARATION_CAPABILITY_ID,
    assets: input.assets.map((asset) => asset.asset_version_id).sort(),
  })
  return `toolbroker:${createHash('sha256').update(payload).digest('hex')}`
}

export function buildChatUploadPreparationPlan(
  input: StartChatUploadPreparationInput
): WorkPlannerPlan {
  const assets = input.assets.map((asset) => ({
    asset_id: asset.asset_id,
    asset_version_id: asset.asset_version_id,
    filename: asset.filename,
  }))
  const chunks = Array.from(
    { length: Math.ceil(assets.length / CHAT_UPLOAD_PREPARATION_CHUNK_SIZE) },
    (_, index) =>
      assets.slice(
        index * CHAT_UPLOAD_PREPARATION_CHUNK_SIZE,
        (index + 1) * CHAT_UPLOAD_PREPARATION_CHUNK_SIZE
      )
  )
  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: CHAT_UPLOAD_PREPARATION_CAPABILITY_ID,
    capability_version: CHAT_UPLOAD_PREPARATION_CAPABILITY_VERSION,
    budget_profile: 'balanced',
    nodes: chunks.flatMap((chunk, index) => [
      {
        node_key: `prepare.start.${index + 1}`,
        node_type: 'extraction_job_start' as const,
        input: { operation: 'ensure_asset_text', assets: chunk },
        required: true,
        priority: 10,
        cost_class: 'low' as const,
        latency_class: 'fast' as const,
        parallelizable: true,
        timeout_ms: 30_000,
        max_attempts: 2,
      },
      {
        node_key: `prepare.wait.${index + 1}`,
        node_type: 'extraction_job_wait' as const,
        depends_on: [`prepare.start.${index + 1}`],
        input: { operation: 'wait_for_asset_text', assets: chunk },
        required: true,
        priority: 20,
        cost_class: 'low' as const,
        latency_class: 'background' as const,
        parallelizable: true,
        timeout_ms: 15 * 60_000,
        max_attempts: 3,
      },
    ]),
    metadata: {
      run_timeout_ms: 20 * 60_000,
      source_message_id: input.sourceMessageId,
      source_kind: 'chat_upload',
    },
  }
}

export class ChatUploadPreparationBrokerService {
  private readonly planner: WorkPlannerService
  private readonly runs: ToolBrokerRunService
  private readonly queue: WorkPlannerQueueLike

  constructor(
    db: Kysely<any> = getDatabase() as any,
    planner?: WorkPlannerService,
    runs?: ToolBrokerRunService,
    queue?: WorkPlannerQueueLike
  ) {
    this.planner = planner ?? new WorkPlannerService(db as any)
    this.runs = runs ?? new ToolBrokerRunService(db)
    this.queue = queue ?? getWorkPlannerQueue()
  }

  async start(input: StartChatUploadPreparationInput): Promise<ChatUploadPreparationHandoff> {
    if (input.assets.length === 0 || input.assets.length > CHAT_UPLOAD_MAX_FILES_PER_MESSAGE) {
      throw new Error(
        `Chat upload preparation requires between one and ${CHAT_UPLOAD_MAX_FILES_PER_MESSAGE} assets.`
      )
    }
    const plan = buildChatUploadPreparationPlan(input)
    const brokerRun = await this.runs.create({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      agentSessionId: input.agentSessionId,
      agentSessionRunId: input.agentSessionRunId,
      toolBrokerSessionId: input.toolBrokerSessionId ?? null,
      idempotencyKey: stableIdempotencyKey(input),
      surface: 'chat',
      capabilityId: CHAT_UPLOAD_PREPARATION_CAPABILITY_ID,
      capabilityVersion: CHAT_UPLOAD_PREPARATION_CAPABILITY_VERSION,
      adapterKey: CHAT_UPLOAD_PREPARATION_ADAPTER_ID,
      adapterVersion: '1.0.0',
      normalizedSchemaVersion: CHAT_UPLOAD_PREPARATION_RESULT_SCHEMA,
      capabilityGraphSnapshotId: input.capabilityGraphSnapshotId ?? null,
      intent: {
        operation: 'prepare_chat_uploads',
        source_message_id: input.sourceMessageId,
        asset_version_ids: input.assets.map((asset) => asset.asset_version_id),
      },
      plan: {
        strategy: 'durable_asset_text_preparation',
        workplanner_plan_version: plan.version,
        node_count: plan.nodes.length,
      },
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        internal_preparation: true,
      },
    })

    if (brokerRun.status === 'created') {
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: brokerRun.id,
        from: ['created'],
        to: 'planning',
        statusMessage: 'Preparing uploaded files for the current chat turn.',
      })
    }

    const plannerRun = await this.planner.createRun({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      parentBrokerRunId: brokerRun.id,
      idempotencyKey: `chat-upload-prepare:${brokerRun.id}`,
      plan,
    })

    await this.runs.transition({
      tenantId: input.tenantId,
      runId: brokerRun.id,
      from: ['planning'],
      to: 'executing',
      statusMessage:
        input.assets.length === 1
          ? `Preparing ${input.assets[0].filename}.`
          : `Preparing ${input.assets.length} uploaded files.`,
    })

    await enqueueWorkPlannerQueueJob({
      queue: this.queue,
      data: {
        tenant_id: input.tenantId,
        user_id: input.requestedBy ?? null,
        run_id: plannerRun.id,
        trigger: 'start',
        continuation_sequence: 0,
      },
    })

    await this.runs.appendEvent({
      tenantId: input.tenantId,
      runId: brokerRun.id,
      category: 'semantic_progress',
      eventType: 'chat_upload.preparation.queued',
      phase: 'preparation',
      status: 'executing',
      safeDetail: {
        label:
          input.assets.length === 1
            ? `Preparing ${input.assets[0].filename}`
            : `Preparing ${input.assets.length} files`,
        asset_count: input.assets.length,
        workplanner_run_id: plannerRun.id,
      },
      coverage: {
        requested_assets: input.assets.length,
        ready_assets: 0,
      },
    })

    return {
      schema: TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA,
      broker_run_id: brokerRun.id,
      workplanner_run_id: plannerRun.id,
      state: 'queued',
    }
  }
}
