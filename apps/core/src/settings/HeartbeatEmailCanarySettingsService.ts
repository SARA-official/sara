import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import {
  HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY,
  HEARTBEAT_EMAIL_CANARY_SETTING_KEY,
  hashHeartbeatEmailCanaryCohort,
  heartbeatEmailCanaryOperationSchema,
  heartbeatEmailCanaryStages,
  parseHeartbeatEmailCanaryStoredValue,
  resolveHeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanarySettingRecord,
  type HeartbeatEmailCanarySnapshot,
  type HeartbeatEmailCanaryStage,
  type HeartbeatEmailCanaryStoredValueV1,
  type HeartbeatEmailCanaryOperation,
} from '../heartbeat/rollout'
import {
  PlatformControlSettingsService,
  type PlatformControlSettingMutationContext,
} from './PlatformControlSettingsService'

export type HeartbeatEmailCanarySettingErrorCode =
  | 'HEARTBEAT_EMAIL_CANARY_OPERATION_ID_REUSED'
  | 'HEARTBEAT_EMAIL_CANARY_ALREADY_OPEN'
  | 'HEARTBEAT_EMAIL_CANARY_NOT_PREPARED'
  | 'HEARTBEAT_EMAIL_CANARY_NOT_ACTIVE'
  | 'HEARTBEAT_EMAIL_CANARY_EXPIRED'
  | 'HEARTBEAT_EMAIL_CANARY_KILLED'
  | 'HEARTBEAT_EMAIL_CANARY_INVALID'
  | 'HEARTBEAT_EMAIL_CANARY_INVALID_STAGE_TRANSITION'
  | 'HEARTBEAT_EMAIL_CANARY_NO_ELIGIBLE_MESSAGES'

export class HeartbeatEmailCanarySettingError extends Error {
  constructor(
    message: string,
    public readonly code: HeartbeatEmailCanarySettingErrorCode
  ) {
    super(message)
    this.name = 'HeartbeatEmailCanarySettingError'
  }
}

export interface HeartbeatEmailCanaryAdminState {
  key: typeof HEARTBEAT_EMAIL_CANARY_SETTING_KEY
  version: 1
  revision: number
  status: HeartbeatEmailCanarySnapshot['status']
  rollout_id: string | null
  target_tenant_id: string | null
  selection_policy: typeof HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY | null
  stage_ceiling: HeartbeatEmailCanaryStage | null
  cohort: {
    count: number
    hash: string | null
    message_ids: readonly string[]
  }
  prepared_at: string | null
  activated_at: string | null
  expires_at: string | null
  killed_at: string | null
  updated_at: string | null
  invalid_reason: HeartbeatEmailCanarySnapshot['invalidReason']
}

type HeartbeatEmailCanaryCohortSelector = (
  transaction: Kysely<any>,
  targetTenantId: string,
  cohortSize: number
) => Promise<string[]>

async function selectNewestSpamPendingCohort(
  transaction: Kysely<any>,
  targetTenantId: string,
  cohortSize: number
): Promise<string[]> {
  const rows = await transaction
    .selectFrom('email_message')
    .select('id')
    .where('tenant_id', '=', targetTenantId)
    .where('direction', '=', 'inbound')
    .where('sync_state', '=', 'active')
    .where('deleted_at', 'is', null)
    .where('spam_state', '=', 'pending')
    .orderBy(sql`coalesce(received_at, ingested_at) desc`)
    .orderBy('id', 'desc')
    .limit(cohortSize)
    .execute()
  return rows.map((row) => String(row.id))
}

function operationRequestHash(input: {
  operation: HeartbeatEmailCanaryOperation
  actorId: string
}): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify({ ...input.operation, actor_id: input.actorId }))
    .digest('hex')}`
}

function nextStage(stage: HeartbeatEmailCanaryStage): HeartbeatEmailCanaryStage | null {
  const index = heartbeatEmailCanaryStages.indexOf(stage)
  return heartbeatEmailCanaryStages[index + 1] ?? null
}

function appendOperation(
  current: readonly HeartbeatEmailCanaryStoredValueV1['operation_history'][number][],
  input: {
    operation: HeartbeatEmailCanaryOperation['operation']
    operationId: string
    requestHash: string
    revision: number
    appliedAt: string
  }
): HeartbeatEmailCanaryStoredValueV1['operation_history'] {
  return [
    ...current,
    {
      operation_id: input.operationId,
      request_hash: input.requestHash,
      operation: input.operation,
      applied_revision: input.revision,
      applied_at: input.appliedAt,
    },
  ]
}

function toSettingRecord(
  record: {
    value: unknown
    revision: number
    updatedAt: Date | string
  } | null
): HeartbeatEmailCanarySettingRecord | null {
  return record
}

function toAdminState(snapshot: HeartbeatEmailCanarySnapshot): HeartbeatEmailCanaryAdminState {
  return {
    key: HEARTBEAT_EMAIL_CANARY_SETTING_KEY,
    version: 1,
    revision: snapshot.revision,
    status: snapshot.status,
    rollout_id: snapshot.rolloutId,
    target_tenant_id: snapshot.targetTenantId,
    selection_policy: snapshot.selectionPolicy,
    stage_ceiling: snapshot.stageCeiling,
    cohort: {
      count: snapshot.cohortSize,
      hash: snapshot.cohortHash,
      message_ids: snapshot.messageIds,
    },
    prepared_at: snapshot.preparedAt,
    activated_at: snapshot.activatedAt,
    expires_at: snapshot.expiresAt,
    killed_at: snapshot.killedAt,
    updated_at: snapshot.updatedAt,
    invalid_reason: snapshot.invalidReason,
  }
}

export class HeartbeatEmailCanarySettingsService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly settings: PlatformControlSettingsService = new PlatformControlSettingsService(
      db as Kysely<any>
    ),
    private readonly clock: () => Date = () => new Date(),
    private readonly selectCohort: HeartbeatEmailCanaryCohortSelector = selectNewestSpamPendingCohort
  ) {}

  async getSnapshot(now: Date = this.clock()): Promise<HeartbeatEmailCanarySnapshot> {
    const record = await this.settings.get<HeartbeatEmailCanaryStoredValueV1>(
      HEARTBEAT_EMAIL_CANARY_SETTING_KEY
    )
    return resolveHeartbeatEmailCanarySnapshot(toSettingRecord(record), now)
  }

  async getAdminState(now: Date = this.clock()): Promise<HeartbeatEmailCanaryAdminState> {
    return toAdminState(await this.getSnapshot(now))
  }

  async applyOperation(input: {
    operation: unknown
    actorId: string
    requestId?: string | null
  }): Promise<HeartbeatEmailCanaryAdminState> {
    const operation = heartbeatEmailCanaryOperationSchema.parse(input.operation)
    const appliedAt = this.clock()
    const appliedAtIso = appliedAt.toISOString()
    const requestHash = operationRequestHash({ operation, actorId: input.actorId })

    const record = await this.settings.mutate<HeartbeatEmailCanaryStoredValueV1>({
      key: HEARTBEAT_EMAIL_CANARY_SETTING_KEY,
      expectedRevision: operation.expected_revision,
      reason: operation.reason,
      actorId: input.actorId,
      requestId: input.requestId,
      idempotencyKey: operation.operation_id,
      isReplay: (current) => {
        const stored = parseHeartbeatEmailCanaryStoredValue(current?.value)
        const prior = stored?.operation_history.find(
          (entry) => entry.operation_id === operation.operation_id
        )
        if (!prior) return false
        if (prior.request_hash !== requestHash || prior.operation !== operation.operation) {
          throw new HeartbeatEmailCanarySettingError(
            'The operation ID was already used for another canary request.',
            'HEARTBEAT_EMAIL_CANARY_OPERATION_ID_REUSED'
          )
        }
        return true
      },
      buildValue: async (context) =>
        this.buildNextValue({ context, operation, appliedAt, appliedAtIso, requestHash }),
    })

    return toAdminState(resolveHeartbeatEmailCanarySnapshot(toSettingRecord(record), appliedAt))
  }

  private async buildNextValue(input: {
    context: PlatformControlSettingMutationContext<HeartbeatEmailCanaryStoredValueV1>
    operation: HeartbeatEmailCanaryOperation
    appliedAt: Date
    appliedAtIso: string
    requestHash: string
  }): Promise<HeartbeatEmailCanaryStoredValueV1> {
    const { context, operation, appliedAt, appliedAtIso, requestHash } = input
    const stored = parseHeartbeatEmailCanaryStoredValue(context.current?.value)
    const snapshot = resolveHeartbeatEmailCanarySnapshot(
      toSettingRecord(context.current),
      appliedAt
    )
    const history = stored?.operation_history ?? []
    const operationHistory = appendOperation(history, {
      operation: operation.operation,
      operationId: operation.operation_id,
      requestHash,
      revision: context.nextRevision,
      appliedAt: appliedAtIso,
    })

    if (operation.operation === 'prepare') {
      if (snapshot.status === 'prepared' || snapshot.status === 'active') {
        throw new HeartbeatEmailCanarySettingError(
          'An unexpired inbound-email canary is already open and its cohort is immutable.',
          'HEARTBEAT_EMAIL_CANARY_ALREADY_OPEN'
        )
      }
      const messageIds = await this.selectCohort(
        context.transaction,
        operation.target_tenant_id,
        operation.cohort_size
      )
      if (messageIds.length === 0) {
        throw new HeartbeatEmailCanarySettingError(
          'No eligible inbound spam-pending messages were found for the target tenant.',
          'HEARTBEAT_EMAIL_CANARY_NO_ELIGIBLE_MESSAGES'
        )
      }
      return {
        version: 1,
        rollout_id: operation.operation_id,
        status: 'prepared',
        target_tenant_id: operation.target_tenant_id,
        selection_policy: HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY,
        message_ids: messageIds,
        cohort_hash: hashHeartbeatEmailCanaryCohort(messageIds),
        stage_ceiling: 'spam',
        prepared_at: appliedAtIso,
        activated_at: null,
        expires_at: new Date(appliedAt.getTime() + operation.ttl_seconds * 1000).toISOString(),
        killed_at: null,
        operation_history: operationHistory,
      }
    }

    if (!stored || snapshot.status === 'absent' || snapshot.status === 'invalid') {
      throw new HeartbeatEmailCanarySettingError(
        'The stored inbound-email canary is absent or invalid.',
        'HEARTBEAT_EMAIL_CANARY_INVALID'
      )
    }
    if (snapshot.status === 'expired') {
      throw new HeartbeatEmailCanarySettingError(
        'The inbound-email canary has expired and cannot be changed.',
        'HEARTBEAT_EMAIL_CANARY_EXPIRED'
      )
    }
    if (snapshot.status === 'killed') {
      throw new HeartbeatEmailCanarySettingError(
        'The inbound-email canary was killed and cannot be changed.',
        'HEARTBEAT_EMAIL_CANARY_KILLED'
      )
    }

    if (operation.operation === 'activate') {
      if (snapshot.status !== 'prepared') {
        throw new HeartbeatEmailCanarySettingError(
          'Only a prepared inbound-email canary can be activated.',
          'HEARTBEAT_EMAIL_CANARY_NOT_PREPARED'
        )
      }
      return {
        ...stored,
        status: 'active',
        activated_at: appliedAtIso,
        operation_history: operationHistory,
      }
    }

    if (operation.operation === 'promote') {
      if (snapshot.status !== 'active') {
        throw new HeartbeatEmailCanarySettingError(
          'Only an active inbound-email canary can be promoted.',
          'HEARTBEAT_EMAIL_CANARY_NOT_ACTIVE'
        )
      }
      if (operation.stage !== nextStage(stored.stage_ceiling)) {
        throw new HeartbeatEmailCanarySettingError(
          `The next canary ceiling after ${stored.stage_ceiling} must be ${nextStage(stored.stage_ceiling) ?? 'none'}.`,
          'HEARTBEAT_EMAIL_CANARY_INVALID_STAGE_TRANSITION'
        )
      }
      return {
        ...stored,
        stage_ceiling: operation.stage,
        operation_history: operationHistory,
      }
    }

    return {
      ...stored,
      status: 'killed',
      killed_at: appliedAtIso,
      operation_history: operationHistory,
    }
  }
}

export const heartbeatEmailCanarySettingsService = new HeartbeatEmailCanarySettingsService()
