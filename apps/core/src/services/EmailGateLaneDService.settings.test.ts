/**
 * Lane D — configuration, hashing and reporting surface.
 *
 * Scope of this file: `getDefaultSettings`, `normalizeSettings`, `getEffectiveSettings`,
 * `getConfigVersion`, `getConfigHash`, `listActiveAgents`, and the reporting methods
 * (`mapListItems`, `getMetrics`, `getMetricDrilldown`, `getRuntime`).
 *
 * `buildDecision` (guard order, scoring, takeover formula) is covered in
 * `EmailGateLaneDService.test.ts` and is deliberately not touched here.
 *
 * These tests describe the behaviour of the code as measured on 2026-08-09. Where the measured
 * behaviour contradicts the spec (`docs/email-inbound/specs/agents/business-decide.md`) or plain
 * sense, the test is written against the *required* behaviour and marked `it.fails` with a comment
 * naming the violation, so that a fix flips it green instead of breaking a locked-in bug.
 */
import { createHash } from 'crypto'
import type { Kysely, Selectable } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
import type { HeartbeatTickHealthRecord, StuckLeaseCounts } from '../heartbeat/healthStore'
import type { EmailGateMailboxOption, EmailGateScopeSettings } from './EmailGateScopeService'
import type { QueueDepthMetrics } from './HeartbeatQueueMetricsService'

type EmailMessageRow = Selectable<Database['email_message']>

const mocks = vi.hoisted(() => {
  const defaultScope: EmailGateScopeSettings = {
    window: '180d',
    max_emails: 250,
    provider: 'all',
    mailbox_id: 'all',
    direction: 'inbound',
    spam_state: 'done',
    only_stale: false,
  }

  return {
    getScope: vi.fn(
      async (_input: { tenantId: string; userId: string }): Promise<EmailGateScopeSettings> =>
        defaultScope
    ),
    getScopedMessages: vi.fn(
      async (_input: {
        tenantId: string
        userId: string
        scope: EmailGateScopeSettings
      }): Promise<EmailMessageRow[]> => []
    ),
    listMailboxes: vi.fn(
      async (_input: {
        tenantId: string
        userId: string
        provider?: EmailGateScopeSettings['provider']
      }): Promise<EmailGateMailboxOption[]> => []
    ),
    getScopeSince: vi.fn((_scope: EmailGateScopeSettings): Date | null => null),
    getRuntimeEnvironment: vi.fn((): RuntimeEnvironment => 'production'),
    getLatestTick: vi.fn(async (): Promise<HeartbeatTickHealthRecord | null> => null),
    getStuckLeaseCounts: vi.fn(
      async (): Promise<StuckLeaseCounts> => ({
        connector_fetch: 0,
        email_spam_scan: 0,
        email_gate: 0,
        email_enrich: 0,
        feed_materialize: 0,
        activity_aggregate: 0,
      })
    ),
    getQueueDepthMetrics: vi.fn(async (): Promise<QueueDepthMetrics[]> => []),
  }
})

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

vi.mock('../config/env', () => ({
  env: { HEARTBEAT_ENABLED: true },
}))

vi.mock('../config/runtimeEnvironment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/runtimeEnvironment')>()),
  getCapturedRuntimeEnvironment: mocks.getRuntimeEnvironment,
}))

vi.mock('./EmailGateScopeService', () => ({
  emailGateScopeService: {
    getScope: mocks.getScope,
    getScopedMessages: mocks.getScopedMessages,
    listMailboxes: mocks.listMailboxes,
    getScopeSince: mocks.getScopeSince,
  },
}))

vi.mock('./HeartbeatQueueMetricsService', () => ({
  createHeartbeatQueueMetricsService: () => ({
    getQueueDepthMetrics: mocks.getQueueDepthMetrics,
  }),
}))

vi.mock('../heartbeat/healthStore', () => ({
  HeartbeatHealthStore: class {
    getLatestTick = mocks.getLatestTick
    getStuckLeaseCounts = mocks.getStuckLeaseCounts
  },
}))

import {
  EmailGateLaneDService,
  type EmailGateLaneDItem,
  type EmailGateLaneDSettings,
} from './EmailGateLaneDService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'

/** Measured from the code on 2026-08-09. Asserted as literals on purpose. */
const SHIPPED_DEFAULTS: EmailGateLaneDSettings = {
  enabled: true,
  preview_limit: 100,
  lane_a_relevance_weight: 0.35,
  lane_a_trust_weight: 0.12,
  lane_b_semantic_weight: 0.43,
  relationship_weight: 0.25,
  sent_volume_weight: 0.08,
  thread_reciprocity_weight: 0.12,
  exclusion_penalty_weight: 0.2,
  lane_a_drop_blocks: true,
  lane_a_quarantine_blocks: true,
  sent_reference_window: '90d',
  sent_reference_max_emails: 500,
  sent_reference_mailbox_mode: 'scope',
  sent_reference_mailbox_id: null,
  ai_takeover_enabled: true,
  ai_takeover_min_confidence: 0.68,
}

/** Every field differs from the shipped default. Drives the "field changes the hash" sweep. */
const MUTATED_SETTINGS: EmailGateLaneDSettings = {
  enabled: false,
  preview_limit: 250,
  lane_a_relevance_weight: 0.5,
  lane_a_trust_weight: 0.2,
  lane_b_semantic_weight: 0.6,
  relationship_weight: 0.3,
  sent_volume_weight: 0.15,
  thread_reciprocity_weight: 0.2,
  exclusion_penalty_weight: 0.3,
  lane_a_drop_blocks: false,
  lane_a_quarantine_blocks: false,
  sent_reference_window: '30d',
  sent_reference_max_emails: 250,
  sent_reference_mailbox_mode: 'selected',
  sent_reference_mailbox_id: 'mailbox-42',
  ai_takeover_enabled: false,
  ai_takeover_min_confidence: 0.5,
}

const NUMERIC_FIELDS: Array<{
  field: keyof EmailGateLaneDSettings
  min: number
  max: number
}> = [
  { field: 'preview_limit', min: 10, max: 500 },
  { field: 'lane_a_relevance_weight', min: 0, max: 2 },
  { field: 'lane_a_trust_weight', min: 0, max: 2 },
  { field: 'lane_b_semantic_weight', min: 0, max: 2 },
  { field: 'relationship_weight', min: 0, max: 2 },
  { field: 'sent_volume_weight', min: 0, max: 1 },
  { field: 'thread_reciprocity_weight', min: 0, max: 1 },
  { field: 'exclusion_penalty_weight', min: 0, max: 1 },
  { field: 'ai_takeover_min_confidence', min: 0, max: 1 },
]

const BOOLEAN_FIELDS: Array<keyof EmailGateLaneDSettings> = [
  'enabled',
  'lane_a_drop_blocks',
  'lane_a_quarantine_blocks',
  'ai_takeover_enabled',
]

function numericField(settings: EmailGateLaneDSettings, field: keyof EmailGateLaneDSettings) {
  return settings[field] as number
}

function booleanField(settings: EmailGateLaneDSettings, field: keyof EmailGateLaneDSettings) {
  return settings[field] as boolean
}

function scopeSettings(overrides: Partial<EmailGateScopeSettings> = {}): EmailGateScopeSettings {
  return {
    window: '180d',
    max_emails: 250,
    provider: 'all',
    mailbox_id: 'all',
    direction: 'inbound',
    spam_state: 'done',
    only_stale: false,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Fake database: records every query and dispatches on table + where columns.
// Anything it does not explicitly know about throws loudly, so a test can never
// pass because an unimplemented query quietly returned zero rows.
// ---------------------------------------------------------------------------

interface FakeWhere {
  column: string
  op: string
  value: unknown
}

interface FakeQuery {
  table: string
  columns: string[] | null
  wheres: FakeWhere[]
  orderBy: Array<{ column: string; direction: string | null }>
  limit: number | null
}

interface MessageInput {
  id: string
  subject?: string | null
  received_at?: Date | null
  from_addr?: unknown
  source_provider?: string | null
  spam_state?: string
}

interface LaneARowInput {
  email_id: string
  gate_decision?: string | null
}

interface LaneBRowInput {
  email_id: string
  route_decision?: string | null
}

interface LaneDRowInput {
  email_id: string
  decision_status?: string | null
  urgency_band?: string | null
  importance_band?: string | null
  takeover_status?: string | null
  final_hat_id?: string | null
  metadata_json?: Record<string, unknown> | null
  config_hash?: string
}

interface AgentRowInput {
  id: string
  name: string
  display_name: string | null
  agent_key: string
  status: string
  hat_id: string | null
}

interface PipelineRunInput {
  id: string
  lane: string
  status: string
  object_id: string | null
  last_started_at: Date | null
  last_finished_at: Date | null
  last_error_code: string | null
  last_error_message: string | null
}

interface FakeData {
  storedSettings?: unknown
  agents?: AgentRowInput[]
  laneA?: LaneARowInput[]
  laneB?: LaneBRowInput[]
  laneD?: LaneDRowInput[]
  pipelineRuns?: PipelineRunInput[]
  counts?: Record<string, number>
}

function message(input: MessageInput): EmailMessageRow {
  return {
    id: input.id,
    subject: input.subject === undefined ? `Subject ${input.id}` : input.subject,
    received_at:
      input.received_at === undefined ? new Date('2026-08-01T10:00:00.000Z') : input.received_at,
    from_addr:
      input.from_addr === undefined ? { email: `${input.id}@example.test` } : input.from_addr,
    source_provider: input.source_provider === undefined ? 'google' : input.source_provider,
    spam_state: input.spam_state === undefined ? 'done' : input.spam_state,
  } as unknown as EmailMessageRow
}

function whereValue(query: FakeQuery, column: string): unknown {
  const found = query.wheres.find((clause) => clause.column === column)
  return found ? found.value : undefined
}

function hasWhere(query: FakeQuery, column: string): boolean {
  return query.wheres.some((clause) => clause.column === column)
}

function filterByEmailIds<T extends { email_id: string }>(rows: T[], ids: unknown): T[] {
  const list = Array.isArray(ids) ? ids.map(String) : []
  return rows.filter((row) => list.includes(row.email_id))
}

function countFor(data: FakeData, key: string): unknown[] {
  if (!data.counts) return []
  if (!(key in data.counts)) {
    throw new Error(`fake db: no count fixture for "${key}"`)
  }
  return [{ count: data.counts[key] }]
}

function createFakeDb(data: FakeData) {
  const queries: FakeQuery[] = []

  const handle = (query: FakeQuery): unknown[] => {
    if (whereValue(query, 'tenant_id') !== TENANT_ID) {
      throw new Error(`fake db: query on "${query.table}" is not scoped to the tenant`)
    }

    switch (query.table) {
      case 'user_settings':
        return data.storedSettings === undefined ? [] : [{ value: data.storedSettings }]
      case 'agent':
        return data.agents ?? []
      case 'pipeline_run':
        return data.pipelineRuns ?? []
      case 'email_qualification':
        return hasWhere(query, 'email_id')
          ? filterByEmailIds(data.laneA ?? [], whereValue(query, 'email_id'))
          : countFor(data, 'email_qualification')
      case 'email_semantic':
        return hasWhere(query, 'email_id')
          ? filterByEmailIds(data.laneB ?? [], whereValue(query, 'email_id'))
          : countFor(data, `email_semantic:${String(whereValue(query, 'semantic_status'))}`)
      case 'email_lane_d_result':
        return hasWhere(query, 'email_id')
          ? filterByEmailIds(data.laneD ?? [], whereValue(query, 'email_id'))
          : countFor(data, `email_lane_d_result:${String(whereValue(query, 'decision_status'))}`)
      case 'email_message':
        if (hasWhere(query, 'gate_state')) {
          return countFor(data, `email_message:${String(whereValue(query, 'gate_state'))}`)
        }
        throw new Error('fake db: unexpected email_message query')
      default:
        throw new Error(`fake db: unhandled query ${JSON.stringify(query)}`)
    }
  }

  const db = {
    selectFrom(table: string) {
      const query: FakeQuery = { table, columns: null, wheres: [], orderBy: [], limit: null }
      queries.push(query)
      const builder = {
        select(selection: unknown) {
          if (Array.isArray(selection)) query.columns = selection.map(String)
          return builder
        },
        selectAll() {
          return builder
        },
        where(column: unknown, op?: unknown, value?: unknown) {
          query.wheres.push({ column: String(column), op: String(op ?? ''), value })
          return builder
        },
        orderBy(column: unknown, direction?: unknown) {
          query.orderBy.push({
            column: String(column),
            direction: direction === undefined ? null : String(direction),
          })
          return builder
        },
        limit(count: number) {
          query.limit = count
          return builder
        },
        async execute() {
          return handle(query)
        },
        async executeTakeFirst() {
          return handle(query)[0]
        },
      }
      return builder
    },
  }

  return { db: db as unknown as Kysely<Database>, queries }
}

function createService(data: FakeData = {}) {
  const { db, queries } = createFakeDb(data)
  return { service: new EmailGateLaneDService(db), queries }
}

/** `mapListItems` is private; the reporting tests exercise it directly by design. */
interface LaneDInternals {
  assertValidSettings(settings: EmailGateLaneDSettings): void
  buildSentScope(
    baseScope: EmailGateScopeSettings,
    settings: EmailGateLaneDSettings
  ): EmailGateScopeSettings
  mapListItems(
    messages: EmailMessageRow[],
    laneAs: unknown[],
    laneBs: unknown[],
    laneDs: unknown[]
  ): EmailGateLaneDItem[]
}

function internals(service: EmailGateLaneDService): LaneDInternals {
  return service as unknown as LaneDInternals
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getRuntimeEnvironment.mockReturnValue('production')
  mocks.getScope.mockResolvedValue(scopeSettings())
  mocks.getScopedMessages.mockResolvedValue([])
  mocks.listMailboxes.mockResolvedValue([])
  mocks.getLatestTick.mockResolvedValue(null)
  mocks.getQueueDepthMetrics.mockResolvedValue([])
  mocks.getStuckLeaseCounts.mockResolvedValue({
    connector_fetch: 0,
    email_spam_scan: 0,
    email_gate: 0,
    email_enrich: 0,
    feed_materialize: 0,
    activity_aggregate: 0,
  })
})

// ===========================================================================
// getDefaultSettings
// ===========================================================================

describe('EmailGateLaneDService.getDefaultSettings', () => {
  it('returns the shipped default set by literal value', () => {
    const { service } = createService()
    expect(service.getDefaultSettings()).toEqual({
      enabled: true,
      preview_limit: 100,
      lane_a_relevance_weight: 0.35,
      lane_a_trust_weight: 0.12,
      lane_b_semantic_weight: 0.43,
      relationship_weight: 0.25,
      sent_volume_weight: 0.08,
      thread_reciprocity_weight: 0.12,
      exclusion_penalty_weight: 0.2,
      lane_a_drop_blocks: true,
      lane_a_quarantine_blocks: true,
      sent_reference_window: '90d',
      sent_reference_max_emails: 500,
      sent_reference_mailbox_mode: 'scope',
      sent_reference_mailbox_id: null,
      ai_takeover_enabled: true,
      ai_takeover_min_confidence: 0.68,
    })
  })

  it('returns a fresh object per call so one caller cannot mutate another caller defaults', () => {
    const { service } = createService()
    const first = service.getDefaultSettings()
    first.preview_limit = 999
    expect(service.getDefaultSettings().preview_limit).toBe(100)
  })
})

// ===========================================================================
// normalizeSettings — hostile / stale input
// ===========================================================================

describe('EmailGateLaneDService.normalizeSettings — non-object input', () => {
  const cases: Array<{ label: string; value: unknown }> = [
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a string', value: 'email_gate_lane_d' },
    { label: 'a number', value: 42 },
    { label: 'a boolean', value: true },
    { label: 'an array', value: [] },
  ]

  it.each(cases)('returns the defaults for $label without throwing', ({ value }) => {
    const { service } = createService()
    expect(service.normalizeSettings(value)).toEqual(SHIPPED_DEFAULTS)
  })
})

describe('EmailGateLaneDService.normalizeSettings — numeric clamping', () => {
  it.each(NUMERIC_FIELDS)(
    '$field is clamped into [$min, $max] in both directions',
    ({ field, min, max }) => {
      const { service } = createService()
      expect(numericField(service.normalizeSettings({ [field]: min - 1 }), field)).toBe(min)
      expect(numericField(service.normalizeSettings({ [field]: max + 1 }), field)).toBe(max)
      expect(numericField(service.normalizeSettings({ [field]: -Infinity }), field)).toBe(min)
      expect(numericField(service.normalizeSettings({ [field]: Infinity }), field)).toBe(max)
    }
  )

  it.each(NUMERIC_FIELDS)('$field keeps an in-range value untouched', ({ field, min, max }) => {
    const { service } = createService()
    const inRange = (min + max) / 2
    expect(numericField(service.normalizeSettings({ [field]: inRange }), field)).toBe(inRange)
  })

  it('normalizes a historical fractional preview limit to a whole number', () => {
    const { service } = createService()
    expect(service.normalizeSettings({ preview_limit: 100.6 }).preview_limit).toBe(101)
  })

  it.each(NUMERIC_FIELDS)('$field falls back to the default for null/undefined', ({ field }) => {
    const { service } = createService()
    const expected = SHIPPED_DEFAULTS[field] as number
    expect(numericField(service.normalizeSettings({ [field]: null }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: undefined }), field)).toBe(expected)
  })
})

describe('EmailGateLaneDService.normalizeSettings — NaN poisoning', () => {
  /**
   * Non-numeric junk falls back to the shipped default and never reaches the scoring pipeline as
   * NaN. Every one of these fields is a scoring weight or a limit, so a single NaN would silently
   * turn every downstream urgency/importance/takeover score into NaN. `coerceNumber` in
   * `emailGateSettingsCoercion.ts` enforces this. One test per field so a partial regression is
   * visible.
   */
  it.each(NUMERIC_FIELDS)('$field falls back to the default for non-numeric junk', ({ field }) => {
    const { service } = createService()
    const expected = SHIPPED_DEFAULTS[field] as number
    expect(numericField(service.normalizeSettings({ [field]: 'abc' }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: NaN }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: {} }), field)).toBe(expected)
  })

  it('sent_reference_max_emails resists junk because it is enum-guarded, not clamped', () => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_max_emails: 'abc' }).sent_reference_max_emails
    ).toBe(500)
    expect(
      service.normalizeSettings({ sent_reference_max_emails: NaN }).sent_reference_max_emails
    ).toBe(500)
  })
})

describe('EmailGateLaneDService.normalizeSettings — enumerated fields', () => {
  it.each(['7d', '30d', '90d', '180d', '365d', 'all'])(
    'accepts sent_reference_window %s',
    (window) => {
      const { service } = createService()
      expect(
        service.normalizeSettings({ sent_reference_window: window }).sent_reference_window
      ).toBe(window)
    }
  )

  it.each([
    { label: 'an unknown window', value: '45d' },
    { label: 'a number', value: 90 },
    { label: 'null', value: null },
  ])('falls back to 90d for sent_reference_window when given $label', ({ value }) => {
    const { service } = createService()
    expect(service.normalizeSettings({ sent_reference_window: value }).sent_reference_window).toBe(
      '90d'
    )
  })

  it.each([100, 250, 500, 1000])('accepts sent_reference_max_emails %i', (max) => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_max_emails: max }).sent_reference_max_emails
    ).toBe(max)
  })

  it('coerces a numeric string for sent_reference_max_emails but rejects off-list values', () => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_max_emails: '250' }).sent_reference_max_emails
    ).toBe(250)
    expect(
      service.normalizeSettings({ sent_reference_max_emails: 400 }).sent_reference_max_emails
    ).toBe(500)
  })

  it.each(['scope', 'all', 'selected'])('accepts sent_reference_mailbox_mode %s', (mode) => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_mailbox_mode: mode }).sent_reference_mailbox_mode
    ).toBe(mode)
  })

  it('falls back to scope for an unknown sent_reference_mailbox_mode', () => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_mailbox_mode: 'whatever' })
        .sent_reference_mailbox_mode
    ).toBe('scope')
  })

  it('trims sent_reference_mailbox_id and nulls out blank or non-string values', () => {
    const { service } = createService()
    expect(
      service.normalizeSettings({ sent_reference_mailbox_id: '  mailbox-1  ' })
        .sent_reference_mailbox_id
    ).toBe('mailbox-1')
    expect(
      service.normalizeSettings({ sent_reference_mailbox_id: '   ' }).sent_reference_mailbox_id
    ).toBeNull()
    expect(
      service.normalizeSettings({ sent_reference_mailbox_id: 12345 }).sent_reference_mailbox_id
    ).toBeNull()
  })
})

describe('EmailGateLaneDService selected sent-reference mailbox validation', () => {
  it('rejects clearing the mailbox id while the merged mode remains selected', () => {
    const { service } = createService()
    const current = service.normalizeSettings({
      sent_reference_mailbox_mode: 'selected',
      sent_reference_mailbox_id: USER_ID,
    })
    const merged = service.normalizeSettings({ ...current, sent_reference_mailbox_id: null })

    expect(() => internals(service).assertValidSettings(merged)).toThrowError(
      'A selected sent-reference mailbox requires a valid mailbox UUID.'
    )
  })

  it('never widens an invalid selected mailbox to all mailboxes at runtime', () => {
    const { service } = createService()
    const invalid = service.normalizeSettings({
      sent_reference_mailbox_mode: 'selected',
      sent_reference_mailbox_id: null,
    })

    expect(() => internals(service).buildSentScope(scopeSettings(), invalid)).toThrowError(
      'A selected sent-reference mailbox requires a valid mailbox UUID.'
    )
  })
})

describe('EmailGateLaneDService.normalizeSettings — booleans', () => {
  it.each(BOOLEAN_FIELDS)('%s keeps an explicit false', (field) => {
    const { service } = createService()
    expect(booleanField(service.normalizeSettings({ [field]: false }), field)).toBe(false)
  })

  it.each(BOOLEAN_FIELDS)('%s treats 0 and the empty string as false', (field) => {
    const { service } = createService()
    expect(booleanField(service.normalizeSettings({ [field]: 0 }), field)).toBe(false)
    expect(booleanField(service.normalizeSettings({ [field]: '' }), field)).toBe(false)
  })

  /**
   * The string `'false'` reads as false, not as a truthy non-empty string. `enabled` and the two
   * Lane A blocking guards are safety switches, so a stale or hostile stored `'false'` must never
   * *enable* them. `coerceBoolean` in `emailGateSettingsCoercion.ts` enforces this.
   */
  it.each(BOOLEAN_FIELDS)('%s does not treat the string "false" as true', (field) => {
    const { service } = createService()
    expect(booleanField(service.normalizeSettings({ [field]: 'false' }), field)).toBe(false)
  })
})

describe('EmailGateLaneDService.normalizeSettings — shape', () => {
  it('drops unknown keys instead of carrying them through', () => {
    const { service } = createService()
    const normalized = service.normalizeSettings({
      enabled: true,
      evil_key: 'payload',
      __proto__polluter: 1,
    })
    expect(Object.keys(normalized).sort()).toEqual(Object.keys(SHIPPED_DEFAULTS).sort())
    expect('evil_key' in normalized).toBe(false)
  })

  it.each([
    { label: 'the defaults', value: SHIPPED_DEFAULTS as unknown },
    { label: 'a mutated set', value: MUTATED_SETTINGS as unknown },
    { label: 'out-of-range numbers', value: { preview_limit: 100000, relationship_weight: -7 } },
    { label: 'unknown keys and junk enums', value: { evil: 1, sent_reference_window: 'nope' } },
    { label: 'undefined', value: undefined },
  ])('is idempotent for $label', ({ value }) => {
    const { service } = createService()
    const once = service.normalizeSettings(value)
    expect(service.normalizeSettings(once)).toEqual(once)
  })
})

describe('EmailGateLaneDService.getEffectiveSettings', () => {
  it('is exactly normalizeSettings applied to the given settings', () => {
    const { service } = createService()
    expect(service.getEffectiveSettings(SHIPPED_DEFAULTS)).toEqual(
      service.normalizeSettings(SHIPPED_DEFAULTS)
    )
    const outOfRange = {
      ...SHIPPED_DEFAULTS,
      preview_limit: 100000,
      ai_takeover_min_confidence: 9,
    }
    expect(service.getEffectiveSettings(outOfRange)).toEqual(service.normalizeSettings(outOfRange))
    expect(service.getEffectiveSettings(outOfRange).preview_limit).toBe(500)
    expect(service.getEffectiveSettings(outOfRange).ai_takeover_min_confidence).toBe(1)
  })
})

// ===========================================================================
// getConfigVersion / getConfigHash
// ===========================================================================

describe('EmailGateLaneDService.getConfigVersion', () => {
  it('is the literal email_gate_lane_d.v2', () => {
    // v2: normalized urgency scale (triage-quality-2026-08-10 Candidate 5).
    const { service } = createService()
    expect(service.getConfigVersion()).toBe('email_gate_lane_d.v2')
  })
})

describe('EmailGateLaneDService.getConfigHash', () => {
  it('hashes the {lane_version, config_version, settings} wrapper — not the bare settings', () => {
    const { service } = createService()
    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          lane_version: 'lane_d.v1',
          config_version: 'email_gate_lane_d.v2',
          settings: SHIPPED_DEFAULTS,
        })
      )
      .digest('hex')
    expect(service.getConfigHash(SHIPPED_DEFAULTS)).toBe(expected)

    const bare = createHash('sha256').update(JSON.stringify(SHIPPED_DEFAULTS)).digest('hex')
    expect(service.getConfigHash(SHIPPED_DEFAULTS)).not.toBe(bare)
  })

  it('produces the recorded digest for the shipped defaults', () => {
    // Canary: this digest is the idempotency key every untouched user's mail history is rated
    // under. It must only change when the defaults or the hashed shape change deliberately.
    const { service } = createService()
    expect(service.getConfigHash(service.getDefaultSettings())).toBe(
      'b299a0a879c188ec13af07809e44978aeb9106153da3764dac4c7ff84d95731e'
    )
  })

  it('is stable across calls and across service instances for equal settings', () => {
    const { service } = createService()
    const other = createService().service
    expect(service.getConfigHash(SHIPPED_DEFAULTS)).toBe(service.getConfigHash(SHIPPED_DEFAULTS))
    expect(service.getConfigHash(SHIPPED_DEFAULTS)).toBe(
      other.getConfigHash({ ...SHIPPED_DEFAULTS })
    )
  })

  it('agrees between a normalized and an equivalent unnormalized form', () => {
    const { service } = createService()
    const unnormalized = {
      ...SHIPPED_DEFAULTS,
      preview_limit: 100000, // clamps to 500
      sent_reference_window: 'nope', // falls back to 90d
      sent_reference_mailbox_id: '   ', // normalizes to null
      evil_key: 'dropped',
    }
    const expectedSettings = service.normalizeSettings({
      ...SHIPPED_DEFAULTS,
      preview_limit: 500,
    })
    expect(service.getConfigHash(service.normalizeSettings(unnormalized))).toBe(
      service.getConfigHash(expectedSettings)
    )
  })

  it('key order of the settings object does not matter once it is normalized', () => {
    const { service } = createService()
    const reordered: Record<string, unknown> = {}
    for (const key of Object.keys(SHIPPED_DEFAULTS).reverse()) {
      reordered[key] = SHIPPED_DEFAULTS[key as keyof EmailGateLaneDSettings]
    }
    expect(service.getConfigHash(service.normalizeSettings(reordered))).toBe(
      service.getConfigHash(SHIPPED_DEFAULTS)
    )
  })

  /**
   * DEFECT (latent, measured 2026-08-09): `getConfigHash` is public and typed to accept any
   * `EmailGateLaneDSettings`, but it hashes `JSON.stringify`, which preserves key insertion
   * order. Two settings objects with identical values but different key order hash differently
   * and would re-rate a user's whole mail history for no reason. Today every call site happens
   * to normalize first (which canonicalizes key order), so this is unreachable — but nothing
   * enforces that, and the guard belongs in the hash.
   *
   * DELIBERATELY LEFT AS `it.fails` (2026-08-09): canonicalizing key order changes the hash value
   * for every existing user, and a changed `config_hash` makes the runtime re-claim and re-rate
   * every already-processed message. Fixing an unreachable defect is not worth a production-wide
   * re-rate. Do not "fix" this without planning that migration first.
   */
  it.fails('is insensitive to key order of a raw settings object (DEFECT: it is not)', () => {
    const { service } = createService()
    const reordered: Record<string, unknown> = {}
    for (const key of Object.keys(SHIPPED_DEFAULTS).reverse()) {
      reordered[key] = SHIPPED_DEFAULTS[key as keyof EmailGateLaneDSettings]
    }
    expect(service.getConfigHash(reordered as unknown as EmailGateLaneDSettings)).toBe(
      service.getConfigHash(SHIPPED_DEFAULTS)
    )
  })

  it('the mutation table covers exactly the settings fields', () => {
    // Guards the sweep below: a new settings field must be added here, which forces it into the
    // per-field hash sweep too.
    expect(Object.keys(MUTATED_SETTINGS).sort()).toEqual(Object.keys(SHIPPED_DEFAULTS).sort())
    for (const key of Object.keys(SHIPPED_DEFAULTS) as Array<keyof EmailGateLaneDSettings>) {
      expect(MUTATED_SETTINGS[key]).not.toBe(SHIPPED_DEFAULTS[key])
    }
  })

  it.each(Object.keys(SHIPPED_DEFAULTS) as Array<keyof EmailGateLaneDSettings>)(
    'changing %s changes the config hash',
    (field) => {
      const { service } = createService()
      const baseline = service.getConfigHash(service.normalizeSettings(SHIPPED_DEFAULTS))
      const changed = service.getConfigHash(
        service.normalizeSettings({ ...SHIPPED_DEFAULTS, [field]: MUTATED_SETTINGS[field] })
      )
      expect(changed).not.toBe(baseline)
    }
  )
})

// ===========================================================================
// listActiveAgents
// ===========================================================================

describe('EmailGateLaneDService.listActiveAgents', () => {
  const agents: AgentRowInput[] = [
    {
      id: 'agent-1',
      name: 'alpha',
      display_name: 'Alpha',
      agent_key: 'alpha',
      status: 'active',
      hat_id: 'hat-1',
    },
  ]

  it('filters on tenant and status=active only', async () => {
    const { service, queries } = createService({ agents })
    await service.listActiveAgents({ tenantId: TENANT_ID })
    const query = queries[0]
    expect(query.table).toBe('agent')
    expect(query.wheres).toEqual([
      { column: 'tenant_id', op: '=', value: TENANT_ID },
      { column: 'status', op: '=', value: 'active' },
    ])
  })

  it('selects the columns the takeover recommendation needs, ordered by display name then name', async () => {
    const { service, queries } = createService({ agents })
    await service.listActiveAgents({ tenantId: TENANT_ID })
    expect(queries[0].columns).toEqual([
      'id',
      'name',
      'display_name',
      'agent_key',
      'status',
      'hat_id',
    ])
    expect(queries[0].orderBy).toEqual([
      { column: 'display_name', direction: null },
      { column: 'name', direction: null },
    ])
  })

  it('returns the rows unchanged and an empty list when the tenant has no active agent', async () => {
    expect(
      await createService({ agents }).service.listActiveAgents({ tenantId: TENANT_ID })
    ).toEqual(agents)
    expect(
      await createService({ agents: [] }).service.listActiveAgents({ tenantId: TENANT_ID })
    ).toEqual([])
  })
})

// ===========================================================================
// mapListItems
// ===========================================================================

describe('EmailGateLaneDService.mapListItems', () => {
  it('joins the lane rows onto the messages by email_id and preserves message order', () => {
    const { service } = createService()
    const items = internals(service).mapListItems(
      [message({ id: 'm1' }), message({ id: 'm2' })],
      [
        { email_id: 'm2', gate_decision: 'keep_high' },
        { email_id: 'm1', gate_decision: 'drop' },
      ],
      [{ email_id: 'm1', route_decision: 'route' }],
      [{ email_id: 'm2', decision_status: 'complete' }]
    )
    expect(items.map((item) => item.id)).toEqual(['m1', 'm2'])
    expect(items[0].lane_a_decision).toBe('drop')
    expect(items[0].lane_b_route_decision).toBe('route')
    expect(items[0].lane_d).toBeNull()
    expect(items[1].lane_a_decision).toBe('keep_high')
    expect(items[1].lane_b_route_decision).toBeNull()
    expect(items[1].lane_d).toEqual({ email_id: 'm2', decision_status: 'complete' })
  })

  it('substitutes "(no subject)" for an empty or null subject', () => {
    const { service } = createService()
    const items = internals(service).mapListItems(
      [message({ id: 'm1', subject: '' }), message({ id: 'm2', subject: null })],
      [],
      [],
      []
    )
    expect(items.map((item) => item.subject)).toEqual(['(no subject)', '(no subject)'])
  })

  it('carries the message columns the console renders', () => {
    const { service } = createService()
    const items = internals(service).mapListItems(
      [
        message({
          id: 'm1',
          from_addr: { email: 'sender@example.test' },
          source_provider: 'microsoft',
          spam_state: 'pending',
        }),
      ],
      [],
      [],
      []
    )
    expect(items[0]).toMatchObject({
      id: 'm1',
      from_addr: { email: 'sender@example.test' },
      received_at: new Date('2026-08-01T10:00:00.000Z'),
      source_provider: 'microsoft',
      spam_state: 'pending',
    })
  })

  it('returns an empty list for no messages and ignores lane rows with no message', () => {
    const { service } = createService()
    expect(internals(service).mapListItems([], [{ email_id: 'ghost' }], [], [])).toEqual([])
    const items = internals(service).mapListItems(
      [message({ id: 'm1' })],
      [],
      [],
      [{ email_id: 'ghost', decision_status: 'complete' }]
    )
    expect(items).toHaveLength(1)
    expect(items[0].lane_d).toBeNull()
  })
})

// ===========================================================================
// getMetrics
// ===========================================================================

describe('EmailGateLaneDService.getMetrics', () => {
  it('counts decision_status, urgency_band, importance_band and takeover_status', async () => {
    const messages = [message({ id: 'm1' }), message({ id: 'm2' }), message({ id: 'm3' })]
    mocks.getScopedMessages.mockResolvedValue(messages)
    const { service } = createService({
      laneD: [
        {
          email_id: 'm1',
          decision_status: 'complete',
          urgency_band: 'high',
          importance_band: 'normal',
          takeover_status: 'suggested',
          metadata_json: { final_hat_name: 'Sales' },
        },
        {
          email_id: 'm2',
          decision_status: 'complete',
          urgency_band: 'low',
          importance_band: 'normal',
          takeover_status: 'deferred',
          metadata_json: { final_hat_name: 'Sales' },
        },
        {
          email_id: 'm3',
          decision_status: 'skipped',
          urgency_band: null,
          importance_band: null,
          takeover_status: 'none',
          metadata_json: {},
        },
      ],
    })

    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })

    expect(metrics.decision_status).toEqual({ complete: 2, skipped: 1 })
    expect(metrics.urgency_band).toEqual({ high: 1, low: 1, unknown: 1 })
    expect(metrics.importance_band).toEqual({ normal: 2, unknown: 1 })
    expect(metrics.takeover_status).toEqual({ suggested: 1, deferred: 1, none: 1 })
    expect(metrics.final_hat).toEqual({ Sales: 2, none: 1 })
    expect(metrics.total).toBe(3)
  })

  it('buckets a null or missing decision_status / takeover_status as "unknown"', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' }), message({ id: 'm2' })])
    const { service } = createService({
      laneD: [{ email_id: 'm1', decision_status: null, takeover_status: null }, { email_id: 'm2' }],
    })
    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.decision_status).toEqual({ unknown: 2 })
    expect(metrics.takeover_status).toEqual({ unknown: 2 })
  })

  it.each([
    {
      label: 'metadata final_hat_name wins',
      row: {
        email_id: 'm1',
        final_hat_id: 'hat-col',
        metadata_json: { final_hat_name: 'Named', final_hat_id: 'hat-meta' },
      },
      expected: 'Named',
    },
    {
      label: 'metadata final_hat_id is next',
      row: { email_id: 'm1', final_hat_id: 'hat-col', metadata_json: { final_hat_id: 'hat-meta' } },
      expected: 'hat-meta',
    },
    {
      label: 'the column final_hat_id is next',
      row: { email_id: 'm1', final_hat_id: 'hat-col', metadata_json: {} },
      expected: 'hat-col',
    },
    {
      label: 'otherwise "none"',
      row: { email_id: 'm1', final_hat_id: null, metadata_json: null },
      expected: 'none',
    },
  ])('labels the final_hat bucket: $label', async ({ row, expected }) => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
    const { service } = createService({ laneD: [row] })
    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.final_hat).toEqual({ [expected]: 1 })
  })

  it('counts total from the scoped messages, not from the rated rows', async () => {
    mocks.getScopedMessages.mockResolvedValue([
      message({ id: 'm1' }),
      message({ id: 'm2' }),
      message({ id: 'm3' }),
    ])
    const { service } = createService({
      laneD: [{ email_id: 'm1', decision_status: 'complete' }],
    })
    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.total).toBe(3)
    expect(metrics.decision_status).toEqual({ complete: 1 })
  })

  it('counts only the newest Lane D row per email', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
    const { service } = createService({
      // The service orders by processed_at desc and keeps the first row per email_id.
      laneD: [
        { email_id: 'm1', decision_status: 'complete' },
        { email_id: 'm1', decision_status: 'skipped' },
      ],
    })
    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.decision_status).toEqual({ complete: 1 })
  })

  it('returns zeroed, NaN-free aggregates for an empty scope', async () => {
    mocks.getScopedMessages.mockResolvedValue([])
    const { service } = createService({})
    const metrics = await service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics).toEqual({
      total: 0,
      decision_status: {},
      urgency_band: {},
      importance_band: {},
      takeover_status: {},
      final_hat: {},
    })
    expect(Number.isNaN(metrics.total)).toBe(false)
  })

  it('resolves the scope from EmailGateScopeService when the caller does not pass one', async () => {
    mocks.getScopedMessages.mockResolvedValue([])
    mocks.getScope.mockResolvedValue(scopeSettings({ window: '7d' }))
    const { service } = createService({})
    await service.getMetrics({ tenantId: TENANT_ID, userId: USER_ID })
    expect(mocks.getScope).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: USER_ID })
    expect(mocks.getScopedMessages.mock.calls[0][0].scope.window).toBe('7d')
  })
})

// ===========================================================================
// getMetricDrilldown
// ===========================================================================

describe('EmailGateLaneDService.getMetricDrilldown', () => {
  const messages = [message({ id: 'm1' }), message({ id: 'm2' }), message({ id: 'm3' })]
  const laneD: LaneDRowInput[] = [
    {
      email_id: 'm1',
      decision_status: 'complete',
      urgency_band: 'high',
      importance_band: 'low',
      takeover_status: 'suggested',
      metadata_json: { final_hat_name: 'Sales' },
    },
    {
      email_id: 'm2',
      decision_status: 'skipped',
      urgency_band: 'low',
      importance_band: 'low',
      takeover_status: 'deferred',
      metadata_json: { final_hat_name: 'Support' },
    },
    {
      email_id: 'm3',
      decision_status: 'complete',
      urgency_band: 'high',
      importance_band: 'normal',
      takeover_status: 'suggested',
      metadata_json: { final_hat_name: 'Sales' },
    },
  ]

  it.each([
    { metricType: 'decision_status' as const, metricValue: 'complete', ids: ['m1', 'm3'] },
    { metricType: 'urgency_band' as const, metricValue: 'high', ids: ['m1', 'm3'] },
    { metricType: 'importance_band' as const, metricValue: 'low', ids: ['m1', 'm2'] },
    { metricType: 'takeover_status' as const, metricValue: 'deferred', ids: ['m2'] },
    { metricType: 'final_hat' as const, metricValue: 'Support', ids: ['m2'] },
  ])('filters by $metricType = $metricValue', async ({ metricType, metricValue, ids }) => {
    mocks.getScopedMessages.mockResolvedValue(messages)
    const { service } = createService({ laneD, laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType,
      metricValue,
      scope: scopeSettings(),
    })
    expect(result.metric_type).toBe(metricType)
    expect(result.metric_value).toBe(metricValue)
    expect(result.total).toBe(ids.length)
    expect(result.items.map((item) => item.id)).toEqual(ids)
  })

  it('buckets a message with no Lane D row under decision_status "missing"', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
    const { service } = createService({ laneD: [], laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'decision_status',
      metricValue: 'missing',
      scope: scopeSettings(),
    })
    expect(result.total).toBe(1)
    expect(result.items[0].lane_d).toBeNull()
  })

  it('returns total before the limit and slices items with a clamped limit', async () => {
    mocks.getScopedMessages.mockResolvedValue(messages)
    const { service } = createService({ laneD, laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'importance_band',
      metricValue: 'low',
      limit: 1, // clamped up to the floor of 10, so both items still come back
      scope: scopeSettings(),
    })
    expect(result.total).toBe(2)
    expect(result.items).toHaveLength(2)
  })

  it('caps the item list at the 500 ceiling', async () => {
    const many = Array.from({ length: 520 }, (_, index) => message({ id: `m${index}` }))
    mocks.getScopedMessages.mockResolvedValue(many)
    const { service } = createService({ laneD: [], laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'decision_status',
      metricValue: 'missing',
      limit: 100000,
      scope: scopeSettings(),
    })
    expect(result.total).toBe(520)
    expect(result.items).toHaveLength(500)
  })

  it('clamps the scoped max_emails between 10 and 1000 before fetching messages', async () => {
    mocks.getScopedMessages.mockResolvedValue([])
    const { service } = createService({ laneD: [], laneA: [], laneB: [] })
    await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'decision_status',
      metricValue: 'complete',
      scope: scopeSettings({ max_emails: 99999 }),
    })
    expect(mocks.getScopedMessages.mock.calls[0][0].scope.max_emails).toBe(1000)
  })

  it('returns an empty, NaN-free result for an empty scope', async () => {
    mocks.getScopedMessages.mockResolvedValue([])
    const { service } = createService({ laneD: [], laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'takeover_status',
      metricValue: 'suggested',
      scope: scopeSettings(),
    })
    expect(result).toEqual({
      metric_type: 'takeover_status',
      metric_value: 'suggested',
      total: 0,
      items: [],
    })
  })

  /**
   * A Lane D row whose `decision_status` is null is bucketed `'unknown'` by `getMetrics`, and the
   * drilldown must answer for that same key. `getMetrics` produces the number the operator clicks,
   * so the drilldown follows it: an existing row is never `'missing'` in either surface.
   */
  it('drills into the decision_status bucket getMetrics reported', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
    const rows: LaneDRowInput[] = [{ email_id: 'm1', decision_status: null }]
    const metrics = await createService({ laneD: rows }).service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.decision_status.unknown).toBe(1)

    const drilldown = await createService({
      laneD: rows,
      laneA: [],
      laneB: [],
    }).service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'decision_status',
      metricValue: 'unknown',
      scope: scopeSettings(),
    })
    expect(drilldown.total).toBe(1)
  })

  /**
   * `getMetrics` aggregates only rows that exist in `email_lane_d_result`, so a message with no
   * Lane D row at all is not a member of any bucket it reports. The drilldown must agree: unrated
   * mail belongs to `'missing'`, never to the `'unknown'` / `'none'` buckets, or the list comes
   * back longer than the number the operator clicked on.
   */
  it('drilldown totals match the metric counts for unrated mail', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' }), message({ id: 'm2' })])
    const rows: LaneDRowInput[] = [{ email_id: 'm1', urgency_band: null }]
    const metrics = await createService({ laneD: rows }).service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })
    expect(metrics.urgency_band.unknown).toBe(1)

    const drilldown = await createService({
      laneD: rows,
      laneA: [],
      laneB: [],
    }).service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'urgency_band',
      metricValue: 'unknown',
      scope: scopeSettings(),
    })
    expect(drilldown.total).toBe(metrics.urgency_band.unknown)
  })

  /**
   * A limit that carries no numeric meaning falls back to the default page size instead of
   * truncating the list: `items` must never contradict the `total` reported beside it. The limit
   * goes through the shared `coerceNumber`, so `NaN` can no longer reach `slice`.
   */
  it('a NaN limit does not empty the item list', async () => {
    mocks.getScopedMessages.mockResolvedValue(messages)
    const { service } = createService({ laneD, laneA: [], laneB: [] })
    const result = await service.getMetricDrilldown({
      tenantId: TENANT_ID,
      userId: USER_ID,
      metricType: 'decision_status',
      metricValue: 'complete',
      limit: Number.NaN,
      scope: scopeSettings(),
    })
    expect(result.total).toBe(2)
    expect(result.items).toHaveLength(2)
  })

  // -------------------------------------------------------------------------
  // getMetrics / getMetricDrilldown agreement
  // -------------------------------------------------------------------------

  const AGREEMENT_METRIC_TYPES = [
    'decision_status',
    'urgency_band',
    'importance_band',
    'takeover_status',
    'final_hat',
  ] as const

  /**
   * One fixture covering every shape a bucket key can come from: a fully populated row, a row
   * carrying an id instead of a name, a row with every dimension null, a row with an unfamiliar
   * status string, and a message with no Lane D row at all.
   */
  const AGREEMENT_MESSAGES = [
    message({ id: 'm1' }),
    message({ id: 'm2' }),
    message({ id: 'm3' }),
    message({ id: 'm4' }),
    message({ id: 'm5' }),
  ]

  const AGREEMENT_ROWS: LaneDRowInput[] = [
    {
      email_id: 'm1',
      decision_status: 'complete',
      urgency_band: 'high',
      importance_band: 'normal',
      takeover_status: 'suggested',
      metadata_json: { final_hat_name: 'Sales' },
    },
    {
      email_id: 'm2',
      decision_status: 'skipped',
      urgency_band: 'low',
      importance_band: 'low',
      takeover_status: 'none',
      final_hat_id: 'hat-7',
      metadata_json: null,
    },
    {
      email_id: 'm3',
      decision_status: null,
      urgency_band: null,
      importance_band: null,
      takeover_status: null,
      final_hat_id: null,
      metadata_json: null,
    },
    {
      email_id: 'm4',
      decision_status: 'unavailable',
      urgency_band: 'medium',
      importance_band: 'high',
      takeover_status: 'deferred',
      metadata_json: { final_hat_id: 'hat-9' },
    },
    // m5 deliberately has no Lane D row.
  ]

  /**
   * The count is the number a user clicks and the drilldown is what they get back, so the two
   * must derive bucket keys identically for every status value — including the null-valued and
   * unfamiliar ones. The expectation is read out of `getMetrics` rather than written down as a
   * literal, so neither method can be made to agree with a hard-coded key instead of the other.
   */
  it('agrees with getMetrics on every bucket key it reports', async () => {
    mocks.getScopedMessages.mockResolvedValue(AGREEMENT_MESSAGES)
    const metrics = await createService({ laneD: AGREEMENT_ROWS }).service.getMetrics({
      tenantId: TENANT_ID,
      userId: USER_ID,
      scope: scopeSettings(),
    })

    // Guards the sweep: if the fixture stopped covering a dimension it would pass vacuously.
    expect(metrics.total).toBe(5)
    for (const metricType of AGREEMENT_METRIC_TYPES) {
      expect(Object.keys(metrics[metricType])).toHaveLength(4)
      // `getMetrics` aggregates only rows that exist, so unrated mail is never one of its buckets.
      expect(Object.keys(metrics[metricType])).not.toContain('missing')
    }

    for (const metricType of AGREEMENT_METRIC_TYPES) {
      for (const [metricValue, count] of Object.entries(metrics[metricType])) {
        const drilldown = await createService({
          laneD: AGREEMENT_ROWS,
          laneA: [],
          laneB: [],
        }).service.getMetricDrilldown({
          tenantId: TENANT_ID,
          userId: USER_ID,
          metricType,
          metricValue,
          scope: scopeSettings(),
        })
        expect({ metricType, metricValue, total: drilldown.total }).toEqual({
          metricType,
          metricValue,
          total: count,
        })
        expect(drilldown.items).toHaveLength(count)
      }
    }
  })

  it.each([...AGREEMENT_METRIC_TYPES])(
    'buckets a message with no Lane D row under "missing" for %s',
    async (metricType) => {
      mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
      const { service } = createService({ laneD: [], laneA: [], laneB: [] })
      const result = await service.getMetricDrilldown({
        tenantId: TENANT_ID,
        userId: USER_ID,
        metricType,
        metricValue: 'missing',
        scope: scopeSettings(),
      })
      expect(result.total).toBe(1)
      expect(result.items[0].lane_d).toBeNull()
    }
  )

  it('keeps unrated mail out of the "unknown" and "none" buckets in every dimension', async () => {
    mocks.getScopedMessages.mockResolvedValue([message({ id: 'm1' })])
    for (const metricType of AGREEMENT_METRIC_TYPES) {
      const result = await createService({
        laneD: [],
        laneA: [],
        laneB: [],
      }).service.getMetricDrilldown({
        tenantId: TENANT_ID,
        userId: USER_ID,
        metricType,
        metricValue: metricType === 'final_hat' ? 'none' : 'unknown',
        scope: scopeSettings(),
      })
      expect({ metricType, total: result.total }).toEqual({ metricType, total: 0 })
    }
  })
})

// ===========================================================================
// getRuntime
// ===========================================================================

const RUNTIME_COUNTS: Record<string, number> = {
  'email_message:pending': 11,
  'email_message:processing': 12,
  'email_message:error': 13,
  'email_message:done': 14,
  email_qualification: 21,
  'email_semantic:complete': 22,
  'email_lane_d_result:complete': 31,
  'email_lane_d_result:skipped': 32,
  'email_lane_d_result:unavailable': 33,
}

const GATE_QUEUE: QueueDepthMetrics = {
  queue: 'queue.heartbeat.gate',
  waiting: 4,
  active: 1,
  delayed: 0,
  failed: 2,
  oldest_waiting_age_ms: 9000,
}

const OTHER_QUEUE: QueueDepthMetrics = {
  queue: 'queue.heartbeat.tick',
  waiting: 0,
  active: 0,
  delayed: 0,
  failed: 0,
  oldest_waiting_age_ms: null,
}

const LATEST_TICK = {
  id: 'tick-1',
  worker_id: 'worker-1',
  tick_number: 7,
  started_at: new Date('2026-08-09T09:59:00.000Z'),
  finished_at: new Date('2026-08-09T10:00:00.000Z'),
  duration_ms: 1234,
  status: 'success',
  lanes: [],
  config: {},
  created_at: new Date('2026-08-09T10:00:00.000Z'),
} as unknown as HeartbeatTickHealthRecord

const STUCK_LEASES: StuckLeaseCounts = {
  connector_fetch: 0,
  email_spam_scan: 0,
  email_gate: 3,
  email_enrich: 0,
  feed_materialize: 0,
  activity_aggregate: 0,
}

const MAILBOXES = [
  {
    id: 'mailbox-1',
    provider: 'google',
    account_label: 'Work',
    account_email: 'work@example.test',
    is_primary: true,
  },
] as unknown as EmailGateMailboxOption[]

const PIPELINE_RUNS: PipelineRunInput[] = [
  {
    id: 'run-3',
    lane: 'email.gate',
    status: 'running',
    object_id: 'm9',
    last_started_at: new Date('2026-08-09T10:05:00.000Z'),
    last_finished_at: null,
    last_error_code: null,
    last_error_message: null,
  },
  {
    id: 'run-2',
    lane: 'email.gate',
    status: 'error',
    object_id: 'm8',
    last_started_at: new Date('2026-08-09T09:50:00.000Z'),
    last_finished_at: new Date('2026-08-09T09:51:00.000Z'),
    last_error_code: 'boom',
    last_error_message: 'exploded',
  },
  {
    id: 'run-1',
    lane: 'email.gate',
    status: 'success',
    object_id: 'm7',
    last_started_at: new Date('2026-08-09T09:40:00.000Z'),
    last_finished_at: new Date('2026-08-09T09:41:00.000Z'),
    last_error_code: null,
    last_error_message: null,
  },
]

const RUNTIME_AGENTS: AgentRowInput[] = [
  {
    id: 'agent-1',
    name: 'alpha',
    display_name: 'Alpha',
    agent_key: 'alpha',
    status: 'active',
    hat_id: 'hat-1',
  },
  {
    id: 'agent-2',
    name: 'beta',
    display_name: 'Beta',
    agent_key: 'beta',
    status: 'active',
    hat_id: 'hat-2',
  },
]

function runtimeService(overrides: Partial<FakeData> = {}) {
  return createService({
    storedSettings: { preview_limit: 250 },
    agents: RUNTIME_AGENTS,
    pipelineRuns: PIPELINE_RUNS,
    counts: RUNTIME_COUNTS,
    ...overrides,
  })
}

describe('EmailGateLaneDService.getRuntime', () => {
  beforeEach(() => {
    mocks.listMailboxes.mockResolvedValue(MAILBOXES)
    mocks.getQueueDepthMetrics.mockResolvedValue([OTHER_QUEUE, GATE_QUEUE])
    mocks.getLatestTick.mockResolvedValue(LATEST_TICK)
    mocks.getStuckLeaseCounts.mockResolvedValue(STUCK_LEASES)
  })

  it('reports the normalized stored settings and their config hash', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.enabled).toBe(true)
    expect(runtime.env_heartbeat_enabled).toBe(true)
    expect(runtime.config_hash).toBe(
      service.getConfigHash(service.normalizeSettings({ preview_limit: 250 }))
    )
    expect(runtime.sent_reference_defaults).toEqual({
      window: '90d',
      max_emails: 500,
      mailbox_mode: 'scope',
      mailbox_id: null,
    })
  })

  it('reports the stored enabled=false rather than the default', async () => {
    const { service } = runtimeService({ storedSettings: { enabled: false } })
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.enabled).toBe(false)
  })

  it('maps the gate-state counts in the documented order', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.counts).toEqual({ pending: 11, processing: 12, error: 13, done: 14 })
  })

  it('maps the lane coverage counts', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.coverage).toEqual({
      lane_a_rows: 21,
      lane_b_complete_rows: 22,
      lane_d_complete_rows: 31,
      lane_d_skipped_rows: 32,
      lane_d_unavailable_rows: 33,
    })
  })

  it('picks the gate queue out of the queue metrics', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.queue).toEqual(GATE_QUEUE)
    expect(runtime.freshness.oldest_waiting_age_ms).toBe(9000)
  })

  it.each([
    ['production', 'queue.heartbeat.gate'],
    ['dev', 'queue.heartbeat.gate'],
    ['demo', 'queue.demo.heartbeat.gate'],
  ] as const)(
    'uses the %s runtime queue name without changing App/Dev names',
    async (runtimeEnvironment, expectedQueueName) => {
      mocks.getRuntimeEnvironment.mockReturnValue(runtimeEnvironment)
      mocks.getQueueDepthMetrics.mockResolvedValue([
        OTHER_QUEUE,
        GATE_QUEUE,
        { ...GATE_QUEUE, queue: 'queue.demo.heartbeat.gate' },
      ])

      const { service } = runtimeService()
      const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })

      expect(runtime.queue_name).toBe(expectedQueueName)
      expect(runtime.queue).toEqual({ ...GATE_QUEUE, queue: expectedQueueName })
    }
  )

  it('reports a null queue when the gate queue is not in the metrics', async () => {
    mocks.getQueueDepthMetrics.mockResolvedValue([OTHER_QUEUE])
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.queue).toBeNull()
    expect(runtime.freshness.oldest_waiting_age_ms).toBeNull()
  })

  it('derives freshness from the tick, the newest successful run and the newest errored run', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.freshness.latest_tick_at).toBe('2026-08-09T10:00:00.000Z')
    expect(runtime.freshness.latest_tick_status).toBe('success')
    expect(runtime.freshness.tick_duration_ms).toBe(1234)
    expect(runtime.freshness.last_success_at).toBe('2026-08-09T09:41:00.000Z')
    expect(runtime.freshness.last_error_at).toBe('2026-08-09T09:51:00.000Z')
    expect(runtime.freshness.stuck_gate_leases).toBe(3)
  })

  it('reads only the email.gate lane and caps the recent run list', async () => {
    const { service, queries } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    const runQuery = queries.find((query) => query.table === 'pipeline_run')
    expect(runQuery?.wheres).toEqual([
      { column: 'tenant_id', op: '=', value: TENANT_ID },
      { column: 'lane', op: '=', value: 'email.gate' },
    ])
    expect(runQuery?.limit).toBe(20)
    expect(runtime.recent_pipeline_runs).toEqual(PIPELINE_RUNS)
  })

  it('passes the active agents and every mailbox through', async () => {
    const { service } = runtimeService()
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })
    expect(runtime.active_agent_count).toBe(2)
    expect(runtime.active_agents).toEqual(RUNTIME_AGENTS)
    expect(runtime.sent_mailboxes).toEqual(MAILBOXES)
    expect(mocks.listMailboxes).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: USER_ID,
      provider: 'all',
    })
  })

  it('returns zeros and nulls, never NaN, on a tenant with no rows at all', async () => {
    mocks.listMailboxes.mockResolvedValue([])
    mocks.getQueueDepthMetrics.mockResolvedValue([])
    mocks.getLatestTick.mockResolvedValue(null)
    mocks.getStuckLeaseCounts.mockResolvedValue({
      connector_fetch: 0,
      email_spam_scan: 0,
      email_gate: 0,
      email_enrich: 0,
      feed_materialize: 0,
      activity_aggregate: 0,
    })
    const { service } = createService({
      storedSettings: undefined,
      agents: [],
      pipelineRuns: [],
      // No `counts` fixture: every count query resolves to undefined, like an empty table.
    })
    const runtime = await service.getRuntime({ tenantId: TENANT_ID, userId: USER_ID })

    expect(runtime.counts).toEqual({ pending: 0, processing: 0, error: 0, done: 0 })
    expect(runtime.coverage).toEqual({
      lane_a_rows: 0,
      lane_b_complete_rows: 0,
      lane_d_complete_rows: 0,
      lane_d_skipped_rows: 0,
      lane_d_unavailable_rows: 0,
    })
    expect(runtime.active_agent_count).toBe(0)
    expect(runtime.queue).toBeNull()
    expect(runtime.freshness).toEqual({
      latest_tick_at: null,
      latest_tick_status: null,
      tick_duration_ms: null,
      last_success_at: null,
      last_error_at: null,
      oldest_waiting_age_ms: null,
      stuck_gate_leases: 0,
    })
    expect(runtime.recent_pipeline_runs).toEqual([])
    expect(runtime.config_hash).toBe(service.getConfigHash(service.getDefaultSettings()))
    for (const value of Object.values(runtime.counts)) {
      expect(Number.isNaN(value)).toBe(false)
    }
    for (const value of Object.values(runtime.coverage)) {
      expect(Number.isNaN(value)).toBe(false)
    }
  })
})
