import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import {
  HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE,
  HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS,
  hashHeartbeatEmailCanaryCohort,
} from '../heartbeat/rollout'
import {
  HeartbeatEmailCanarySettingError,
  HeartbeatEmailCanarySettingsService,
} from './HeartbeatEmailCanarySettingsService'
import {
  PlatformControlSettingError,
  type PlatformControlSettingRecord,
} from './PlatformControlSettingsService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_IDS = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']

interface MutationInput {
  key: 'heartbeat.email_canary'
  expectedRevision: number
  reason: string
  actorId?: string | null
  requestId?: string | null
  idempotencyKey?: string | null
  isReplay?: (record: PlatformControlSettingRecord<Record<string, unknown>> | null) => boolean
  buildValue: (context: {
    current: PlatformControlSettingRecord<Record<string, unknown>> | null
    nextRevision: number
    transaction: Kysely<Database>
  }) => Promise<Record<string, unknown>>
}

class FakeControlSettings {
  record: PlatformControlSettingRecord<Record<string, unknown>> | null = null
  lastMutation: MutationInput | null = null
  writes = 0

  constructor(private readonly transaction: Kysely<Database> = {} as Kysely<Database>) {}

  async get<T>(): Promise<PlatformControlSettingRecord<T> | null> {
    return this.record as PlatformControlSettingRecord<T> | null
  }

  async mutate<T extends Record<string, unknown>>(
    input: MutationInput
  ): Promise<PlatformControlSettingRecord<T>> {
    this.lastMutation = input
    const current = this.record
    if (input.isReplay?.(current)) return current as PlatformControlSettingRecord<T>
    const currentRevision = current?.revision ?? 0
    if (input.expectedRevision !== currentRevision) {
      throw new PlatformControlSettingError('Setting revision changed', 'STALE_SETTING_REVISION')
    }
    const revision = currentRevision + 1
    const value = await input.buildValue({
      current,
      nextRevision: revision,
      transaction: this.transaction,
    })
    this.record = {
      value,
      revision,
      updatedAt: new Date('2026-08-23T20:00:00.000Z'),
    }
    this.writes++
    return this.record as PlatformControlSettingRecord<T>
  }
}

function operationId(sequence: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(sequence).padStart(12, '0')}`
}

function prepareOperation(overrides: Record<string, unknown> = {}) {
  return {
    operation: 'prepare',
    operation_id: operationId(1),
    target_tenant_id: TENANT_ID,
    expected_revision: 0,
    reason: 'Prepare bounded inbound email canary',
    ...overrides,
  }
}

function buildService(
  input: {
    now?: string
    control?: FakeControlSettings
    messages?: string[]
  } = {}
) {
  let now = input.now ?? '2026-08-23T20:00:00.000Z'
  const control = input.control ?? new FakeControlSettings()
  const selectCohort = vi.fn().mockResolvedValue(input.messages ?? MESSAGE_IDS)
  const service = new HeartbeatEmailCanarySettingsService(
    {} as Kysely<Database>,
    control as never,
    () => new Date(now),
    selectCohort
  )
  return {
    service,
    control,
    selectCohort,
    setNow(value: string) {
      now = value
    },
  }
}

describe('HeartbeatEmailCanarySettingsService', () => {
  it('prepares an exact immutable cohort using the operational defaults', async () => {
    const { service, control, selectCohort } = buildService()

    const result = await service.applyOperation({
      operation: prepareOperation(),
      actorId: ACTOR_ID,
      requestId: 'request-1',
    })

    expect(selectCohort).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE
    )
    expect(result).toMatchObject({
      revision: 1,
      status: 'prepared',
      rollout_id: operationId(1),
      target_tenant_id: TENANT_ID,
      selection_policy: 'newest_spam_pending_v1',
      stage_ceiling: 'spam',
      cohort: {
        count: MESSAGE_IDS.length,
        hash: hashHeartbeatEmailCanaryCohort(MESSAGE_IDS),
        message_ids: MESSAGE_IDS,
      },
      prepared_at: '2026-08-23T20:00:00.000Z',
      expires_at: new Date(
        Date.parse('2026-08-23T20:00:00.000Z') + HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS * 1000
      ).toISOString(),
    })
    expect(control.writes).toBe(1)
    expect(control.lastMutation).toMatchObject({
      key: 'heartbeat.email_canary',
      requestId: 'request-1',
      idempotencyKey: operationId(1),
    })
  })

  it('replays the same operation ID without selecting or writing again', async () => {
    const { service, control, selectCohort } = buildService()
    const request = prepareOperation()

    const first = await service.applyOperation({ operation: request, actorId: ACTOR_ID })
    const repeated = await service.applyOperation({ operation: request, actorId: ACTOR_ID })

    expect(repeated).toEqual(first)
    expect(selectCohort).toHaveBeenCalledTimes(1)
    expect(control.writes).toBe(1)
  })

  it('rejects reuse of an operation ID for a different request', async () => {
    const { service } = buildService()
    await service.applyOperation({ operation: prepareOperation(), actorId: ACTOR_ID })

    const expected: Partial<HeartbeatEmailCanarySettingError> = {
      code: 'HEARTBEAT_EMAIL_CANARY_OPERATION_ID_REUSED',
    }
    await expect(
      service.applyOperation({
        operation: prepareOperation({ reason: 'A different request under the same operation id' }),
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject(expected)
  })

  it('enforces the expected revision after the idempotency check', async () => {
    const { service } = buildService()
    await service.applyOperation({ operation: prepareOperation(), actorId: ACTOR_ID })

    await expect(
      service.applyOperation({
        operation: {
          operation: 'activate',
          operation_id: operationId(2),
          expected_revision: 0,
          reason: 'Activate with a stale revision',
        },
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
  })

  it('preserves cohort and expiry while requiring exact next-stage promotion', async () => {
    const { service } = buildService()
    const prepared = await service.applyOperation({
      operation: prepareOperation(),
      actorId: ACTOR_ID,
    })
    const active = await service.applyOperation({
      operation: {
        operation: 'activate',
        operation_id: operationId(2),
        expected_revision: 1,
        reason: 'Activate the spam stage',
      },
      actorId: ACTOR_ID,
    })

    await expect(
      service.applyOperation({
        operation: {
          operation: 'promote',
          operation_id: operationId(3),
          expected_revision: 2,
          reason: 'Skipping a stage must fail',
          stage: 'enrich',
        },
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject({ code: 'HEARTBEAT_EMAIL_CANARY_INVALID_STAGE_TRANSITION' })

    const gate = await service.applyOperation({
      operation: {
        operation: 'promote',
        operation_id: operationId(4),
        expected_revision: 2,
        reason: 'Promote to the gate ceiling',
        stage: 'gate',
      },
      actorId: ACTOR_ID,
    })
    expect(gate.stage_ceiling).toBe('gate')
    expect(gate.cohort).toEqual(prepared.cohort)
    expect(gate.expires_at).toBe(prepared.expires_at)
    expect(active.expires_at).toBe(prepared.expires_at)
  })

  it('derives expiry and rejects activation without extending the TTL', async () => {
    const { service, setNow } = buildService()
    const prepared = await service.applyOperation({
      operation: prepareOperation({ ttl_seconds: 60 }),
      actorId: ACTOR_ID,
    })
    setNow(prepared.expires_at!)

    expect(await service.getAdminState()).toMatchObject({
      status: 'expired',
      target_tenant_id: TENANT_ID,
      expires_at: prepared.expires_at,
    })
    await expect(
      service.applyOperation({
        operation: {
          operation: 'activate',
          operation_id: operationId(2),
          expected_revision: 1,
          reason: 'Expired activation must fail closed',
        },
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject({ code: 'HEARTBEAT_EMAIL_CANARY_EXPIRED' })
  })

  it('makes kill terminal for the current rollout', async () => {
    const { service } = buildService()
    await service.applyOperation({ operation: prepareOperation(), actorId: ACTOR_ID })
    const killed = await service.applyOperation({
      operation: {
        operation: 'kill',
        operation_id: operationId(2),
        expected_revision: 1,
        reason: 'Emergency canary kill',
      },
      actorId: ACTOR_ID,
    })
    expect(killed).toMatchObject({ status: 'killed', target_tenant_id: TENANT_ID })

    await expect(
      service.applyOperation({
        operation: {
          operation: 'activate',
          operation_id: operationId(3),
          expected_revision: 2,
          reason: 'Killed rollout cannot reactivate',
        },
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject({ code: 'HEARTBEAT_EMAIL_CANARY_KILLED' })
  })

  it('returns malformed settings as an invalid fail-closed snapshot without raw values', async () => {
    const control = new FakeControlSettings()
    control.record = {
      value: { version: 1, target_tenant_id: TENANT_ID, message_ids: MESSAGE_IDS },
      revision: 8,
      updatedAt: '2026-08-23T20:00:00.000Z',
    }
    const { service } = buildService({ control })

    expect(await service.getAdminState()).toEqual({
      key: 'heartbeat.email_canary',
      version: 1,
      revision: 8,
      status: 'invalid',
      rollout_id: null,
      target_tenant_id: TENANT_ID,
      selection_policy: null,
      stage_ceiling: null,
      cohort: { count: 0, hash: null, message_ids: [] },
      prepared_at: null,
      activated_at: null,
      expires_at: null,
      killed_at: null,
      updated_at: '2026-08-23T20:00:00.000Z',
      invalid_reason: 'stored_record_invalid',
    })
  })

  it('selects newest inbound active non-deleted spam-pending rows before the hard limit', async () => {
    const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
    const dialect: Dialect = {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    }
    const db = new Kysely<Database>({
      dialect,
      log(event) {
        if (event.level === 'query') queries.push(event)
      },
    })
    const control = new FakeControlSettings(db)
    const service = new HeartbeatEmailCanarySettingsService(
      db,
      control as never,
      () => new Date('2026-08-23T20:00:00.000Z')
    )

    await expect(
      service.applyOperation({
        operation: prepareOperation({ cohort_size: 50 }),
        actorId: ACTOR_ID,
      })
    ).rejects.toMatchObject({ code: 'HEARTBEAT_EMAIL_CANARY_NO_ELIGIBLE_MESSAGES' })

    const compiled = queries[0].query
    expect(compiled.sql).toContain('from "email_message"')
    expect(compiled.sql).toContain('"tenant_id" =')
    expect(compiled.sql).toContain('"direction" =')
    expect(compiled.sql).toContain('"sync_state" =')
    expect(compiled.sql).toContain('"deleted_at" is null')
    expect(compiled.sql).toContain('"spam_state" =')
    expect(compiled.sql).toMatch(
      /order by coalesce\(received_at, ingested_at\) desc, "id" desc limit/
    )
    expect(compiled.sql.indexOf('order by')).toBeLessThan(compiled.sql.indexOf('limit'))
    expect(compiled.parameters).toEqual(
      expect.arrayContaining([TENANT_ID, 'inbound', 'active', 'pending', 50])
    )
    await db.destroy()
  })
})
