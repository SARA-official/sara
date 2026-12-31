/**
 * CanonicalArtifactService unit tests — no database, no network. The Kysely fake mirrors the
 * query surface the service actually uses and enforces the two Train-13 DDL promises the
 * service relies on: the UNIQUE constraints (23505 errors carrying the constraint name the
 * driver reports) and the artifact_output granted-column UPDATE shape (identity columns are
 * not writable by sara_app — V20260928180140:303-304).
 */

import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const renderWake = vi.hoisted(() => ({ latestTick: vi.fn(), enqueue: vi.fn() }))
vi.mock('../heartbeat/healthStore', () => ({
  createHeartbeatHealthStore: () => ({ getLatestTick: renderWake.latestTick }),
}))
vi.mock('../heartbeat/tickJob', () => ({ enqueueHeartbeatDispatchTask: renderWake.enqueue }))

beforeEach(() => {
  renderWake.latestTick.mockReset().mockResolvedValue(null)
  renderWake.enqueue.mockReset().mockResolvedValue({ accepted: true })
})
afterEach(() => { vi.unstubAllEnvs() })

vi.mock('../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => ({}) }))
vi.mock('../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import {
  ARTIFACT_SOURCE_MAX_BYTES,
  CanonicalArtifactService,
  OUTPUT_ROLE_PRIMARY,
  projectArtifactReadCoverage,
  projectArtifactSourceJson,
  SUPPORTED_OUTPUT_FORMATS,
} from './service'
import type { ArtifactAssetBytesReader } from './service'
import type { ArtifactOutputSlot } from './ports'
import type { ArtifactReadCoverage, OutputFormat } from './types'
import { sha256Digest } from './canonicalization'
import { resolveArtifactResultReference } from './resolver'
import {
  loadTaskArtifactRefPresentation,
  TASK_ARTIFACT_REF_SCHEMA,
} from '../services/taskArtifactBridge'
import { PUBLIC_ID_ALPHABET } from './public-id'
import type {
  ArtifactCtx,
  ArtifactDatabase,
  ArtifactDeliveryBinding,
  ArtifactTaskResultRow,
} from './types'
import { ArtifactError } from './types'
import { ArtifactRenderFenceError } from './worker/renderOutbox'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const OTHER_OWNER = '33333333-3333-4333-8333-333333333333'
const AGENT = '44444444-4444-4444-8444-444444444444'
const SESSION = '55555555-5555-4555-8555-555555555555'
const RUN = '66666666-6666-4666-8666-666666666666'
const ASSET_VERSION = '77777777-7777-4777-8777-777777777777'
const MESSAGE_PART = '88888888-8888-4888-8888-888888888888'
const TOOL_CALL = '99999999-9999-4999-8999-999999999999'
const HEX64 = 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12'

const ctx = (overrides: Partial<ArtifactCtx> = {}): ArtifactCtx => ({
  tenant_id: TENANT,
  owner_user_id: OWNER,
  ...overrides,
})

type Row = Record<string, unknown>

interface Filter {
  column: string
  op: string
  value: unknown
}

const UNIQUE_KEYS: Record<string, Array<{ name: string; cols: string[] }>> = {
  artifact_instance: [
    { name: 'artifact_instance_tenant_public_id_unique', cols: ['tenant_id', 'public_id'] },
  ],
  artifact_revision: [
    {
      name: 'artifact_revision_number_unique',
      cols: ['tenant_id', 'artifact_id', 'revision_number'],
    },
  ],
  artifact_output: [
    {
      name: 'artifact_output_revision_slot_unique',
      cols: ['tenant_id', 'revision_id', 'format', 'role'],
    },
  ],
  artifact_render_operation: [
    {
      name: 'artifact_render_operation_tenant_idempotency_unique',
      cols: ['tenant_id', 'idempotency_key'],
    },
  ],
}

/** artifact_output identity columns — not grantable for UPDATE in the Train-13 DDL (K3). */
const OUTPUT_IDENTITY = ['id', 'tenant_id', 'revision_id', 'format', 'role', 'created_at']

function uniqueViolation(constraint: string): Error {
  return Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    {
      code: '23505',
      constraint,
    }
  )
}

class FakeSelect {
  private filters: Filter[] = []
  private descColumn: string | null = null
  private limitCount: number | null = null

  constructor(
    private readonly db: FakeArtifactDb,
    private readonly table: string
  ) {}

  selectAll(): this {
    return this
  }

  select(_columns: string | string[]): this {
    return this
  }

  where(column: string, op: string, value: unknown): this {
    this.filters.push({ column, op, value })
    return this
  }

  forUpdate(): this {
    this.db.locks.push(`${this.table}:for-update`)
    return this
  }

  orderBy(column: string, direction: 'asc' | 'desc' = 'asc'): this {
    if (direction === 'desc') this.descColumn = column
    return this
  }

  limit(count: number): this {
    this.limitCount = count
    return this
  }

  private matched(): Row[] {
    let rows = this.db.tables[this.table].filter((row) =>
      this.filters.every((f) =>
        f.op === '='
          ? row[f.column] === f.value
          : row[f.column] === null || row[f.column] === undefined
      )
    )
    if (this.descColumn) {
      const key = this.descColumn
      rows = [...rows].sort((left, right) => Number(right[key]) - Number(left[key]))
    }
    return this.limitCount === null ? rows : rows.slice(0, this.limitCount)
  }

  async execute(): Promise<Row[]> {
    return this.matched().map((row) => ({ ...row }))
  }

  async executeTakeFirst(): Promise<Row | undefined> {
    const first = this.matched()[0]
    return first ? { ...first } : undefined
  }

  async executeTakeFirstOrThrow(): Promise<Row> {
    const first = await this.executeTakeFirst()
    if (!first) throw new Error(`fake db: no row in ${this.table}`)
    return first
  }
}

class FakeInsert {
  private payload: Row[] = []
  private doNothingOnConflict = false

  constructor(
    private readonly db: FakeArtifactDb,
    private readonly table: string
  ) {}

  values(input: Row | Row[]): this {
    this.payload = Array.isArray(input) ? input : [input]
    return this
  }

  returningAll(): this {
    return this
  }
  returning(_columns: readonly string[]): this {
    return this
  }

  onConflict(
    build: (oc: { columns: (cols: string[]) => { doNothing: () => undefined } }) => unknown
  ): this {
    this.doNothingOnConflict = true
    build({ columns: () => ({ doNothing: () => undefined }) })
    return this
  }

  async execute(): Promise<Row[]> {
    const written: Row[] = []
    for (const row of this.payload) {
      const forced = this.db.pendingFailures.findIndex((failure) => failure.table === this.table)
      if (forced >= 0) {
        const [failure] = this.db.pendingFailures.splice(forced, 1)
        throw uniqueViolation(failure.constraint)
      }
      const duplicate = UNIQUE_KEYS[this.table]?.find(({ cols }) =>
        this.db.tables[this.table].some((existing) =>
          cols.every((col) => existing[col] === row[col])
        )
      )
      if (duplicate) {
        if (this.doNothingOnConflict) continue
        throw uniqueViolation(duplicate.name)
      }
      const stored = { ...row }
      this.db.tables[this.table].push(stored)
      this.db.insertCounts[this.table] = (this.db.insertCounts[this.table] ?? 0) + 1
      written.push(stored)
    }
    return written.map((row) => ({ ...row }))
  }
  async executeTakeFirst(): Promise<Row | undefined> {
    const [first] = await this.execute()
    return first
  }

  async executeTakeFirstOrThrow(): Promise<Row> {
    const [first] = await this.execute()
    if (!first) throw new Error(`fake db: insert into ${this.table} wrote nothing`)
    return first
  }
}

class FakeUpdate {
  private patch: Row = {}
  private filters: Filter[] = []

  constructor(
    private readonly db: FakeArtifactDb,
    private readonly table: string
  ) {}

  set(patch: Row): this {
    if (this.table === 'artifact_output') {
      const touchedIdentity = Object.keys(patch).filter((column) =>
        OUTPUT_IDENTITY.includes(column)
      )
      if (touchedIdentity.length > 0) {
        throw new Error(`fake db: granted-only slot update violated; touched ${touchedIdentity}`)
      }
    }
    this.patch = patch
    return this
  }

  where(column: string, op: string, value: unknown): this {
    this.filters.push({ column, op, value })
    return this
  }

  // Mirrors Kysely: execute() resolves to an array of results, executeTakeFirst() to one.
  async execute(): Promise<Array<{ numUpdatedRows: bigint }>> {
    return [await this.executeTakeFirst()]
  }

  async executeTakeFirst(): Promise<{ numUpdatedRows: bigint }> {
    let updated = 0
    for (const row of this.db.tables[this.table]) {
      if (
        this.filters.every((f) =>
          f.op === '='
            ? row[f.column] === f.value
            : row[f.column] === null || row[f.column] === undefined
        )
      ) {
        Object.assign(row, this.patch)
        updated += 1
      }
    }
    return { numUpdatedRows: BigInt(updated) }
  }
}

class FakeArtifactDb {
  tables: Record<string, Row[]> = {
    artifact_instance: [],
    lagebild_section: [],
    artifact_revision: [],
    artifact_output: [],
    artifact_relation: [],
    artifact_render_operation: [],
    agent_session_run: [],
    agent_session_step: [],
  }
  locks: string[] = []
  insertCounts: Record<string, number> = {}
  pendingFailures: Array<{ table: string; constraint: string }> = []
  transactions = 0

  selectFrom(table: string): FakeSelect {
    return new FakeSelect(this, table)
  }

  insertInto(table: string): FakeInsert {
    return new FakeInsert(this, table)
  }

  updateTable(table: string): FakeUpdate {
    return new FakeUpdate(this, table)
  }

  transaction(): { execute: (cb: (trx: unknown) => Promise<unknown>) => Promise<unknown> } {
    this.transactions += 1
    return { execute: async (cb) => cb(this) }
  }

  asKysely(): Kysely<ArtifactDatabase> {
    return this as unknown as Kysely<ArtifactDatabase>
  }
}

let db: FakeArtifactDb

function newService(
  enabledTypes?: Readonly<
    Partial<Record<'chart' | 'diagram' | 'document' | 'presentation' | 'page', true>>
  >,
  assetBytes?: ArtifactAssetBytesReader
): CanonicalArtifactService {
  return new CanonicalArtifactService(db.asKysely(), enabledTypes, assetBytes)
}

const instanceRow = (): Row => db.tables.artifact_instance[0] as Row
const revisionRows = (): Row[] => db.tables.artifact_revision
const outputRows = (): Row[] => db.tables.artifact_output
const relationRows = (): Row[] => db.tables.artifact_relation

async function expectCode(action: () => Promise<unknown>, code: string): Promise<ArtifactError> {
  let caught: unknown
  try {
    await action()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ArtifactError)
  const artifactError = caught as ArtifactError
  expect(artifactError.code).toBe(code)
  return artifactError
}

function settlementAuthority() {
  const operation = db.tables.artifact_render_operation[0]
  return {
    operation_id: (operation?.id as string) ?? ASSET_VERSION,
    expected_fence: Number(operation?.fence ?? 1),
  }
}

function claimSettlementOperation() {
  const operation = db.tables.artifact_render_operation[0]
  operation.state = 'running'
  operation.fence = '2'
  // PostgreSQL decodes the JSONB builder persisted by createArtifactRenderOperation.
  operation.requested_formats_json = outputRows().map((row) => row.format)
}

const baseCreate = {
  type: 'chart' as const,
  title: 'Umsatz Q3',
  source: { mark: 'bar', values: [1, 2, 3] },
  source_kind: 'agent_created',
  source_schema_version: 1,
}

function readCoverage(): ArtifactReadCoverage {
  return {
    schema: 'sara.artifact-read-coverage.v1',
    status: 'known',
    boundary: {
      tenant_id: TENANT,
      actor_user_id: OWNER,
      session_id: SESSION,
      turn_id: 'authoring-turn',
      run_id: RUN,
      read_step_ids: ['read-step'],
    },
    gaps: [{
      step_id: 'read-step',
      tool: 'search_emails',
      source_scope: { mailbox_id: 'inbox', query: 'Q3' },
      reason_code: 'PROVIDER_UNAVAILABLE',
      reason: 'The mail provider timed out.',
    }],
  }
}

describe('CanonicalArtifactService.createWithFirstRevision', () => {
  beforeEach(() => {
    db = new FakeArtifactDb()
  })

  it('freezes server read coverage independently of authored source identity and technical warnings', async () => {
    const coverage = readCoverage()
    const frozen = structuredClone(coverage)
    const service = newService()
    const receipt = await service.createWithFirstRevision(
      { ...baseCreate, read_coverage: coverage },
      ctx({ causative: { session_id: SESSION, run_id: RUN } })
    )
    coverage.gaps[0].reason = 'A later attempt recovered.'
    expect(receipt.coverage).toEqual(frozen)
    expect(receipt.warnings).toEqual([])
    expect(revisionRows()[0].source_sha256).toBe(sha256Digest(baseCreate.source))
    expect((revisionRows()[0].source_manifest as Row).coverage).toEqual(frozen)
    const resolved = await service.resolve(receipt.artifact_ref, ctx())
    expect(resolved.current_revision.read_coverage).toEqual(frozen)
    expect(resolved.current_revision.source_json).toEqual(baseCreate.source)
  })

  it('rejects model-supplied coverage and snapshots from another execution authority', async () => {
    const service = newService()
    const requestCtx = ctx({ causative: { session_id: SESSION, run_id: RUN } })
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, source: { ...baseCreate.source, coverage: readCoverage() } }, requestCtx),
      'SOURCE_INVALID'
    )
    for (const [field, value] of [
      ['tenant_id', 'other-tenant'], ['actor_user_id', OTHER_OWNER],
      ['session_id', 'other-session'], ['run_id', 'other-run'],
    ]) {
      const coverage = readCoverage()
      if (coverage.boundary) Object.assign(coverage.boundary, { [field]: value })
      await expectCode(
        () => service.createWithFirstRevision({ ...baseCreate, read_coverage: coverage }, requestCtx),
        'SOURCE_INVALID'
      )
    }
    expect(revisionRows()).toEqual([])
  })

  it('replays the original coverage snapshot and still rejects changed or tampered authored content', async () => {
    seedOperationGraph('coverage-replay')
    const frozen = readCoverage()
    ;(revisionRows()[0].source_manifest as Row).coverage = frozen
    const service = newService()
    const input = {
      ...baseCreate,
      outputs: ['svg'] as OutputFormat[],
      idempotency_key: 'coverage-replay',
      request_fingerprint: sha256Digest({ type: baseCreate.type, title: baseCreate.title, source: baseCreate.source, outputs: ['svg'] }),
      read_coverage: { ...readCoverage(), gaps: [] },
    }
    const requestCtx = ctx({ causative: { session_id: SESSION, run_id: RUN } })
    const replay = await service.createWithFirstRevision(input, requestCtx)
    expect(replay.coverage).toEqual(frozen)
    await expectCode(
      () => service.createWithFirstRevision({ ...input, source: { ...baseCreate.source, mark: 'line' } }, requestCtx),
      'IDEMPOTENCY_CONFLICT'
    )
    ;(revisionRows()[0].source_manifest as Row).mark = 'tampered'
    await expectCode(() => service.createWithFirstRevision(input, requestCtx), 'IDEMPOTENCY_CONFLICT')
    expect(revisionRows()).toHaveLength(1)
  })

  it('preserves legacy authored coverage and treats unverified or invalid snapshots as unknown', () => {
    const legacySource = { ...baseCreate.source, coverage: readCoverage() }
    const legacyManifest = { ...legacySource, $digest: sha256Digest(legacySource) }
    expect(projectArtifactSourceJson(legacyManifest)).toEqual(legacySource)
    expect(projectArtifactReadCoverage(legacyManifest)).toMatchObject({
      status: 'unknown', unknown_reason: 'UNVERIFIED_ARTIFACT_READ_COVERAGE',
    })
    const invalidMetadata = {
      ...baseCreate.source, $digest: sha256Digest(baseCreate.source), coverage: { status: 'complete' },
    }
    expect(projectArtifactSourceJson(invalidMetadata)).toEqual(baseCreate.source)
    expect(projectArtifactReadCoverage(invalidMetadata)).toMatchObject({
      status: 'unknown', unknown_reason: 'STORED_ARTIFACT_READ_COVERAGE_INVALID',
    })
  })

  it('projects absent legacy coverage explicitly as unknown on replay', async () => {
    seedOperationGraph('legacy-coverage-replay')
    const receipt = await newService().createWithFirstRevision(
      { ...baseCreate, outputs: ['svg'], idempotency_key: 'legacy-coverage-replay' }, ctx()
    )
    expect(receipt.coverage).toEqual({
      schema: 'sara.artifact-read-coverage.v1', status: 'unknown', boundary: null, gaps: [],
      unknown_reason: 'LEGACY_ARTIFACT_READ_COVERAGE_UNAVAILABLE',
    })
  })

  it('answers a ready receipt and persists instance + revision 1 + pointer, no slots', async () => {
    const service = newService()
    const receipt = await service.createWithFirstRevision(baseCreate, ctx())
    expect(receipt.state).toBe('ready')
    expect(receipt.outputs).toEqual([])
    expect(receipt.operation_ref).toBeNull()
    expect(receipt.warnings).toEqual([])
    expect(receipt.artifact_ref).toMatch(/^art_/)
    for (const char of receipt.artifact_ref.slice(4)) {
      expect(PUBLIC_ID_ALPHABET.includes(char)).toBe(true)
    }
    expect(receipt.artifact_ref).toBe(instanceRow().public_id)
    expect(receipt.revision_ref).toBe(instanceRow().current_revision_id)
    expect(instanceRow().owner_user_id).toBe(OWNER)
    expect(instanceRow().created_by_agent_id).toBeNull()
    expect(revisionRows()[0].revision_number).toBe(1)
    expect(revisionRows()[0].source_sha256).toBe(sha256Digest(baseCreate.source))
    expect((revisionRows()[0].source_manifest as Row)['$digest']).toBe(
      sha256Digest(baseCreate.source)
    )
    expect(outputRows()).toEqual([])
    expect(db.tables.artifact_render_operation).toEqual([])
    expect(db.transactions).toBe(1)
  })

  it('replays an outputless Page create by durable tool-call identity', async () => {
    const stepId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ;(db.tables.agent_session_run as Row[]).push({
      id: RUN,
      session_id: SESSION,
      tenant_id: TENANT,
    })
    ;(db.tables.agent_session_step as Row[]).push({
      id: stepId,
      tenant_id: TENANT,
      run_id: RUN,
    })
    const service = newService({ page: true })
    const source = {
      schema: 'page.v1',
      template: 'custom',
      title: 'Quarterly delivery',
      sections: [{ kind: 'text', text: 'Prepared for review.' }],
    }
    const createInput = {
      type: 'page' as const,
      title: 'Quarterly delivery card',
      source,
      source_kind: 'agent_created' as const,
      source_schema_version: 1,
      outputs: [] as OutputFormat[],
      read_coverage: readCoverage(),
      idempotency_key: `artifact_create:${SESSION}:${RUN}:page-call`,
      request_fingerprint: sha256Digest({
        type: 'page',
        title: 'Quarterly delivery card',
        source,
        outputs: [],
      }),
    }
    const requestCtx = ctx({
      causative: { session_id: SESSION, run_id: RUN, step_id: stepId },
    })

    const first = await service.createWithFirstRevision(createInput, requestCtx)
    const replay = await service.createWithFirstRevision(
      { ...createInput, read_coverage: { ...readCoverage(), gaps: [] } }, requestCtx
    )
    expect(replay).toEqual(first)
    expect(db.insertCounts.artifact_instance).toBe(1)
    expect(revisionRows()).toHaveLength(1)
    expect(outputRows()).toEqual([])
    expect(db.tables.artifact_render_operation).toEqual([])

    await expectCode(
      () =>
        service.createWithFirstRevision(
          {
            ...createInput,
            title: 'Changed delivery card',
            request_fingerprint: sha256Digest({
              type: 'page',
              title: 'Changed delivery card',
              source,
              outputs: [],
            }),
          },
          requestCtx
        ),
      'IDEMPOTENCY_CONFLICT'
    )
    expect(db.insertCounts.artifact_instance).toBe(1)
    expect(revisionRows()).toHaveLength(1)
  })

  it('replays a Page by its chat binding before the causal step is durable', async () => {
    const stepId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    ;(db.tables.agent_session_run as Row[]).push({
      id: RUN,
      session_id: SESSION,
      tenant_id: TENANT,
    })
    const service = newService({ page: true })
    const source = {
      schema: 'page.v1',
      template: 'custom',
      title: 'Quarterly delivery',
      sections: [{ kind: 'text', text: 'Prepared for review.' }],
    }
    const createInput = {
      type: 'page' as const,
      title: 'Quarterly delivery card',
      source,
      source_kind: 'agent_created' as const,
      source_schema_version: 1,
      outputs: [] as OutputFormat[],
      idempotency_key: `artifact_create:${SESSION}:${RUN}:page-chat-call`,
      request_fingerprint: sha256Digest({
        type: 'page',
        title: 'Quarterly delivery card',
        source,
        outputs: [],
      }),
      delivery_binding: {
        message_part_id: MESSAGE_PART,
        causative_tool_call_id: stepId,
      },
    }
    const requestCtx = ctx({
      causative: { session_id: SESSION, run_id: RUN, step_id: stepId },
    })

    const first = await service.createWithFirstRevision(createInput, requestCtx)
    expect(first.warnings).toContainEqual({
      code: 'CAUSAL_STEP_DEFERRED',
      message: expect.any(String),
    })
    const replay = await service.createWithFirstRevision(createInput, requestCtx)
    expect(replay).toEqual(first)
    expect(db.insertCounts.artifact_instance).toBe(1)
    expect(revisionRows()).toHaveLength(1)
    expect(revisionRows()[0]).toMatchObject({ causative_step_id: null })
    expect(relationRows()).toHaveLength(1)
    expect(outputRows()).toEqual([])
    expect(db.tables.artifact_render_operation).toEqual([])
  })

  it('writes queued output slots and a durable worker operation atomically', async () => {
    const service = newService()
    const input = {
      ...baseCreate,
      outputs: ['svg', 'png', 'svg'] as OutputFormat[],
      idempotency_key: 'artifact_create:s:r:tc-1',
    }
    const receipt = await service.createWithFirstRevision(input, ctx({ agent_id: AGENT }))

    expect(receipt.state).toBe('queued')
    expect(receipt.operation_ref).toBe(db.tables.artifact_render_operation[0]!.id)
    expect(receipt.outputs).toHaveLength(2)
    expect(receipt.outputs[0]).toEqual({ format: 'svg', state: 'queued', output_ref: null })
    expect(outputRows()).toHaveLength(2)
    for (const slot of outputRows()) {
      expect(slot.state).toBe('pending')
      expect(slot.role).toBe(OUTPUT_ROLE_PRIMARY)
      expect(slot.revision_id).toBe(revisionRows()[0].id)
      expect(slot.asset_version_id).toBeNull()
    }
    expect(instanceRow().created_by_agent_id).toBe(AGENT)
    expect(db.tables.artifact_render_operation).toHaveLength(1)
    expect(db.tables.artifact_render_operation[0]).toMatchObject({
      tenant_id: TENANT,
      artifact_id: instanceRow().id,
      revision_id: revisionRows()[0].id,
      state: 'queued',
      outbox_state: 'pending',
      idempotency_key: input.idempotency_key,
      created_by_user_id: OWNER,
      created_by_agent_id: AGENT,
    })
  })

  it('wakes the canonical render dispatcher only after commit, without waiting for a minute tick', async () => {
    const tick = {
      worker_id: 'real-background-worker', tick_number: 1792912620,
      started_at: new Date('2026-10-25T07:17:00Z'),
      config: { enabled: true, enabled_lanes: ['artifact.render'] },
    }
    renderWake.latestTick.mockResolvedValue(tick)
    // Producers must not enable their own heartbeat in order to wake its existing dispatcher.
    vi.stubEnv('HEARTBEAT_ENABLED', 'false')
    let commit!: () => void
    let transactionWritten = false
    const committed = new Promise<void>(resolve => { commit = resolve })
    const transaction = vi.spyOn(db, 'transaction').mockReturnValue({
      execute: async cb => {
        const receipt = await cb(db)
        transactionWritten = true
        await committed
        return receipt
      },
    })
    const service = newService()
    const input = { ...baseCreate, outputs: ['svg'] as OutputFormat[], idempotency_key: 'immediate-render' }
    const pending = service.createWithFirstRevision(input, ctx())
    await vi.waitFor(() => expect(transactionWritten).toBe(true))
    expect(renderWake.latestTick).not.toHaveBeenCalled()
    expect(renderWake.enqueue).not.toHaveBeenCalled()
    commit()
    const receipt = await pending
    expect(receipt.operation_ref).toBe(db.tables.artifact_render_operation[0].id)
    expect(renderWake.enqueue).toHaveBeenCalledTimes(1)
    expect(renderWake.enqueue).toHaveBeenCalledWith({
      worker_id: tick.worker_id, tick_number: tick.tick_number,
      tick_started_at: tick.started_at.toISOString(),
      task: 'artifact.render', trigger: 'executor_capacity_refill',
    })
    // A replay does not create another producer/claim; the durable operation already owns it.
    // As with settlement fixtures, emulate PostgreSQL decoding the inserted JSONB expression.
    db.tables.artifact_render_operation[0].requested_formats_json = ['svg']
    await service.createWithFirstRevision(input, ctx())
    expect(renderWake.enqueue).toHaveBeenCalledTimes(1)
    expect(transaction).toHaveBeenCalledTimes(1)
  })

  it.each([null,
    { config: { enabled: false, enabled_lanes: ['artifact.render'] } },
    { config: { enabled: true, enabled_lanes: ['prepared.advance'] } },
  ])('leaves the durable operation for discovery without an enabled real render tick: %j', async tick => {
    renderWake.latestTick.mockResolvedValue(tick)
    await newService().createWithFirstRevision({
      ...baseCreate, outputs: ['svg'], idempotency_key: 'no-render-tick',
    }, ctx())
    expect(db.tables.artifact_render_operation).toHaveLength(1)
    expect(renderWake.enqueue).not.toHaveBeenCalled()
  })

  it.each(['read', 'enqueue'])('keeps a committed render recoverable when its immediate %s fails', async stage => {
    if (stage === 'read') renderWake.latestTick.mockRejectedValue(new Error('scheduler unavailable'))
    else {
      renderWake.latestTick.mockResolvedValue({
        worker_id: 'background', tick_number: 1792912620, started_at: new Date(),
        config: { enabled: true, enabled_lanes: ['artifact.render'] },
      })
      renderWake.enqueue.mockRejectedValue(new Error('queue unavailable'))
    }
    const receipt = await newService().createWithFirstRevision({
      ...baseCreate, outputs: ['svg'], idempotency_key: 'recover-render',
    }, ctx())
    expect(receipt.operation_ref).toBe(db.tables.artifact_render_operation[0].id)
    expect(db.tables.artifact_render_operation[0]).toMatchObject({ state: 'queued', attempt: 0, fence: 1 })
    expect(renderWake.enqueue).toHaveBeenCalledTimes(stage === 'read' ? 0 : 1)
  })

  it('does not wake rendering for outputless artifacts', async () => {
    await newService().createWithFirstRevision(baseCreate, ctx())
    expect(renderWake.latestTick).not.toHaveBeenCalled()
    expect(renderWake.enqueue).not.toHaveBeenCalled()
  })

  it('rejects output-bearing creation without idempotency before writing rows', async () => {
    const service = newService()
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, outputs: ['svg'] }, ctx()),
      'IDEMPOTENCY_CONFLICT'
    )
    expect(db.tables.artifact_instance).toEqual([])
    expect(outputRows()).toEqual([])
    expect(db.tables.artifact_render_operation).toEqual([])
  })

  it('rejects formats a type cannot export and payloads that are not valid sources', async () => {
    const service = newService()
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, outputs: ['pdf'] }, ctx()),
      'OUTPUT_UNSUPPORTED'
    )
    await expectCode(
      () =>
        service.createWithFirstRevision({ ...baseCreate, type: 'page', outputs: ['svg'] }, ctx()),
      'OUTPUT_UNSUPPORTED'
    )
    const cyclic: Row = {}
    cyclic.self = cyclic
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, source: cyclic }, ctx()),
      'SOURCE_INVALID'
    )
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, source: { $digest: HEX64 } }, ctx()),
      'SOURCE_INVALID'
    )
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, source_kind: 'task_created' }, ctx()),
      'SOURCE_INVALID'
    )
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, source_schema_version: 0 }, ctx()),
      'SOURCE_INVALID'
    )
    expect(db.tables.artifact_instance).toEqual([])
  })

  it('fails PAYLOAD_LIMIT with the diagnosis of what exceeded which bound', async () => {
    const service = newService()
    const error = await expectCode(
      () =>
        service.createWithFirstRevision(
          { ...baseCreate, source: { spec: 'x'.repeat(ARTIFACT_SOURCE_MAX_BYTES) } },
          ctx()
        ),
      'PAYLOAD_LIMIT'
    )
    expect(Number(error.details?.actual_bytes)).toBeGreaterThan(ARTIFACT_SOURCE_MAX_BYTES)
    expect(Number(error.details?.limit_bytes)).toBe(ARTIFACT_SOURCE_MAX_BYTES)
  })

  it('answers TYPE_DISABLED from the rollout seam only', async () => {
    const chartsOnly = newService({ chart: true })
    await expectCode(
      () => chartsOnly.createWithFirstRevision({ ...baseCreate, type: 'document' }, ctx()),
      'TYPE_DISABLED'
    )
    await expect(chartsOnly.createWithFirstRevision(baseCreate, ctx())).resolves.toBeDefined()
  })

  it('requires an owner context on every entry point — the agent id is never a fallback', async () => {
    const service = newService()
    const noOwner = ctx({ owner_user_id: null, agent_id: AGENT })
    await expectCode(
      () => service.createWithFirstRevision(baseCreate, noOwner),
      'OWNER_CONTEXT_REQUIRED'
    )
    await expectCode(
      () => service.appendRevision('art_whatever', baseCreate.source, 'agent_created', 1, noOwner),
      'OWNER_CONTEXT_REQUIRED'
    )
    await expectCode(() => service.resolve('art_whatever', noOwner), 'OWNER_CONTEXT_REQUIRED')
    await expectCode(() => service.retire('art_whatever', noOwner), 'OWNER_CONTEXT_REQUIRED')
    await expectCode(
      () => service.loadOutputBytes(ASSET_VERSION, noOwner),
      'OWNER_CONTEXT_REQUIRED'
    )
    await expectCode(
      () =>
        service.sealOutput(
          {
            revision_ref: ASSET_VERSION,
            format: 'svg',
            role: OUTPUT_ROLE_PRIMARY,
            asset_version_id: ASSET_VERSION,
            byte_sha256: HEX64,
            mime: 'image/svg+xml',
            size_bytes: 10,
          },
          noOwner,
          settlementAuthority()
        ),
      'OWNER_CONTEXT_REQUIRED'
    )
    await expectCode(
      () =>
        service.failOutput(
          { revision_ref: ASSET_VERSION, format: 'svg', role: OUTPUT_ROLE_PRIMARY, evidence: {} },
          noOwner,
          settlementAuthority()
        ),
      'OWNER_CONTEXT_REQUIRED'
    )
    expect(db.tables.artifact_instance).toEqual([])
  })

  it('retries public_id collisions up to the bound and surfaces exhaustion as SOURCE_INVALID', async () => {
    const service = newService()
    db.pendingFailures.push(
      { table: 'artifact_instance', constraint: 'artifact_instance_tenant_public_id_unique' },
      { table: 'artifact_instance', constraint: 'artifact_instance_tenant_public_id_unique' }
    )
    const receipt = await service.createWithFirstRevision(baseCreate, ctx())
    expect(receipt.artifact_ref).toMatch(/^art_/)
    expect(db.transactions).toBe(3)

    for (let i = 0; i < 4; i += 1) {
      db.pendingFailures.push({
        table: 'artifact_instance',
        constraint: 'artifact_instance_tenant_public_id_unique',
      })
    }
    await expectCode(
      () => service.createWithFirstRevision({ ...baseCreate, title: 'Erschöpft' }, ctx()),
      'SOURCE_INVALID'
    )
    expect(db.transactions).toBe(7)
  })

  it('replays the stored operation when the idempotency key names an identical persisted request', async () => {
    const seeded = seedOperationGraph('artifact_create:s:r:tc-9')
    const service = newService()
    const receipt = await service.createWithFirstRevision(
      {
        ...baseCreate,
        outputs: ['svg'],
        idempotency_key: 'artifact_create:s:r:tc-9',
        request_fingerprint: sha256Digest({
          type: 'chart',
          title: baseCreate.title,
          source: baseCreate.source,
          outputs: ['svg'],
        }),
      },
      ctx()
    )
    expect(receipt.artifact_ref).toBe(seeded.publicId)
    expect(receipt.operation_ref).toBe(seeded.operationId)
    expect(receipt.state).toBe('queued')
    expect(receipt.outputs[0].output_ref).toBe(seeded.slotId)
    expect(db.insertCounts.artifact_instance).toBe(1)
    expect(db.tables.artifact_revision).toHaveLength(1)
  })

  it('answers IDEMPOTENCY_CONFLICT when the same key hides a different request', async () => {
    seedOperationGraph('artifact_create:s:r:tc-9')
    const service = newService()
    await expectCode(
      () =>
        service.createWithFirstRevision(
          {
            ...baseCreate,
            title: 'Anders benannt',
            outputs: ['svg'],
            idempotency_key: 'artifact_create:s:r:tc-9',
          },
          ctx()
        ),
      'IDEMPOTENCY_CONFLICT'
    )
    await expectCode(
      () =>
        service.createWithFirstRevision(
          {
            ...baseCreate,
            outputs: ['svg'],
            idempotency_key: 'artifact_create:s:r:tc-9',
            request_fingerprint: 'cd'.repeat(32),
          },
          ctx()
        ),
      'IDEMPOTENCY_CONFLICT'
    )
    expect(db.insertCounts.artifact_instance).toBe(1)
  })

  it('persists the delivery-binding relation edge in the creation transaction', async () => {
    const service = newService()
    const binding: ArtifactDeliveryBinding = {
      message_part_id: MESSAGE_PART,
      causative_tool_call_id: TOOL_CALL,
    }
    const receipt = await service.createWithFirstRevision(
      {
        ...baseCreate,
        outputs: ['svg'],
        idempotency_key: 'artifact_create:s:r:tc-3',
        delivery_binding: binding,
      },
      ctx()
    )
    expect(relationRows()).toHaveLength(1)
    expect(relationRows()[0]).toMatchObject({
      tenant_id: TENANT,
      from_kind: 'message_part',
      from_id: MESSAGE_PART,
      to_kind: 'artifact_revision',
      to_id: receipt.revision_ref,
      causative_tool_call_id: TOOL_CALL,
      relation_type: 'attached_to',
    })
  })

  it('drops an incomplete causative triple to NULL with a warning instead of failing the insert', async () => {
    const service = newService()
    const receipt = await service.createWithFirstRevision(
      baseCreate,
      ctx({ causative: { session_id: null, run_id: RUN, step_id: null } })
    )
    expect(receipt.warnings).toHaveLength(1)
    expect(receipt.warnings[0].code).toBe('CAUSAL_PROVENANCE_INCOMPLETE')
    expect(revisionRows()[0].causative_run_id).toBeNull()
    const other = await service.createWithFirstRevision(
      { ...baseCreate, title: 'Drei' },
      ctx({ causative: { session_id: SESSION, run_id: RUN, step_id: null } })
    )
    expect(other.warnings).toEqual([])
    expect(revisionRows()[1]).toMatchObject({
      causative_session_id: SESSION,
      causative_run_id: RUN,
    })
  })

  it('degrades a not-yet-durable causative step to session+run with CAUSAL_STEP_DEFERRED', async () => {
    const service = newService()
    const receipt = await service.createWithFirstRevision(
      baseCreate,
      ctx({
        causative: {
          session_id: SESSION,
          run_id: RUN,
          step_id: '11111111-1111-4111-8111-111111111111',
        },
      })
    )
    expect(receipt.warnings).toContainEqual({
      code: 'CAUSAL_STEP_DEFERRED',
      message: expect.any(String),
    })
    expect(revisionRows()[0]).toMatchObject({
      causative_session_id: SESSION,
      causative_run_id: RUN,
      causative_step_id: null,
    })
  })

  it('keeps the causative step when its row is already durable', async () => {
    const service = newService()
    const stepId = '22222222-2222-4222-8222-222222222222'
    ;(db.tables.agent_session_step as Row[]).push({
      id: stepId,
      tenant_id: TENANT,
      run_id: RUN,
    })
    const receipt = await service.createWithFirstRevision(
      { ...baseCreate, title: 'Mit Step' },
      ctx({ causative: { session_id: SESSION, run_id: RUN, step_id: stepId } })
    )
    expect(receipt.warnings).toEqual([])
    expect(revisionRows()[0]).toMatchObject({ causative_step_id: stepId })
  })
})

/** A complete creation graph as S4 would have left it: instance, revision, queued operation, pending slot. */
function seedOperationGraph(idempotencyKey: string): {
  publicId: string
  operationId: string
  slotId: string
} {
  const now = new Date()
  const digest = sha256Digest(baseCreate.source)
  const publicId = 'art_seededseedeedseedeedaa'
  const operationId = MESSAGE_PART
  const slotId = TOOL_CALL
  db.tables.artifact_instance.push({
    id: ASSET_VERSION,
    tenant_id: TENANT,
    public_id: publicId,
    owner_user_id: OWNER,
    artifact_type: 'chart',
    title: baseCreate.title,
    summary: null,
    current_revision_id: SESSION,
    created_by_agent_id: null,
    deleted_at: null,
    created_at: now,
    updated_at: now,
  })
  db.tables.artifact_revision.push({
    id: SESSION,
    tenant_id: TENANT,
    artifact_id: ASSET_VERSION,
    revision_number: 1,
    source_schema_version: 1,
    source_kind: 'agent_created',
    source_manifest: { ...baseCreate.source, $digest: digest },
    source_sha256: digest,
    profile_pin: null,
    template_pin: null,
    locale: null,
    causative_session_id: null,
    causative_run_id: null,
    causative_step_id: null,
    created_by_user_id: OWNER,
    created_by_agent_id: null,
    created_at: now,
  })
  db.tables.artifact_render_operation.push({
    id: operationId,
    tenant_id: TENANT,
    artifact_id: ASSET_VERSION,
    revision_id: SESSION,
    requested_formats_json: ['svg'],
    state: 'queued',
    fence: '1',
    attempt: 0,
    max_attempts: 3,
    next_attempt_at: now,
    lease_owner: null,
    lease_generation: 0,
    lease_until: null,
    outbox_state: 'pending',
    blocked_reason: null,
    last_error: null,
    idempotency_key: idempotencyKey,
    causative_session_id: null,
    causative_run_id: null,
    causative_step_id: null,
    created_by_user_id: OWNER,
    created_by_agent_id: null,
    created_at: now,
    started_at: null,
    completed_at: null,
    delivered_at: null,
    updated_at: now,
  })
  db.tables.artifact_output.push({
    id: slotId,
    tenant_id: TENANT,
    revision_id: SESSION,
    format: 'svg',
    role: OUTPUT_ROLE_PRIMARY,
    state: 'pending',
    asset_version_id: null,
    byte_sha256: null,
    mime: null,
    size_bytes: null,
    evidence_json: {},
    created_at: now,
    updated_at: now,
  })
  db.insertCounts.artifact_instance = 1
  return { publicId, operationId, slotId }
}

describe('CanonicalArtifactService.appendRevision', () => {
  beforeEach(async () => {
    db = new FakeArtifactDb()
    await newService().createWithFirstRevision(baseCreate, ctx())
  })

  it('reserves max+1 under a FOR UPDATE lock and moves the current pointer', async () => {
    const receipt = await newService().appendRevision(
      instanceRow().public_id as string,
      { mark: 'line' },
      'agent_created',
      1,
      ctx()
    )
    expect(db.locks).toContain('artifact_instance:for-update')
    expect(revisionRows()).toHaveLength(2)
    expect(revisionRows()[0].revision_number).toBe(1)
    expect(revisionRows()[1].revision_number).toBe(2)
    expect(revisionRows()[1].source_sha256).toBe(sha256Digest({ mark: 'line' }))
    expect(instanceRow().current_revision_id).toBe(revisionRows()[1].id)
    expect(receipt.state).toBe('ready')
    expect(receipt.operation_ref).toBeNull()
    expect(receipt.revision_ref).toBe(revisionRows()[1].id)
  })

  it('answers SOURCE_VERSION_CONFLICT on an unmet If-Match expectation', async () => {
    await expectCode(
      () =>
        newService().appendRevision(
          instanceRow().public_id as string,
          { mark: 'line' },
          'agent_created',
          1,
          ctx(),
          {
            expected_revision_ref: HEX64.slice(0, 36),
          }
        ),
      'SOURCE_VERSION_CONFLICT'
    )
    expect(revisionRows()).toHaveLength(1)
  })

  it('writes pending slots for the new revision and keeps operation rows to S4', async () => {
    await newService().appendRevision(
      instanceRow().public_id as string,
      { mark: 'line' },
      'agent_created',
      1,
      ctx(),
      { outputs: ['png'], idempotency_key: 'artifact_create:s:r:tc-append' }
    )
    expect(outputRows()).toHaveLength(1)
    expect(outputRows()[0].revision_id).toBe(revisionRows()[1].id)
    expect(outputRows()[0].state).toBe('pending')
    expect(db.tables.artifact_render_operation).toEqual([])
  })

  it('refuses foreign artifacts and unsupported formats', async () => {
    await expectCode(
      () =>
        newService().appendRevision(
          instanceRow().public_id as string,
          { mark: 'x' },
          'agent_created',
          1,
          ctx({ owner_user_id: OTHER_OWNER })
        ),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () =>
        newService().appendRevision(
          instanceRow().public_id as string,
          { mark: 'x' },
          'agent_created',
          1,
          ctx(),
          {
            outputs: ['pptx'],
          }
        ),
      'OUTPUT_UNSUPPORTED'
    )
  })
})

describe('CanonicalArtifactService.resolve / retire', () => {
  beforeEach(async () => {
    db = new FakeArtifactDb()
    await newService().createWithFirstRevision(
      { ...baseCreate, outputs: ['svg', 'png'], idempotency_key: 'artifact_create:s:r:tc-resolve' },
      ctx()
    )
  })

  it('projects the instance head with the revision uuid as public reference and DB-vocab slots', async () => {
    const view = await newService().resolve(instanceRow().public_id as string, ctx())
    expect(view.public_id).toBe(instanceRow().public_id)
    expect(view.artifact_type).toBe('chart')
    expect(view.current_revision.id).toBe(revisionRows()[0].id)
    expect(view.current_revision.public_id).toBe(revisionRows()[0].id)
    expect(view.current_revision.revision_number).toBe('1')
    expect(view.current_revision.source_json).toEqual({ mark: 'bar', values: [1, 2, 3] })
    const states: string[] = view.current_revision.outputs.map(
      (slot: ArtifactOutputSlot) => slot.state
    )
    expect(states).toEqual(['pending', 'pending'])
    const byUuid = await newService().resolve(instanceRow().id as string, ctx())
    expect(byUuid.public_id).toBe(view.public_id)
  })

  it('keeps a Task result source and output slots pinned to A after append moves the head to B', async () => {
    const service = newService()
    const artifactRef = instanceRow().public_id as string
    const revisionA = revisionRows()[0].id as string
    const slotsA = outputRows().map((slot) => slot.id)
    const row: ArtifactTaskResultRow = {
      id: 'task-result-a',
      tenant_id: TENANT,
      result_type: 'artifact_ref',
      title: 'Pinned result',
      content: null,
      content_json: {
        schema: TASK_ARTIFACT_REF_SCHEMA,
        artifact_ref: artifactRef,
        revision_ref: revisionA,
        required_outputs: ['svg'],
      },
      status: 'draft',
    }
    const revisionB = await service.appendRevision(
      artifactRef,
      { mark: 'line', values: [4, 5, 6] },
      'agent_created',
      1,
      ctx(),
      { outputs: ['png'], idempotency_key: 'artifact_create:s:r:tc-resolve-b' }
    )

    const head = await service.resolve(artifactRef, ctx())
    expect(head.current_revision.id).toBe(revisionB.revision_ref)
    expect(head.current_revision.source_json).toEqual({ mark: 'line', values: [4, 5, 6] })
    const pinned = await resolveArtifactResultReference(row, ctx(), service)
    expect(pinned.current_revision.id).toBe(revisionA)
    expect(pinned.current_revision.source_json).toEqual(baseCreate.source)
    expect(sha256Digest(pinned.current_revision.source_json)).toBe(revisionRows()[0].source_sha256)
    expect(pinned.current_revision.outputs.map((slot) => slot.id)).toEqual(slotsA)
    expect(pinned.current_revision.outputs.map((slot) => slot.id)).not.toEqual(
      head.current_revision.outputs.map((slot) => slot.id)
    )
    expect(await loadTaskArtifactRefPresentation(row, ctx(), service)).toMatchObject({
      availability: 'available',
      revision_ref: revisionA,
      revision_number: '1',
      outputs: expect.arrayContaining([
        { format: 'svg', role: OUTPUT_ROLE_PRIMARY, state: 'pending' },
        { format: 'png', role: OUTPUT_ROLE_PRIMARY, state: 'pending' },
      ]),
    })
    expect(instanceRow().current_revision_id).toBe(revisionB.revision_ref)
  })

  it('refuses inaccessible or invalid pinned revisions without substituting the head', async () => {
    const service = newService()
    const artifactRef = instanceRow().public_id as string
    const revisionA = revisionRows()[0].id as string
    const other = await service.createWithFirstRevision(
      {
        ...baseCreate,
        title: 'Other artifact',
        outputs: ['svg'],
        idempotency_key: 'artifact_create:s:r:tc-resolve-other',
      },
      ctx()
    )

    await expectCode(
      () => service.resolve(artifactRef, ctx({ owner_user_id: null }), ''),
      'OWNER_CONTEXT_REQUIRED'
    )
    for (const scoped of [
      ctx({ owner_user_id: OTHER_OWNER }),
      ctx({ tenant_id: '99999999-9999-4999-9999-999999999999' }),
    ]) {
      await expectCode(
        () => service.resolve(artifactRef, scoped, revisionA),
        'REFERENCE_NOT_ACCESSIBLE'
      )
    }
    for (const revisionRef of ['', '   ', 'latest', ASSET_VERSION, other.revision_ref]) {
      await expectCode(
        () => service.resolve(artifactRef, ctx(), revisionRef),
        'REFERENCE_NOT_ACCESSIBLE'
      )
    }
    await expectCode(
      () => service.resolve('art_missing', ctx(), revisionA),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    instanceRow().current_revision_id = null
    await expectCode(
      () => service.resolve(artifactRef, ctx(), revisionA),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    instanceRow().current_revision_id = revisionA
    await service.retire(artifactRef, ctx())
    await expectCode(
      () => service.resolve(artifactRef, ctx(), revisionA),
      'REFERENCE_NOT_ACCESSIBLE'
    )
  })

  it('is opaque across owners and after the tombstone', async () => {
    await expectCode(
      () =>
        newService().resolve(
          instanceRow().public_id as string,
          ctx({ owner_user_id: OTHER_OWNER })
        ),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await newService().retire(instanceRow().public_id as string, ctx())
    expect(instanceRow().deleted_at).toBeInstanceOf(Date)
    await expectCode(
      () => newService().resolve(instanceRow().public_id as string, ctx()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () => newService().retire(instanceRow().public_id as string, ctx()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
  })

  it('10.78 retire prunes only exact artifact sources from the owner saved Today in the tombstone transaction', async () => {
    const instance=instanceRow(),revision=revisionRows()[0]!
    const instanceRef=`artifact_instance:${instance.id}`,revisionRef=`artifact_revision:${revision.id}`
    const otherRef='artifact_revision:00000000-0000-4000-8000-000000000099'
    const payload={today:{page:{items:[{id:revisionRef,ref:revisionRef,title:'Retired TEST title',section:'prep',source_refs:[instanceRef,revisionRef],sources:[]},
      {id:otherRef,ref:otherRef,title:'Unrelated TEST title',section:'prep',source_refs:[otherRef],sources:[{ref:revisionRef,name:'Retired TEST source'}]}],
      prepared:[{ref:revisionRef,artifact_ref:instance.public_id,title:'Retired TEST title',source_refs:[instanceRef,revisionRef],older:[]}],
      done:[],work:[],atHand:{tasks:{items:[],total:0}},evening:{groups:[],done_count:0}},source_counts:{page:{counts:{prep:2}}}}}
    const row={id:'saved-today',tenant_id:TENANT,user_id:OWNER,section:'today',payload,source_refs:[instanceRef,revisionRef,otherRef],state:'ready',as_of:new Date('2026-11-10T08:00:00Z'),dirty_version:'7',stale_since:null}
    const otherOwner={...structuredClone(row),id:'other-owner',user_id:OTHER_OWNER}
    const otherTenant={...structuredClone(row),id:'other-tenant',tenant_id:'00000000-0000-4000-8000-000000000099'}
    db.tables.lagebild_section=[row,otherOwner,otherTenant]
    const untouched=JSON.stringify([otherOwner,otherTenant]),before=db.transactions
    await newService().retire(instance.public_id as string,ctx())
    expect(instanceRow().deleted_at).toBeInstanceOf(Date);expect(db.transactions).toBe(before+1)
    expect(db.locks).toContain('lagebild_section:for-update')
    expect(JSON.stringify(row.payload)).not.toMatch(/Retired TEST title|Retired TEST source/)
    expect((row.payload as typeof payload).today.page.items).toHaveLength(1)
    expect((row.payload as typeof payload).today.page.items[0]!.title).toBe('Unrelated TEST title')
    expect((row.payload as typeof payload).today.page.prepared).toEqual([])
    expect((row.payload as typeof payload).today.source_counts.page.counts.prep).toBe(1)
    expect(row.source_refs).toEqual([otherRef]);expect(row.state).toBe('ready')
    expect(row.as_of.toISOString()).toBe('2026-11-10T08:00:00.000Z')
    expect(JSON.stringify([otherOwner,otherTenant])).toBe(untouched)
  })

  it('10.78 retire rolls back the tombstone if saved Today pruning cannot persist',async()=>{
    const instance=instanceRow(),revision=revisionRows()[0]!,ref=`artifact_instance:${instance.id}`
    const row={id:'saved-today',tenant_id:TENANT,user_id:OWNER,section:'today',payload:{today:{page:{items:[{ref:`artifact_revision:${revision.id}`,title:'TEST rollback',source_refs:[ref]}]}}},source_refs:[ref]}
    db.tables.lagebild_section=[row]
    const snapshot=structuredClone(db.tables),update=db.updateTable.bind(db)
    vi.spyOn(db,'updateTable').mockImplementation(table=>{if(table==='lagebild_section')throw Error('TEST cache write refused');return update(table)})
    vi.spyOn(db,'transaction').mockImplementation(()=>({execute:async cb=>{try{return await cb(db)}catch(error){db.tables=structuredClone(snapshot);throw error}}}))
    await expect(newService().retire(instance.public_id as string,ctx())).rejects.toThrow('TEST cache write refused')
    expect(instanceRow().deleted_at).toBeNull();expect(db.tables.lagebild_section).toEqual(snapshot.lagebild_section)
    vi.restoreAllMocks()
  })

  it('hides a Page public ref from a different tenant', async () => {
    const receipt = await newService().createWithFirstRevision(
      {
        ...baseCreate,
        type: 'page',
        title: 'Private test Page',
        source: {
          schema: 'page.v1',
          template: 'custom',
          title: 'Private test Page',
          sections: [{ kind: 'text', text: 'owner-only' }],
        },
      },
      ctx()
    )

    await expectCode(
      () =>
        newService().resolve(
          receipt.artifact_ref,
          ctx({ tenant_id: '99999999-9999-4999-9999-999999999999' })
        ),
      'REFERENCE_NOT_ACCESSIBLE'
    )
  })
})

describe('CanonicalArtifactService seal side', () => {
  let revisionRef: string

  beforeEach(async () => {
    db = new FakeArtifactDb()
    const receipt = await newService().createWithFirstRevision(
      { ...baseCreate, outputs: ['svg', 'png'], idempotency_key: 'artifact_create:s:r:tc-seal' },
      ctx()
    )
    revisionRef = receipt.revision_ref
    claimSettlementOperation()
  })

  const readyInput = (
    over: {
      revision_ref?: string
      format?: OutputFormat
      role?: string
      asset_version_id?: string
      byte_sha256?: string
      mime?: string
      size_bytes?: number
    } = {}
  ) => ({
    revision_ref: over.revision_ref ?? revisionRef,
    format: over.format ?? ('svg' as const),
    role: over.role ?? OUTPUT_ROLE_PRIMARY,
    asset_version_id: over.asset_version_id ?? ASSET_VERSION,
    byte_sha256: over.byte_sha256 ?? HEX64,
    mime: over.mime ?? 'image/svg+xml',
    size_bytes: over.size_bytes ?? 4096,
  })

  it.each(['queued', 'cancelled', 'failed', 'succeeded'])(
    'refuses both ready and failed settlement when the operation is %s',
    async (state) => {
      const operation = db.tables.artifact_render_operation[0]
      operation.state = state
      const authority = {
        operation_id: operation.id as string,
        expected_fence: Number(operation.fence),
      }
      const before = structuredClone(outputRows())
      await expect(newService().sealOutput(readyInput(), ctx(), authority)).rejects.toBeInstanceOf(
        ArtifactRenderFenceError
      )
      await expect(
        newService().failOutput(
          {
            revision_ref: revisionRef,
            format: 'svg',
            role: OUTPUT_ROLE_PRIMARY,
            evidence: { code: 'old worker' },
          },
          ctx(),
          authority
        )
      ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
      expect(outputRows()).toEqual(before)
    }
  )

  it('preserves a newer claimant ready slot against both stale seal and stale failure', async () => {
    const operation = db.tables.artifact_render_operation[0]
    operation.state = 'running'
    operation.fence = '3'
    const current = { operation_id: operation.id as string, expected_fence: 3 }
    const stale = { ...current, expected_fence: 2 }
    await newService().sealOutput(readyInput(), ctx(), current)
    const before = structuredClone(outputRows())
    await expect(
      newService().sealOutput(readyInput({ byte_sha256: 'cd'.repeat(32) }), ctx(), stale)
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    await expect(
      newService().failOutput(
        {
          revision_ref: revisionRef,
          format: 'svg',
          role: OUTPUT_ROLE_PRIMARY,
          evidence: { code: 'old failure' },
        },
        ctx(),
        stale
      )
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    expect(outputRows()).toEqual(before)
  })

  it('refuses settlement without mandatory operation authority', async () => {
    const before = structuredClone(outputRows())
    await expect(
      newService().sealOutput(readyInput(), ctx(), undefined as never)
    ).rejects.toBeInstanceOf(ArtifactRenderFenceError)
    expect(outputRows()).toEqual(before)
  })

  it('seals ready atomically through the granted columns and re-binds the SAME row on a byte swap', async () => {
    const service = newService()
    const slot = await service.sealOutput(readyInput(), ctx(), settlementAuthority())
    expect(slot).toMatchObject({ state: 'ready', mime: 'image/svg+xml', size_bytes: 4096 })
    const stored = outputRows().find((row) => row.format === 'svg') as Row
    expect(stored.state).toBe('ready')
    expect(stored.asset_version_id).toBe(ASSET_VERSION)
    expect(stored.evidence_json).toEqual({})

    const rebind = await service.sealOutput(
      readyInput({ byte_sha256: 'cd'.repeat(32) }),
      ctx(),
      settlementAuthority()
    )
    expect(rebind.id).toBe(slot.id)
    expect(outputRows()).toHaveLength(2)
    expect((outputRows().find((row) => row.format === 'svg') as Row).byte_sha256).toBe(
      'cd'.repeat(32)
    )
  })
  it('settles only the exact tenant, owner, revision, and output-slot binding', async () => {
    const service = newService()
    const exact = readyInput()
    await expectCode(
      () =>
        service.sealOutput(
          exact,
          ctx({ tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
          settlementAuthority()
        ),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () => service.sealOutput(exact, ctx({ owner_user_id: OTHER_OWNER }), settlementAuthority()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () =>
        service.sealOutput(
          readyInput({ revision_ref: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
          ctx(),
          settlementAuthority()
        ),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () => service.sealOutput(readyInput({ role: 'thumbnail' }), ctx(), settlementAuthority()),
      'REFERENCE_NOT_ACCESSIBLE'
    )

    const exactSlotId = outputRows().find((row) => row.format === 'svg')?.id
    expect((outputRows().find((row) => row.format === 'svg') as Row).state).toBe('pending')
    const settled = await service.sealOutput(exact, ctx(), settlementAuthority())
    expect(settled).toMatchObject({ format: 'svg', role: OUTPUT_ROLE_PRIMARY, state: 'ready' })
    expect(settled.id).toBe(exactSlotId)
  })

  it('fails closed on half bindings, foreign slots and formats the type cannot export', async () => {
    const service = newService()
    await expectCode(
      () => service.sealOutput(readyInput({ byte_sha256: 'nothex' }), ctx(), settlementAuthority()),
      'SOURCE_INVALID'
    )
    await expectCode(
      () => service.sealOutput(readyInput({ size_bytes: 0 }), ctx(), settlementAuthority()),
      'SOURCE_INVALID'
    )
    await expectCode(
      () => service.sealOutput(readyInput({ role: 'thumbnail' }), ctx(), settlementAuthority()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    await expectCode(
      () => service.sealOutput(readyInput({ format: 'pdf' }), ctx(), settlementAuthority()),
      'OUTPUT_UNSUPPORTED'
    )
    const svg = outputRows().find((row) => row.format === 'svg') as Row
    expect(svg.state).toBe('pending')
  })

  it('keeps every byte column NULL on failOutput and stores the diagnosis in evidence_json only', async () => {
    const slot = await newService().failOutput(
      {
        revision_ref: revisionRef,
        format: 'svg',
        role: OUTPUT_ROLE_PRIMARY,
        evidence: { code: 'RENDER_FAILED', message: 'renderer exited 137' },
      },
      ctx(),
      settlementAuthority()
    )
    expect(slot.state).toBe('failed')
    const stored = outputRows().find((row) => row.format === 'svg') as Row
    expect(stored).toMatchObject({
      state: 'failed',
      asset_version_id: null,
      byte_sha256: null,
      mime: null,
      size_bytes: null,
    })
    expect(stored.evidence_json).toEqual({ code: 'RENDER_FAILED', message: 'renderer exited 137' })
    await expectCode(
      () =>
        newService().failOutput(
          {
            revision_ref: revisionRef,
            format: 'png',
            role: OUTPUT_ROLE_PRIMARY,
            evidence: ['array'] as unknown as Record<string, unknown>,
          },
          ctx(),
          settlementAuthority()
        ),
      'SOURCE_INVALID'
    )
  })
})

describe('CanonicalArtifactService.loadOutputBytes', () => {
  let outputRef: string

  const reader = (checksum: string | null): ArtifactAssetBytesReader =>
    vi.fn(async () => ({ bytes: Buffer.from('<svg/>'), checksum }))

  beforeEach(async () => {
    db = new FakeArtifactDb()
    const receipt = await newService().createWithFirstRevision(
      { ...baseCreate, outputs: ['svg'], idempotency_key: 'artifact_create:s:r:tc-bytes' },
      ctx()
    )
    outputRef = outputRows()[0].id as string
    claimSettlementOperation()
    await newService().sealOutput(
      {
        revision_ref: receipt.revision_ref,
        format: 'svg',
        role: OUTPUT_ROLE_PRIMARY,
        asset_version_id: ASSET_VERSION,
        byte_sha256: HEX64,
        mime: 'image/svg+xml',
        size_bytes: 6,
      },
      ctx(),
      settlementAuthority()
    )
  })

  it('streams the verified bytes of a sealed slot in the owner scope', async () => {
    const assetBytes = reader(HEX64)
    const loaded = await newService(undefined, assetBytes).loadOutputBytes(outputRef, ctx())
    expect(loaded.bytes.toString()).toBe('<svg/>')
    expect(loaded.mime).toBe('image/svg+xml')
    expect(loaded.size_bytes).toBe(6)
    expect(assetBytes).toHaveBeenCalledTimes(1)
    expect(assetBytes).toHaveBeenCalledWith({
      tenantId: TENANT,
      assetVersionId: ASSET_VERSION,
    })
  })

  it.each([
    ['another owner in the same tenant', { owner_user_id: OTHER_OWNER }],
    ['another tenant', { tenant_id: '99999999-9999-4999-9999-999999999999' }],
  ])('refuses a ready output slot for %s before reading asset bytes', async (_, scope) => {
    const assetBytes = reader(HEX64)
    expect(outputRows()[0]).toMatchObject({ id: outputRef, state: 'ready' })

    await expectCode(
      () => newService(undefined, assetBytes).loadOutputBytes(outputRef, ctx(scope)),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    expect(assetBytes).not.toHaveBeenCalled()
  })

  it('revokes a ready output slot after its artifact is tombstoned before reading asset bytes', async () => {
    const assetBytes = reader(HEX64)
    const service = newService(undefined, assetBytes)
    await service.retire(instanceRow().public_id as string, ctx())
    expect(instanceRow().deleted_at).toBeInstanceOf(Date)
    expect(outputRows()[0]).toMatchObject({ id: outputRef, state: 'ready' })

    await expectCode(() => service.loadOutputBytes(outputRef, ctx()), 'REFERENCE_NOT_ACCESSIBLE')
    expect(assetBytes).not.toHaveBeenCalled()
  })

  it('normalizes a prefixed checksum but refuses any mismatch', async () => {
    const prefixed = await newService(undefined, reader(`sha256:${HEX64}`)).loadOutputBytes(
      outputRef,
      ctx()
    )
    expect(prefixed.bytes.toString()).toBe('<svg/>')
    await expectCode(
      () => newService(undefined, reader('ff'.repeat(32))).loadOutputBytes(outputRef, ctx()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
  })

  it('refuses pending slots and non-slot references', async () => {
    await newService().failOutput(
      {
        revision_ref: revisionRows()[0].id as string,
        format: 'svg',
        role: OUTPUT_ROLE_PRIMARY,
        evidence: { code: 'X' },
      },
      ctx(),
      settlementAuthority()
    )
    await expectCode(
      () => newService(undefined, reader(HEX64)).loadOutputBytes(outputRef, ctx()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
    const foreign = await newService().createWithFirstRevision(
      baseCreate,
      ctx({ owner_user_id: OTHER_OWNER })
    )
    await expectCode(
      () => newService(undefined, reader(HEX64)).loadOutputBytes(foreign.artifact_ref, ctx()),
      'REFERENCE_NOT_ACCESSIBLE'
    )
  })
})

describe('SUPPORTED_OUTPUT_FORMATS', () => {
  it('is exactly the ppw-103 §2 table', () => {
    expect(SUPPORTED_OUTPUT_FORMATS).toEqual({
      chart: ['svg', 'png'],
      diagram: ['svg', 'png'],
      document: ['pdf', 'docx'],
      presentation: ['pdf', 'pptx'],
      page: [],
    })
  })
})


describe('settled result creator origin', () => {
  it.each(['acceptance', 'lane_test', undefined])('uses only the persisted creator run, including later settlement (%s)', async origin => {
    const f = new FakeArtifactDb()
    f.tables.agent_session_run.push(
      { id: RUN, tenant_id: TENANT, tool_scope_snapshot_json: { origin } },
      { id: SESSION, tenant_id: TENANT, tool_scope_snapshot_json: { origin: 'lane_test' } },
      { id: RUN, tenant_id: OTHER_OWNER, tool_scope_snapshot_json: { origin: 'lane_test' } },
    )
    const { notificationService } = await import('../services/NotificationService')
    const notify = vi.spyOn(notificationService, 'notifyResultReady').mockResolvedValue(undefined)
    const service = new CanonicalArtifactService(f.asKysely())
    vi.spyOn(service as any, 'selectRevisionSlots').mockResolvedValue([{ role: OUTPUT_ROLE_PRIMARY, format: 'pdf', state: 'ready' }])
    try {
      await (service as any).notifySettledResult(
        ctx({ causative: { run_id: SESSION } }), OWNER,
        { title: 'Ergebnis', summary: null, public_id: 'document-ref', artifact_type: 'document' },
        { id: RUN, causative_run_id: RUN }, ['pdf'],
      )
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, userId: OWNER, origin }))
    } finally { vi.restoreAllMocks() }
  })

  it('does not relabel a failed creator lookup as a normal Owner result or fail the committed output', async () => {
    const f = new FakeArtifactDb()
    const { notificationService } = await import('../services/NotificationService')
    const notify = vi.spyOn(notificationService, 'notifyResultReady').mockResolvedValue(undefined)
    const service = new CanonicalArtifactService(f.asKysely())
    vi.spyOn(service as any, 'selectRevisionSlots').mockResolvedValue([{ role: OUTPUT_ROLE_PRIMARY, format: 'pdf', state: 'ready' }])
    vi.spyOn(f, 'selectFrom').mockImplementation(() => { throw new Error('lookup unavailable') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect((service as any).notifySettledResult(ctx(), OWNER,
        { title: 'Ergebnis', public_id: 'document-ref', artifact_type: 'document' },
        { id: RUN, causative_run_id: RUN }, ['pdf'])).resolves.toBeUndefined()
      expect(notify).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally { vi.restoreAllMocks() }
  })
})
