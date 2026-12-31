import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
  SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES,
  SEMANTIC_SOURCE_COVERAGE_STATES,
  semanticMemoryEffectiveSettingsResponseSchema,
  semanticMemoryScopeModes,
  semanticMemorySourceStatusAggregateSchema,
  semanticMemorySourceStatusEntrySchema,
  semanticMemorySourceStatusListResponseSchema,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySourceStatusEntry,
} from './semantic-memory-settings'

function effectiveResponse(): SemanticMemoryEffectiveSettingsResponse {
  return {
    schema: SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
    key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
    definition_version: 1,
    source: 'product_default',
    revision: null,
    editable: false,
    effective_settings: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
    runtime_activation: { state: 'inactive', reason_code: 'release_gate_not_passed' },
    scope_modes: semanticMemoryScopeModes(false),
  }
}

function statusEntry(): SemanticMemorySourceStatusEntry {
  return {
    source_family: 'email_message',
    adapter_state: 'registered',
    admission_enabled: true,
    coverage_state: 'scanning',
    control_state: 'active',
    limitation_codes: ['SOURCE_COVERAGE_SCANNING'],
    history_start_at: '2026-08-01T00:00:00.000Z',
    history_end_at: null,
    updated_at: '2026-08-13T10:00:00.000Z',
    admission_revision: 3,
  }
}

describe('semantic memory effective-settings contract round trip', () => {
  it('round-trips through JSON without requested_settings (pre-C6 server)', () => {
    const parsed = semanticMemoryEffectiveSettingsResponseSchema.parse(effectiveResponse())
    const reparsed = semanticMemoryEffectiveSettingsResponseSchema.parse(
      JSON.parse(JSON.stringify(parsed))
    )
    expect(reparsed).toEqual(parsed)
    expect(reparsed.requested_settings).toBeUndefined()
  })

  it('round-trips requested_settings: null when defaults apply', () => {
    const parsed = semanticMemoryEffectiveSettingsResponseSchema.parse({
      ...effectiveResponse(),
      requested_settings: null,
    })
    expect(
      semanticMemoryEffectiveSettingsResponseSchema.parse(JSON.parse(JSON.stringify(parsed)))
    ).toEqual(parsed)
    expect(parsed.requested_settings).toBeNull()
  })

  it('round-trips the raw tenant override in requested_settings', () => {
    const requested = {
      ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      email: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.email, enabled: true },
    }
    const parsed = semanticMemoryEffectiveSettingsResponseSchema.parse({
      ...effectiveResponse(),
      source: 'tenant_override',
      revision: 2,
      requested_settings: requested,
    })
    expect(
      semanticMemoryEffectiveSettingsResponseSchema.parse(JSON.parse(JSON.stringify(parsed)))
    ).toEqual(parsed)
    expect(parsed.requested_settings).toEqual(requested)
  })

  it('stays strict: unknown keys and malformed overrides are rejected', () => {
    expect(
      semanticMemoryEffectiveSettingsResponseSchema.safeParse({
        ...effectiveResponse(),
        unexpected: true,
      }).success
    ).toBe(false)
    expect(
      semanticMemoryEffectiveSettingsResponseSchema.safeParse({
        ...effectiveResponse(),
        requested_settings: { schema: 'wrong' },
      }).success
    ).toBe(false)
  })
})

describe('semantic memory source-status contracts', () => {
  it('round-trips the aggregate exactly as the live endpoint serves it', () => {
    const aggregate = {
      force_partial: true,
      stale: false,
      limitations: ['SOURCE_COVERAGE_PARTIAL', 'SOURCE_COVERAGE_UNKNOWN'],
    }
    const parsed = semanticMemorySourceStatusAggregateSchema.parse(aggregate)
    expect(
      semanticMemorySourceStatusAggregateSchema.parse(JSON.parse(JSON.stringify(parsed)))
    ).toEqual(aggregate)
  })

  it('round-trips a per-family entry and the list envelope', () => {
    const list = {
      schema: SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA,
      sources: [statusEntry()],
    }
    const parsed = semanticMemorySourceStatusListResponseSchema.parse(list)
    expect(
      semanticMemorySourceStatusListResponseSchema.parse(JSON.parse(JSON.stringify(parsed)))
    ).toEqual(list)
  })

  it('accepts every copied coverage state', () => {
    expect(SEMANTIC_SOURCE_COVERAGE_STATES).toHaveLength(11)
    for (const state of SEMANTIC_SOURCE_COVERAGE_STATES) {
      expect(
        semanticMemorySourceStatusEntrySchema.safeParse({
          ...statusEntry(),
          coverage_state: state,
        }).success
      ).toBe(true)
    }
  })

  it('accepts an unknown limitation code raw instead of failing the parse', () => {
    expect(
      semanticMemorySourceStatusEntrySchema.safeParse({
        ...statusEntry(),
        limitation_codes: ['SOURCE_COVERAGE_SOMETHING_NEW'],
      }).success
    ).toBe(true)
    expect(SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES).toHaveLength(12)
  })

  it('stays content-safe: counts and extra identifiers are rejected', () => {
    for (const extra of [
      { unit_count: 12 },
      { tenant_id: '11111111-1111-4111-8111-111111111111' },
      { policy_hash: 'abc' },
    ]) {
      expect(
        semanticMemorySourceStatusEntrySchema.safeParse({ ...statusEntry(), ...extra }).success
      ).toBe(false)
    }
  })

  it('bounds the limitation-code array', () => {
    expect(
      semanticMemorySourceStatusEntrySchema.safeParse({
        ...statusEntry(),
        limitation_codes: Array.from({ length: 51 }, (_, index) => `CODE_${index}`),
      }).success
    ).toBe(false)
  })
})
