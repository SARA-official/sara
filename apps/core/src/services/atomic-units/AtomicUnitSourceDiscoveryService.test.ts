import type { Kysely, RawBuilder } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { EmailMessageSemanticSourceAdapter, EMAIL_MESSAGE_NO_CONTENT_REASON } from '../semantic-memory/sources/EmailMessageSemanticSourceAdapter'
import type {
  AtomicUnitSourceAdmissionPolicySnapshot,
  AtomicUnitSourceDiscoveryAdapter,
} from './AtomicUnitSourceDiscoveryAdapter'
import {
  AtomicUnitSourceDiscoveryService,
  type AtomicUnitChatSourceDiscoveryResult,
} from './AtomicUnitSourceDiscoveryService'

const outcomeRecord = vi.hoisted(() => vi.fn(async (_input: unknown) => undefined))
const hasOpenGap = vi.hoisted(() => vi.fn(async (_input: unknown) => false))
const countOpenGaps = vi.hoisted(() => vi.fn(async (_input: unknown) => 0))
vi.mock('../semantic-memory/admission/SemanticSourceOutcomeStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../semantic-memory/admission/SemanticSourceOutcomeStore')>(),
  SemanticSourceOutcomeStore: class {
    record = outcomeRecord
    hasOpenStrandedMail = hasOpenGap
    countOpenStrandedMail = countOpenGaps
  },
}))
const workStateReader = vi.hoisted(() => vi.fn())
const workIsStranded = vi.hoisted(() => vi.fn())
vi.mock('./EmailSemanticSourceProductionFactory', () => ({
  readEmailSemanticSourceWorkState: workStateReader,
  emailSemanticSourceWorkIsStranded: workIsStranded,
}))
beforeEach(() => {
  outcomeRecord.mockReset(); outcomeRecord.mockResolvedValue(undefined)
  hasOpenGap.mockReset(); hasOpenGap.mockResolvedValue(false)
  countOpenGaps.mockReset(); countOpenGaps.mockResolvedValue(0)
  workStateReader.mockReset(); workIsStranded.mockReset()
})

const EMPTY: AtomicUnitChatSourceDiscoveryResult = {
  examined: 0,
  admitted: 0,
  idempotent: 0,
  skipped: 0,
  failed: 0,
  hasMore: false,
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const CHECKPOINT_ID = '33333333-3333-4333-8333-333333333333'
const NOW = new Date('2026-08-07T10:00:00.000Z')

interface CheckpointFixture {
  id: string
  scan_floor_at: Date
  cursor_completed_at: Date | null
  cursor_source_id: string | null
  admission_policy_revision: string
  admission_policy_hash: string
  coverage_state: string
  control_state: string
  source_family: string
  history_start_at: Date | null
  next_retry_at?: Date | null
  gap_codes?: string[]
}

interface InsertBuilderFixture {
  values(values: Record<string, unknown>): InsertBuilderFixture
  onConflict(): InsertBuilderFixture
  execute(): Promise<unknown[]>
}

interface SelectBuilderFixture {
  selectAll(): SelectBuilderFixture
  select(...args: unknown[]): SelectBuilderFixture
  where(...args: unknown[]): SelectBuilderFixture
  executeTakeFirstOrThrow(): Promise<CheckpointFixture>
  executeTakeFirst(): Promise<CheckpointFixture | { at: Date | null } | undefined>
}

interface UpdateBuilderFixture {
  set(values: Record<string, unknown>): UpdateBuilderFixture
  where(...args: unknown[]): UpdateBuilderFixture
  execute(): Promise<unknown[]>
}

function policy(input: Partial<AtomicUnitSourceAdmissionPolicySnapshot> = {}) {
  return {
    revision: 'rules.sha256:email-message-current',
    hash: 'b'.repeat(64),
    historyStartAt: new Date('2026-08-07T09:59:30.000Z'),
    historyEndAt: null,
    unboundedHistory: false,
    ...input,
  } satisfies AtomicUnitSourceAdmissionPolicySnapshot
}

function checkpoint(input: Partial<CheckpointFixture> = {}): CheckpointFixture {
  return {
    id: CHECKPOINT_ID,
    scan_floor_at: new Date('2026-08-07T09:59:00.000Z'),
    cursor_completed_at: null,
    cursor_source_id: null,
    admission_policy_revision: 'email_message.v1',
    admission_policy_hash: 'a'.repeat(64),
    coverage_state: 'current',
    control_state: 'active',
    source_family: 'email_message',
    history_start_at: null,
    ...input,
  }
}

function checkpointDb(input: {
  checkpoints?: CheckpointFixture[]
  failInsert?: boolean
  failUpdateAt?: number
  earliestEmailAt?: Date | null
}) {
  const inserted: Record<string, unknown>[] = []
  const updates: Record<string, unknown>[] = []
  const updateWhereCalls: unknown[][] = []
  const rows = [...(input.checkpoints ?? [checkpoint()])]
  let observed: CheckpointFixture | undefined
  let updateCount = 0
  const insert: InsertBuilderFixture = {
    values: vi.fn((values: Record<string, unknown>) => {
      inserted.push(values)
      return insert
    }),
    onConflict: vi.fn(() => insert),
    execute: vi.fn(async () => {
      if (input.failInsert) throw new Error('checkpoint insert failed')
      return []
    }),
  }
  const select = (table: string) => {
    if (!['semantic_source_admission_checkpoint', 'email_message'].includes(table)) {
      throw new Error(`Unexpected fixture read: ${table}`)
    }
    const builder: SelectBuilderFixture = {
      selectAll: vi.fn(() => builder),
      select: vi.fn(() => builder),
      where: vi.fn(() => builder),
      executeTakeFirstOrThrow: vi.fn(async () => {
        observed = rows.shift() ?? observed
        if (!observed) throw new Error('No queued checkpoint observation')
        return observed
      }),
      executeTakeFirst: vi.fn(async () => table === 'email_message'
        ? { at: input.earliestEmailAt ?? null }
        : observed),
    }
    return builder
  }
  const update = () => {
    updateCount += 1
    const currentUpdate = updateCount
    const builder: UpdateBuilderFixture = {
      set: vi.fn((values: Record<string, unknown>) => {
        updates.push(values)
        return builder
      }),
      where: vi.fn((...args: unknown[]) => {
        updateWhereCalls.push(args)
        return builder
      }),
      execute: vi.fn(async () => {
        if (input.failUpdateAt === currentUpdate) throw new Error('checkpoint update failed')
        return []
      }),
    }
    return builder
  }
  const db = {
    insertInto: vi.fn().mockReturnValue(insert),
    selectFrom: vi.fn(select),
    updateTable: vi.fn(update),
  } as unknown as Kysely<Database>
  return { db, inserted, updates, updateWhereCalls }
}

function adapter(sourceFamily: string, lookbackMs = 1_000): AtomicUnitSourceDiscoveryAdapter {
  return {
    sourceFamily,
    admissionPolicyRevision: `${sourceFamily}.v1`,
    admissionPolicyHash: 'a'.repeat(64),
    lookbackMs,
    listTenantIds: vi.fn().mockResolvedValue([]),
    readCandidates: vi.fn().mockResolvedValue([]),
    dispatch: vi.fn(),
  }
}

function unusableDb(): Kysely<Database> {
  return new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`Unexpected checkpoint/database work: ${String(property)}`)
      },
    }
  ) as Kysely<Database>
}

describe('AtomicUnitSourceDiscoveryService', () => {
  it('rewinds a new admission identity to the configured start once and fences the old identity', async () => {
    const start = new Date('2026-08-01T00:00:00.000Z')
    const current = policy({historyStartAt:start})
    const old = checkpoint({scan_floor_at:NOW})
    const progress = checkpoint({admission_policy_revision:current.revision,admission_policy_hash:current.hash,
      scan_floor_at:start,cursor_completed_at:new Date('2026-08-02T00:00:00.000Z'),cursor_source_id:CHECKPOINT_ID})
    const fixture = checkpointDb({checkpoints:[old,progress,progress]})
    const email = adapter('email_message')
    const service = new AtomicUnitSourceDiscoveryService(fixture.db,{adapters:[email]})
    const ensure = (service as any).ensureCheckpoint.bind(service)
    await ensure(email,TENANT_ID,current,NOW)
    expect(fixture.updates).toHaveLength(1)
    expect(fixture.updates[0]).toMatchObject({scan_floor_at:start,cursor_completed_at:null,cursor_source_id:null})
    expect(fixture.updateWhereCalls).toContainEqual(['admission_policy_revision','=',old.admission_policy_revision])
    expect(fixture.updateWhereCalls).toContainEqual(['control_state','=','active'])
    const next = await ensure(email,TENANT_ID,current,new Date(NOW.getTime()+60_000))
    expect(fixture.updates).toHaveLength(1)
    expect(next.cursor_completed_at).toEqual(progress.cursor_completed_at)
    expect(next.cursor_source_id).toEqual(progress.cursor_source_id)
  })

  it('does not discover or resume a paused checkpoint when admission is unchanged', async () => {
    const current=policy()
    const email={...adapter('email_message'),readAdmissionPolicy:vi.fn().mockResolvedValue(current)}
    vi.mocked(email.listTenantIds).mockResolvedValue([TENANT_ID])
    const fixture=checkpointDb({checkpoints:[checkpoint({control_state:'paused',
      admission_policy_revision:current.revision,admission_policy_hash:current.hash})]})
    await new AtomicUnitSourceDiscoveryService(fixture.db,{adapters:[email]})
      .recoverFamily('email_message',{tenantIds:[TENANT_ID],limit:2,now:NOW})
    expect(email.readCandidates).not.toHaveBeenCalled()
    expect(email.dispatch).not.toHaveBeenCalled()
    expect(fixture.updates).toHaveLength(0)
  })

  it('turns unknown mail kind and missing body hash into source reasons without enqueueing', async () => {
    const current=policy()
    const repository=new KyselyEmailMessageSemanticSourceRepository(unusableDb())
    vi.spyOn(repository,'readCurrentEnabledIncludePolicy').mockResolvedValue(current)
    vi.spyOn(repository as any,'readRows').mockResolvedValue([
      {id:CHECKPOINT_ID,tenant_id:TENANT_ID,discovery_cursor_at:NOW,message_kind:null},
      {id:'44444444-4444-4444-8444-444444444444',tenant_id:TENANT_ID,discovery_cursor_at:NOW,
        message_kind:'sent',body_hash:null,thread_id:CHECKPOINT_ID,provider_message_id:'original',direction:'outbound'},
    ])
    const candidates=await repository.readCurrentEnabledIncludeCandidates({tenantId:TENANT_ID,
      sourceFamily:'email_message',scanFloorAt:NOW,cursorAt:null,cursorSourceId:null,
      orderBy:'coalesced_message_time_source_id_asc',limit:2})
    const trigger={dispatch:vi.fn()}
    const email=new EmailMessageSemanticSourceAdapter(repository,trigger)
    const results=await Promise.all(candidates.map(candidate=>email.dispatch(candidate)))
    expect(results).toEqual([
      {status:'skipped',idempotent:false,reason:'EMAIL_MESSAGE_KIND_UNCLASSIFIED'},
      {status:'skipped',idempotent:false,reason:'EMAIL_MESSAGE_BODY_NOT_PREPARED'},
    ])
    expect(trigger.dispatch).not.toHaveBeenCalled()
  })

  it.each([
    EMAIL_MESSAGE_NO_CONTENT_REASON,
    'EMAIL_MESSAGE_GATE_PENDING',
    'EMAIL_MESSAGE_GATE_DROPPED',
    'EMAIL_MESSAGE_GATE_QUARANTINED',
    'EMAIL_MESSAGE_GATE_REVIEW_REQUIRED',
    'EMAIL_MESSAGE_GATE_BULK',
  ])('records exact source reason %s before advancing without scheduling knowledge work', async reason => {
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'skipped', idempotent: false, reason })
    const fixture = checkpointDb({ checkpoints: [checkpoint()] })
    const result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 1, now: NOW })
    expect(result).toMatchObject({ examined: 1, skipped: 1, admitted: 0, failed: 0 })
    expect(outcomeRecord).toHaveBeenCalledTimes(1)
    expect(outcomeRecord).toHaveBeenCalledWith(expect.objectContaining({
      sourceId: CHECKPOINT_ID, sourceFamily: 'email_message', outcome: 'unavailable', reason,
    }))
    expect(fixture.updates).toContainEqual(expect.objectContaining({ cursor_source_id: CHECKPOINT_ID }))
  })

  it.each(['fresh', 'historical'])('records the retired mail gap before the %s track moves on', async track => {
    const current = policy()
    const tenantId = '77777777-7777-4777-8777-777777777777'
    const healthyId = '88888888-8888-4888-8888-888888888888'
    const stranded = { tenantId, sourceId: CHECKPOINT_ID, cursorAt: NOW,
      sourceHash: 'stranded-source-hash', sourceVersion: '2' }
    const healthy = { tenantId, sourceId: healthyId, cursorAt: new Date(NOW.getTime() + 1) }
    const enabled = adapter('email_message', track === 'fresh' ? 1_000 : 60_000)
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(current)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([tenantId])
    vi.mocked(enabled.readCandidates).mockResolvedValueOnce([stranded, healthy]).mockResolvedValue([])
    vi.mocked(enabled.dispatch).mockResolvedValueOnce({ status: 'queued', idempotent: true })
      .mockResolvedValueOnce({ status: 'queued', idempotent: false })
    workStateReader.mockResolvedValue({ currentRequirementId: null, jobs: [{ status: 'skipped',
      source_hash: stranded.sourceHash, source_version: 2, error_json: { reason: 'requirement_obsolete' } }] })
    workIsStranded.mockReturnValue(true)
    countOpenGaps.mockResolvedValue(1)

    const partialGap = 'source_requirement_obsolete'
    let marked = false
    const saved = checkpoint({ scan_floor_at: current.historyStartAt!,
      admission_policy_revision: current.revision, admission_policy_hash: current.hash })
    const { db, queries } = createRecordingKysely((index): readonly unknown[] => {
      const query = queries[index]!
      if (query.sql.startsWith('select') && query.sql.includes('"semantic_source_admission_checkpoint"')) {
        return [{ ...saved, gap_codes: marked ? [partialGap] : [] }]
      }
      if (query.sql.includes('for share')) return [{ id: CHECKPOINT_ID }]
      if (query.sql.startsWith('update') && query.parameters.includes('partial')) {
        marked = true
        return [{ id: CHECKPOINT_ID }]
      }
      if (query.sql.startsWith('update') && query.parameters.includes(healthyId)) {
        expect(outcomeRecord).toHaveBeenCalledWith(expect.objectContaining({ reason: 'SOURCE_REQUIREMENT_OBSOLETE' }))
      }
      return []
    })
    const service = new AtomicUnitSourceDiscoveryService(db, { adapters: [enabled] })
    const input = { tenantIds: [tenantId], limit: 4, now: NOW }
    await expect(service.recoverFamily('email_message', input)).resolves.toMatchObject({
      examined: 2, admitted: 1, skipped: 1, failed: 0,
    })
    expect(outcomeRecord).toHaveBeenNthCalledWith(1, expect.objectContaining({
      tenantId, sourceId: stranded.sourceId, policyHash: current.hash, sourceHash: stranded.sourceHash,
      sourceVersion: stranded.sourceVersion, outcome: 'superseded', reason: 'SOURCE_REQUIREMENT_OBSOLETE',
    }))
    expect(enabled.dispatch).toHaveBeenLastCalledWith(healthy)
    expect(queries.some(query => query.parameters.includes(`semantic-source-admission-control:${tenantId}`))).toBe(true)
    expect(queries.some(query => query.sql.startsWith('update') &&
      query.parameters.includes(healthyId))).toBe(track === 'historical')
    expect(queries.at(-1)?.sql).toContain('THEN history_end_at')
    expect(queries.at(-1)?.parameters).toContain(partialGap)
    countOpenGaps.mockResolvedValue(0)
    await service.recoverFamily('email_message', input)
    expect(queries.at(-1)?.sql).toContain('CASE WHEN FALSE THEN history_end_at')
    expect(queries.at(-1)?.sql).toContain("THEN 'current'")
    if (track === 'fresh') {
      expect(enabled.readCandidates).toHaveBeenNthCalledWith(3, expect.objectContaining({
        cursorAt: healthy.cursorAt, cursorSourceId: healthyId,
      }))
    }
  })

  it('skips a persisted generation on restart and dispatches changed source generations', async () => {
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const original = { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW,
      sourceHash: 'original', sourceVersion: '2' }
    const changed = { ...original, sourceHash: 'changed', sourceVersion: '3' }
    const another = { ...original, sourceId: '22222222-2222-4222-8222-222222222222' }
    vi.mocked(enabled.readCandidates).mockResolvedValueOnce([original, another])
      .mockResolvedValueOnce([changed, another])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'queued', idempotent: false })
    hasOpenGap.mockImplementation(async (input) => (input as { sourceVersion: string }).sourceVersion === '2')
    const fixture = checkpointDb({ checkpoints: [checkpoint({
      coverage_state: 'partial', gap_codes: ['source_requirement_obsolete'],
    })] })
    const input = { tenantIds: [TENANT_ID], limit: 1, now: NOW }
    await expect(new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', input)).resolves.toMatchObject({ skipped: 1, failed: 0 })
    expect(enabled.dispatch).not.toHaveBeenCalled()
    expect(outcomeRecord).not.toHaveBeenCalled()
    expect(fixture.updates[0]).toMatchObject({ cursor_source_id: original.sourceId, retry_count: 0 })

    await expect(new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', input)).resolves.toMatchObject({ admitted: 1, failed: 0 })
    expect(enabled.dispatch).toHaveBeenCalledTimes(1)
    expect(enabled.dispatch).toHaveBeenCalledWith(changed)
    expect(outcomeRecord).toHaveBeenCalledTimes(1)
    expect(outcomeRecord).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'queued', sourceHash: changed.sourceHash, sourceVersion: changed.sourceVersion,
    }))
  })

  it('holds a failed mail page until due and lets a newer policy start its own scan', async () => {
    const current = policy()
    const nextRetryAt = new Date(NOW.getTime() + 60_000)
    const failed = checkpoint({ coverage_state: 'failed', next_retry_at: nextRetryAt,
      admission_policy_revision: current.revision, admission_policy_hash: current.hash })
    const enabled = adapter('email_message', 60_000)
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(current)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockRejectedValue(Object.assign(new Error('database connection dropped'), {
      code: 'SOURCE_INFRASTRUCTURE_UNAVAILABLE',
    }))
    const fixture = checkpointDb({ checkpoints: [failed] })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
    await service.recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 4, now: NOW })
    expect(enabled.readCandidates).not.toHaveBeenCalled()
    expect(fixture.updates).toHaveLength(0)
    await service.recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 4, now: nextRetryAt })
    expect(enabled.readCandidates).toHaveBeenCalledTimes(1)
    expect(fixture.updates[0]).toMatchObject({ coverage_state: 'failed', last_error_retryable: true,
      last_error_code: 'SOURCE_INFRASTRUCTURE_UNAVAILABLE', next_retry_at: expect.anything() })

    const newer = policy({ revision: 'rules.sha256:email-message-next', hash: 'c'.repeat(64) })
    vi.mocked(enabled.readAdmissionPolicy).mockResolvedValue(newer)
    vi.mocked(enabled.readCandidates).mockResolvedValue([])
    const changed = checkpointDb({ checkpoints: [failed, { ...failed, coverage_state: 'partial',
      admission_policy_revision: newer.revision, admission_policy_hash: newer.hash }] })
    await new AtomicUnitSourceDiscoveryService(changed.db, { adapters: [enabled] })
      .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 4, now: NOW })
    expect(changed.updates[0]).toMatchObject({ retry_count: 0, next_retry_at: null })
    expect(enabled.readCandidates).toHaveBeenCalledTimes(2)
  })

  it('skips a single-participant mail at its discovery cursor and admits the next mail in the page', async () => {
    const incompleteId = '22222222-2222-4222-8222-222222222222'
    const nextId = '44444444-4444-4444-8444-444444444444'
    const firstAt = new Date(NOW.getTime() - 20_000)
    const nextAt = new Date(NOW.getTime() - 10_000)
    const admission = policy()
    const containers: any = {
      innerJoin: () => containers, select: () => containers, where: () => containers,
      orderBy: () => containers, execute: async () => [],
    }
    const repository = new KyselyEmailMessageSemanticSourceRepository({
      selectFrom: () => containers,
    } as unknown as Kysely<Database>)
    vi.spyOn(repository, 'listCurrentEnabledIncludeRuleTenantIds').mockResolvedValue([TENANT_ID])
    vi.spyOn(repository, 'hasCurrentEnabledIncludeRuleForTenant').mockResolvedValue(true)
    vi.spyOn(repository, 'readCurrentEnabledIncludePolicy').mockResolvedValue(admission)
    const row = (id: string, at: Date, sender: string | null) => ({
      id, tenant_id: TENANT_ID, user_id: TENANT_ID,
      thread_id: '55555555-5555-4555-8555-555555555555', source_provider: 'microsoft',
      source_account_id: '66666666-6666-4666-8666-666666666666',
      source_object_id: `provider:${id}`, provider_message_id: `message:${id}`,
      from_email_norm: sender, to_emails_norm: ['recipient@example.test'], cc_emails_norm: [], bcc_emails_norm: [],
      subject: 'Mail', body_hash: 'a'.repeat(64), direction: 'inbound',
      received_at: new Date(NOW.getTime() - 86_400_000), sent_at: null,
      ingested_at: at, updated_at: at, discovery_cursor_at: at,
      deleted_at: null, sync_state: 'synced', object_id: null, object_no_ai_usage: false,
    })
    // Exercise real envelope conversion and candidate validation; only the SQL
    // row transport and checkpoint persistence are in-memory stand-ins.
    vi.spyOn(repository as any, 'readRows').mockResolvedValue([
      row(incompleteId, firstAt, null), row(nextId, nextAt, 'sender@example.test'),
    ])
    const trigger = { dispatch: vi.fn().mockResolvedValue({ status: 'queued', idempotent: false,
      policyRevision: admission.revision, policyHash: admission.hash }) }
    const email = new EmailMessageSemanticSourceAdapter(repository, trigger)
    const fixture = checkpointDb({ checkpoints: [checkpoint({
      admission_policy_revision: admission.revision, admission_policy_hash: admission.hash,
    })] })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW.getTime())
    let result: AtomicUnitChatSourceDiscoveryResult
    try {
      result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [email] })
        .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 2, now: NOW })
    } finally { clock.mockRestore() }
    expect(result).toMatchObject({ examined: 2, skipped: 1, admitted: 1, failed: 0 })
    expect(trigger.dispatch).toHaveBeenCalledTimes(1)
    expect(trigger.dispatch).toHaveBeenCalledWith({ tenantId: TENANT_ID,
      sourceFamily: 'email_message', sourceObjectId: nextId, priorityClass: 'p2' })
    expect(fixture.updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ cursor_completed_at: firstAt, cursor_source_id: incompleteId }),
      expect.objectContaining({ cursor_completed_at: nextAt, cursor_source_id: nextId }),
    ]))
    expect(fixture.updates.some(update => update.coverage_state === 'failed')).toBe(false)
  })

  it('keeps the cursor unchanged when the durable source reason cannot be written', async () => {
    const enabled = adapter('email_attachment')
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'skipped', idempotent: false,
      reason: 'EMAIL_ATTACHMENT_PARENT_MESSAGE_REF_MISSING' })
    outcomeRecord.mockRejectedValueOnce(Object.assign(new Error('bounded source lock'), { code: '55P03' }))
    const fixture = checkpointDb({ checkpoints: [checkpoint({ admission_policy_revision: 'email_attachment.v1' })] })
    const result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_attachment', { tenantIds: [TENANT_ID], limit: 1, now: NOW })
    expect(result.failed).toBe(1)
    expect(fixture.updates.some(row => row.cursor_source_id === CHECKPOINT_ID)).toBe(false)
    expect(fixture.updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ last_error_code: 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' }),
    ]))
  })

  it('advances past a typed deleted skip and continues the same page without claiming AI readiness', async () => {
    const deletedId = '22222222-2222-4222-8222-222222222222'
    const nextId = '44444444-4444-4444-8444-444444444444'
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: deletedId, cursorAt: NOW },
      { tenantId: TENANT_ID, sourceId: nextId, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch)
      .mockResolvedValueOnce({ status: 'skipped', idempotent: false, reason: 'EMAIL_MESSAGE_SOURCE_DELETED' })
      .mockResolvedValueOnce({ status: 'queued', idempotent: false })
    const fixture = checkpointDb({ checkpoints: [checkpoint({
      admission_policy_revision: 'email_message.v1', admission_policy_hash: 'a'.repeat(64),
    })] })
    const result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 2, now: NOW })
    expect(result).toMatchObject({ examined: 2, skipped: 1, admitted: 1, failed: 0 })
    expect(enabled.dispatch).toHaveBeenCalledTimes(2)
    expect(fixture.updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ cursor_source_id: deletedId, retry_count: 0 }),
      expect.objectContaining({ cursor_source_id: nextId, retry_count: 0 }),
    ]))
    expect(fixture.updates.some((row) => row.coverage_state === 'failed')).toBe(false)
  })
  it.each([
    [
      Object.assign(new Error('adapter rejected api_key=private-secret-value'), { code: '23505' }),
      'SOURCE_DISCOVERY_DISPATCH_23505',
    ],
    [
      new Error('EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID'),
      'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID',
    ],
    [new Error('adapter rejected user@example.test'), 'SOURCE_DISCOVERY_DISPATCH_FAILED'],
  ])('logs a thrown dispatch cause and checkpoints its safe reason (%s)', async (error, reason) => {
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockRejectedValue(error)
    const fixture = checkpointDb({ checkpoints: [checkpoint()] })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await new AtomicUnitSourceDiscoveryService(fixture.db, {
        adapters: [enabled],
      }).recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 5, now: NOW })
      expect(result).toMatchObject({ examined: 1, failed: 1, admitted: 0, hasMore: true })
      expect(fixture.updates.at(-1)).toMatchObject({
        last_error_code: reason,
        last_error_retryable: true,
      })
      expect(fixture.updates.at(-1)).not.toHaveProperty('cursor_completed_at')
      expect(JSON.stringify(fixture.updates)).not.toContain('user@example.test')
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[AtomicUnitSourceDiscovery\] Source dispatch failed$/),
        expect.objectContaining({
          tenantId: TENANT_ID,
          sourceFamily: 'email_message',
          sourceId: CHECKPOINT_ID,
          reason,
          error: expect.objectContaining({ message: expect.any(String) }),
        })
      )
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-secret-value')
    } finally {
      log.mockRestore()
    }
  })

  it('passes explicit scope through the adapter before any checkpoint work', async () => {
    const scoped = adapter('email_message')
    const service = new AtomicUnitSourceDiscoveryService(unusableDb(), { adapters: [scoped] })
    const tenantId = '11111111-1111-4111-8111-111111111111'

    await expect(
      service.recoverFamily('email_message', { tenantIds: [tenantId], limit: 5 })
    ).resolves.toEqual(EMPTY)
    expect(scoped.listTenantIds).toHaveBeenCalledWith({
      scanFloorAt: expect.any(Date),
      limit: 25,
      tenantIds: [tenantId],
    })
    expect(scoped.readCandidates).not.toHaveBeenCalled()
  })

  it('keeps admitted mail before the Demo cutoff inside its configured history window', async () => {
    const start = new Date(NOW.getTime() - 60_000)
    const cutoff = new Date(NOW.getTime() - 20_000)
    const at = new Date(NOW.getTime() - 30_000)
    const current = policy({ historyStartAt: start })
    const enabled = adapter('email_message', 60_000)
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(current)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: at },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'queued', idempotent: false })
    const fixture = checkpointDb({ checkpoints: [checkpoint({ scan_floor_at: start,
      admission_policy_revision: current.revision, admission_policy_hash: current.hash })] })
    const result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 1, now: NOW, sourceCutoffAt: cutoff })
    expect(enabled.readCandidates).toHaveBeenCalledWith(expect.objectContaining({ scanFloorAt: start }))
    expect(enabled.dispatch).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ examined: 1, admitted: 1, skipped: 0, failed: 0 })
    expect(fixture.updates).toContainEqual(expect.objectContaining({ cursor_completed_at: at }))
  })

  it('shares the declared historical budget with fresh mail without moving the history cursor past it', async () => {
    const start = new Date(NOW.getTime() - 60_000)
    const historicalId = '22222222-2222-4222-8222-222222222222'
    const historicalAt = new Date(NOW.getTime() - 30_000)
    const current = policy({ historyStartAt: start })
    const enabled = adapter('email_message', 1_000)
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(current)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates)
      .mockResolvedValueOnce([{ tenantId: TENANT_ID, sourceId: CHECKPOINT_ID,
        cursorAt: new Date(NOW.getTime() - 200) }])
      .mockResolvedValueOnce([{ tenantId: TENANT_ID, sourceId: historicalId, cursorAt: historicalAt }])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'queued', idempotent: false })
    const fixture = checkpointDb({ checkpoints: [checkpoint({ scan_floor_at: start,
      admission_policy_revision: current.revision, admission_policy_hash: current.hash })] })
    const result = await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
      .recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 3, now: NOW })
    expect(enabled.readCandidates).toHaveBeenNthCalledWith(1, expect.objectContaining({
      scanFloorAt: new Date(NOW.getTime() - 1_000), limit: 1,
    }))
    expect(enabled.readCandidates).toHaveBeenNthCalledWith(2, expect.objectContaining({
      scanFloorAt: start, limit: 3,
    }))
    expect(result).toMatchObject({ examined: 2, admitted: 2, failed: 0 })
    expect(enabled.dispatch).toHaveBeenCalledTimes(2)
    expect(fixture.updates).toContainEqual(expect.objectContaining({
      cursor_source_id: historicalId, cursor_completed_at: historicalAt,
    }))
    expect(fixture.updates.some(update => update.cursor_source_id === CHECKPOINT_ID)).toBe(false)
  })

  it('skips chat candidates at or before the Demo cutoff and dispatches later rows', async () => {
    const cutoff = new Date('2026-08-07T09:59:10.000Z')
    const beforeId = '22222222-2222-4222-8222-222222222222'
    const equalId = '33333333-3333-4333-8333-333333333333'
    const afterId = '44444444-4444-4444-8444-444444444444'
    const enabled = adapter('chat', 120_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: beforeId, cursorAt: new Date(cutoff.getTime() - 1) },
      { tenantId: TENANT_ID, sourceId: equalId, cursorAt: cutoff },
      { tenantId: TENANT_ID, sourceId: afterId, cursorAt: new Date(cutoff.getTime() + 1) },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'queued', idempotent: false })
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          source_family: 'chat',
          scan_floor_at: new Date(cutoff.getTime() - 60_000),
          admission_policy_revision: enabled.admissionPolicyRevision,
          admission_policy_hash: enabled.admissionPolicyHash,
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    const result = await service.recoverRegistered({
      tenantIds: [TENANT_ID],
      limit: 3,
      now: NOW,
      sourceCutoffAt: cutoff,
    })

    expect(enabled.listTenantIds).toHaveBeenCalledWith({
      scanFloorAt: cutoff,
      limit: 25,
      tenantIds: [TENANT_ID],
    })
    expect(enabled.readCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ scanFloorAt: cutoff })
    )
    expect(enabled.dispatch).toHaveBeenCalledTimes(1)
    expect(enabled.dispatch).toHaveBeenCalledWith(expect.objectContaining({ sourceId: afterId }))
    expect(result).toMatchObject({ examined: 3, admitted: 1, skipped: 2, failed: 0 })
  })

  it('continues later families when any family boundary throws', async () => {
    for (const phase of ['tenant list', 'checkpoint', 'candidate read', 'checkpoint update']) {
      const adapters = [adapter('email_message'), adapter('email_thread')]
      const service = new AtomicUnitSourceDiscoveryService(unusableDb(), { adapters })
      const recover = vi.spyOn(service, 'recoverFamily')
      recover
        .mockRejectedValueOnce(new Error(`${phase} failed`))
        .mockResolvedValueOnce({ ...EMPTY, examined: 2, admitted: 2 })

      const result = await service.recoverRegistered({ tenantIds: null, limit: 4 })

      expect(result).toMatchObject({ examined: 2, admitted: 2, failed: 1, hasMore: true })
      expect(result.families.email_message).toMatchObject({ failed: 1, hasMore: true })
      expect(result.families.email_thread).toMatchObject({ examined: 2, admitted: 2 })
      expect(recover.mock.calls.map(([, familyInput]) => familyInput.limit)).toEqual([2, 4])
    }
  })

  it('returns a family failure when tenant discovery throws', async () => {
    const broken = adapter('email_message')
    vi.mocked(broken.listTenantIds).mockRejectedValue(Object.assign(
      new Error('tenant query failed api_key=private-secret-value'), { code: 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID' }))
    const service = new AtomicUnitSourceDiscoveryService(unusableDb(), { adapters: [broken] })

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        service.recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 5, now: NOW })
      ).resolves.toEqual({ ...EMPTY, failed: 1, hasMore: true })
      expect(log).toHaveBeenCalledWith('[AtomicUnitSourceDiscovery] Source family discovery failed',
        expect.objectContaining({ sourceFamily: 'email_message', reason: 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID' }))
      expect(log.mock.calls[0]?.[1]).not.toHaveProperty('error')
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-secret-value')
    } finally { log.mockRestore() }
  })

  it('keeps examined work inside the aggregate budget when a checkpoint update throws', async () => {
    const sourceId = '22222222-2222-4222-8222-222222222222'
    const first = adapter('email_message', 60_000)
    const second = adapter('email_thread')
    vi.mocked(first.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(first.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId, cursorAt: NOW },
    ])
    vi.mocked(first.dispatch).mockResolvedValue({ status: 'queued', idempotent: false })
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: first.admissionPolicyRevision,
          admission_policy_hash: first.admissionPolicyHash,
        }),
      ],
      failUpdateAt: 1,
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, {
      adapters: [first, second],
    })

    const result = await service.recoverRegistered({ tenantIds: [TENANT_ID], limit: 2, now: NOW })

    expect(result.families.email_message).toMatchObject({
      examined: 1,
      admitted: 1,
      failed: 1,
      hasMore: true,
    })
    expect(second.listTenantIds).toHaveBeenCalled()
    expect(result.examined).toBe(1)
    expect(fixture.updates.at(-1)).toMatchObject({
      coverage_state: 'failed',
      last_error_code: 'SOURCE_DISCOVERY_FAMILY_FAILED',
    })
  })

  it('shares one aggregate budget fairly and flows unused capacity forward', async () => {
    const adapters = [adapter('chat'), adapter('email_message'), adapter('email_thread')]
    const service = new AtomicUnitSourceDiscoveryService(unusableDb(), { adapters })
    const recover = vi.spyOn(service, 'recoverFamily')
    recover
      .mockResolvedValueOnce({ ...EMPTY, examined: 1, admitted: 1 })
      .mockResolvedValueOnce({ ...EMPTY, examined: 0 })
      .mockResolvedValueOnce({ ...EMPTY, examined: 3, failed: 1, hasMore: true })

    const result = await service.recoverRegistered({ tenantIds: null, limit: 6 })

    expect(recover.mock.calls.map(([, input]) => input.limit)).toEqual([2, 3, 5])
    expect(result).toMatchObject({
      examined: 4,
      admitted: 1,
      failed: 1,
      hasMore: true,
    })
    expect(Object.keys(result.families)).toEqual(['chat', 'email_message', 'email_thread'])
  })

  it('never exceeds the single aggregate budget when each family consumes its share', async () => {
    const adapters = [adapter('chat'), adapter('email_message'), adapter('email_thread')]
    const service = new AtomicUnitSourceDiscoveryService(unusableDb(), { adapters })
    const recover = vi
      .spyOn(service, 'recoverFamily')
      .mockImplementation(async (_family, input) => ({
        ...EMPTY,
        examined: input.limit,
        admitted: input.limit,
      }))

    const result = await service.recoverRegistered({ tenantIds: null, limit: 5 })

    expect(result.examined).toBe(5)
    expect(recover.mock.calls.map(([, input]) => input.limit)).toEqual([2, 2, 1])
  })

  it('logs and checkpoints a returned dispatch cause without advancing the cursor', async () => {
    const sourceId = '22222222-2222-4222-8222-222222222222'
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: 'email_message.v1',
          admission_policy_hash: 'a'.repeat(64),
        }),
      ],
    })
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({
      status: 'failed',
      idempotent: false,
      reason: 'EMAIL_MESSAGE_ADMISSION_REQUIREMENT_ENSURE_FAILED',
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(
        service.recoverRegistered({ tenantIds: [TENANT_ID], limit: 5, now: NOW })
      ).resolves.toMatchObject({ examined: 1, failed: 1, hasMore: true })
      expect(fixture.updates).toHaveLength(1)
      expect(fixture.updates[0]).toMatchObject({
        coverage_state: 'failed',
        last_error_code: 'EMAIL_MESSAGE_ADMISSION_REQUIREMENT_ENSURE_FAILED',
        last_error_retryable: true,
        last_scanned_at: NOW,
      })
      expect(fixture.updates[0]).not.toHaveProperty('cursor_completed_at')
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[AtomicUnitSourceDiscovery\] Source dispatch failed$/),
        {
          tenantId: TENANT_ID,
          sourceFamily: 'email_message',
          sourceId,
          reason: 'EMAIL_MESSAGE_ADMISSION_REQUIREMENT_ENSURE_FAILED',
        }
      )
      expect(JSON.stringify(log.mock.calls)).not.toContain('error')
    } finally {
      log.mockRestore()
    }
  })

  it('does not log or persist an arbitrary returned failure message as a reason code', async () => {
    const reason = 'provider payload user@example.test api_key=private-secret-value'
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'failed', idempotent: false, reason })
    const fixture = checkpointDb({ checkpoints: [checkpoint()] })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] }).recoverFamily(
        'email_message',
        { tenantIds: [TENANT_ID], limit: 5, now: NOW }
      )
      expect(fixture.updates.at(-1)).toMatchObject({
        last_error_code: 'SOURCE_DISCOVERY_DISPATCH_FAILED',
      })
      expect(JSON.stringify(fixture.updates)).not.toContain('user@example.test')
      expect(JSON.stringify(fixture.updates)).not.toContain('private-secret-value')
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[AtomicUnitSourceDiscovery\] Source dispatch failed$/),
        expect.objectContaining({ reason: 'SOURCE_DISCOVERY_DISPATCH_FAILED' })
      )
      expect(JSON.stringify(log.mock.calls)).not.toContain('user@example.test')
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-secret-value')
    } finally {
      log.mockRestore()
    }
  })

  it('preserves the known safe legacy chat failure code', async () => {
    const enabled = adapter('chat')
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: CHECKPOINT_ID, cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({
      status: 'failed',
      idempotent: false,
      reason: 'source_not_registered',
    })
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: enabled.admissionPolicyRevision,
          admission_policy_hash: enabled.admissionPolicyHash,
        }),
      ],
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] }).recoverFamily(
        'chat',
        { tenantIds: [TENANT_ID], limit: 5, now: NOW }
      )
      expect(fixture.updates.at(-1)).toMatchObject({ last_error_code: 'SOURCE_NOT_REGISTERED' })
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[AtomicUnitSourceDiscovery\] Source dispatch failed$/),
        expect.objectContaining({ reason: 'SOURCE_NOT_REGISTERED' })
      )
    } finally {
      log.mockRestore()
    }
  })

  it('restarts the consecutive-failure count on every dispatched candidate', async () => {
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: 'email_message.v1',
          admission_policy_hash: 'a'.repeat(64),
        }),
      ],
    })
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    // Two candidates against one unit of capacity, so the window cannot drain and `finishScan`
    // never runs: the only update is the advance.
    vi.mocked(enabled.readCandidates).mockResolvedValue([
      { tenantId: TENANT_ID, sourceId: '22222222-2222-4222-8222-222222222222', cursorAt: NOW },
      { tenantId: TENANT_ID, sourceId: '44444444-4444-4444-8444-444444444444', cursorAt: NOW },
    ])
    vi.mocked(enabled.dispatch).mockResolvedValue({ status: 'skipped', idempotent: false })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await service.recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 1, now: NOW })

    expect(fixture.updates).toHaveLength(1)
    // `retry_count` is what tells a cursor that is stuck from a checkpoint that has merely been
    // alive a long time, and stuck-cursor recovery keys on it. Without this reset it is a lifetime
    // total: the live email_message checkpoint carried 5293 across a drained window.
    expect(fixture.updates[0]).toMatchObject({
      cursor_completed_at: NOW,
      cursor_source_id: '22222222-2222-4222-8222-222222222222',
      retry_count: 0,
    })
  })

  it('restarts the consecutive-failure count when a window drains', async () => {
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: 'email_message.v1',
          admission_policy_hash: 'a'.repeat(64),
        }),
      ],
    })
    const enabled = adapter('email_message', 60_000)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await service.recoverFamily('email_message', { tenantIds: [TENANT_ID], limit: 5, now: NOW })

    expect(fixture.updates).toHaveLength(1)
    expect(fixture.updates[0]).toMatchObject({ retry_count: 0, last_successful_discovery_at: NOW })
  })

  it('writes the exact tenant rule-set identity into a newly created checkpoint', async () => {
    const exactPolicy = policy()
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: exactPolicy.revision,
          admission_policy_hash: exactPolicy.hash,
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await service.recoverFamily('email_message', {
      tenantIds: [TENANT_ID],
      limit: 5,
      now: NOW,
    })

    expect(fixture.inserted[0]).toMatchObject({
      admission_policy_revision: exactPolicy.revision,
      admission_policy_hash: exactPolicy.hash,
    })
  })

  it('restarts a stale policy checkpoint at the exact configured history boundary', async () => {
    const exactPolicy = policy({
      historyStartAt: new Date('2020-01-01T00:00:00.000Z'),
    })
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const current = checkpoint()
    const refreshed = checkpoint({
      admission_policy_revision: exactPolicy.revision,
      admission_policy_hash: exactPolicy.hash,
      scan_floor_at: exactPolicy.historyStartAt!,
    })
    const fixture = checkpointDb({ checkpoints: [current, refreshed] })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await service.recoverFamily('email_message', {
      tenantIds: [TENANT_ID],
      limit: 5,
      now: NOW,
    })

    expect(fixture.updates[0]).toMatchObject({
      admission_policy_revision: exactPolicy.revision,
      admission_policy_hash: exactPolicy.hash,
      scan_floor_at: exactPolicy.historyStartAt,
      cursor_completed_at: null,
      cursor_source_id: null,
      history_start_at: null,
      history_end_at: null,
      coverage_state: 'partial',
      policy_change_kind: 'profile_change',
    })
    expect(enabled.readCandidates).toHaveBeenCalledWith(expect.objectContaining({
      scanFloorAt: exactPolicy.historyStartAt,
    }))
    expect(fixture.updates[1]).toMatchObject({
      scan_floor_at: NOW,
      history_start_at: expect.anything(),
    })
    expect((fixture.updates[1]!.history_end_at as RawBuilder<Date>).toOperationNode())
      .toMatchObject({ sqlFragments: ['CASE WHEN ', ' THEN history_end_at ELSE ', ' END'],
        parameters: [expect.anything(), expect.objectContaining({ value: NOW })] })
  })

  it('keeps an unbounded history policy partial after a drained recent scan', async () => {
    const exactPolicy = policy({ historyStartAt: null, unboundedHistory: true })
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: exactPolicy.revision,
          admission_policy_hash: exactPolicy.hash,
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await service.recoverFamily('email_message', {
      tenantIds: [TENANT_ID],
      limit: 5,
      now: NOW,
    })

    expect(fixture.updates).toHaveLength(1)
    expect(fixture.updates[0]).toMatchObject({
      coverage_state: 'partial',
      history_start_at: expect.anything(),
    })
    expect((fixture.updates[0]!.history_end_at as RawBuilder<Date>).toOperationNode())
      .toMatchObject({ parameters: [expect.anything(), expect.objectContaining({ value: NOW })] })
  })

  it('leaves lifecycle-owned expansion checkpoints untouched until policy scheduling', async () => {
    const exactPolicy = policy({ historyStartAt: new Date('2020-01-01T00:00:00.000Z') })
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const expanding = checkpoint({
      admission_policy_revision: exactPolicy.revision,
      admission_policy_hash: exactPolicy.hash,
      coverage_state: 'coverage_expanding',
      cursor_completed_at: new Date('2026-08-07T09:59:45.000Z'),
      cursor_source_id: '22222222-2222-4222-8222-222222222222',
    })
    const fixture = checkpointDb({ checkpoints: [expanding] })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await expect(
      service.recoverFamily('email_message', {
        tenantIds: [TENANT_ID],
        limit: 5,
        now: NOW,
      })
    ).resolves.toEqual({ ...EMPTY, hasMore: true })

    expect(fixture.updates).toEqual([])
    expect(enabled.readCandidates).not.toHaveBeenCalled()
  })

  it('does not erase a lifecycle-owned generation when policy reading observes a newer identity', async () => {
    const exactPolicy = policy()
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const lifecycleCursor = new Date('2026-08-07T09:59:45.000Z')
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          coverage_state: 'coverage_expanding',
          cursor_completed_at: lifecycleCursor,
          cursor_source_id: '22222222-2222-4222-8222-222222222222',
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await expect(
      service.recoverFamily('email_message', {
        tenantIds: [TENANT_ID],
        limit: 5,
        now: NOW,
      })
    ).resolves.toEqual({ ...EMPTY, hasMore: true })

    expect(fixture.updates).toEqual([])
    expect(enabled.readCandidates).not.toHaveBeenCalled()
  })

  it('atomically rejects a checkpoint reset when the lifecycle wins after the checkpoint read', async () => {
    const exactPolicy = policy()
    const enabled = adapter('email_message')
    enabled.readAdmissionPolicy = vi.fn().mockResolvedValue(exactPolicy)
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    const lifecycleCursor = new Date('2026-08-07T09:59:45.000Z')
    const lifecycleStamped = checkpoint({
      admission_policy_revision: exactPolicy.revision,
      admission_policy_hash: exactPolicy.hash,
      coverage_state: 'coverage_expanding',
      cursor_completed_at: lifecycleCursor,
      cursor_source_id: '22222222-2222-4222-8222-222222222222',
    })
    const fixture = checkpointDb({ checkpoints: [checkpoint(), lifecycleStamped] })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await expect(
      service.recoverFamily('email_message', {
        tenantIds: [TENANT_ID],
        limit: 5,
        now: NOW,
      })
    ).resolves.toEqual({ ...EMPTY, hasMore: true })

    expect(fixture.updateWhereCalls).toContainEqual([
      'coverage_state',
      'not in',
      ['invalidating', 'coverage_expanding', 'stale_reprocess_required'],
    ])
    expect(enabled.readCandidates).not.toHaveBeenCalled()
  })

  it('persists a candidate-read exception and fences writes to the active policy identity', async () => {
    const enabled = adapter('email_message')
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockRejectedValue(new Error('candidate read failed'))
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: enabled.admissionPolicyRevision,
          admission_policy_hash: enabled.admissionPolicyHash,
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await expect(
      service.recoverFamily('email_message', {
        tenantIds: [TENANT_ID],
        limit: 5,
        now: NOW,
      })
    ).resolves.toMatchObject({ failed: 1, hasMore: true })
    expect(fixture.updates.at(-1)).toMatchObject({
      coverage_state: 'failed',
      last_error_code: 'SOURCE_DISCOVERY_FAMILY_FAILED',
    })
    expect(fixture.updateWhereCalls).toContainEqual([
      'admission_policy_revision',
      '=',
      enabled.admissionPolicyRevision,
    ])
    expect(fixture.updateWhereCalls).toContainEqual([
      'admission_policy_hash',
      '=',
      enabled.admissionPolicyHash,
    ])
  })

  it('persists an adapter-owned content-safe family error code without exposing its message', async () => {
    const enabled = adapter('email_attachment')
    vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
    vi.mocked(enabled.readCandidates).mockRejectedValue(
      Object.assign(new Error('provider attachment payload for user@example.test'), {
        code: 'EMAIL_ATTACHMENT_SOURCE_INVALID',
      })
    )
    const fixture = checkpointDb({
      checkpoints: [
        checkpoint({
          admission_policy_revision: enabled.admissionPolicyRevision,
          admission_policy_hash: enabled.admissionPolicyHash,
        }),
      ],
    })
    const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

    await expect(
      service.recoverFamily('email_attachment', {
        tenantIds: [TENANT_ID],
        limit: 5,
        now: NOW,
      })
    ).resolves.toMatchObject({ failed: 1, hasMore: true })
    expect(fixture.updates.at(-1)).toMatchObject({
      coverage_state: 'failed',
      last_error_code: 'EMAIL_ATTACHMENT_SOURCE_INVALID',
    })
    expect(JSON.stringify(fixture.updates)).not.toContain('user@example.test')
  })

  it.each(['23505', `EMAIL_ATTACHMENT_${'A'.repeat(112)}`])(
    'collapses a non-allowlisted family error code %s without exposing its message',
    async (code) => {
      const enabled = adapter('email_attachment')
      vi.mocked(enabled.listTenantIds).mockResolvedValue([TENANT_ID])
      vi.mocked(enabled.readCandidates).mockRejectedValue(
        Object.assign(new Error('provider attachment payload for user@example.test'), { code })
      )
      const fixture = checkpointDb({
        checkpoints: [
          checkpoint({
            admission_policy_revision: enabled.admissionPolicyRevision,
            admission_policy_hash: enabled.admissionPolicyHash,
          }),
        ],
      })
      const service = new AtomicUnitSourceDiscoveryService(fixture.db, { adapters: [enabled] })

      await expect(
        service.recoverFamily('email_attachment', {
          tenantIds: [TENANT_ID],
          limit: 5,
          now: NOW,
        })
      ).resolves.toMatchObject({ failed: 1, hasMore: true })
      expect(fixture.updates.at(-1)).toMatchObject({
        coverage_state: 'failed',
        last_error_code: 'SOURCE_DISCOVERY_FAMILY_FAILED',
      })
      expect(JSON.stringify(fixture.updates)).not.toContain('user@example.test')
    }
  )
})
