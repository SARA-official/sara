import { describe, expect, it } from 'vitest'
import { getProcessRegistry } from '../processes/processRegistry'
import { PROCESS_FUTURE_ACTIONS } from '../processes/processStatusVocabulary'
import {
  PLATFORM_OPERATION_CATEGORIES,
  PLATFORM_OPERATION_MODES,
  PLATFORM_OPERATION_SCOPES,
  PLATFORM_OPERATION_VISIBILITIES,
} from './types'
import { getPlatformOperationsRegistry, summarizePlatformOperationsRegistry } from './registry'

const plannedProcessFamilies = new Set(['import.contacts', 'import.calendar', 'embedding.registry'])

describe('platform operations registry', () => {
  it('has stable unique ids and valid enum values', () => {
    const entries = getPlatformOperationsRegistry()
    const ids = entries.map((entry) => entry.id)

    expect(new Set(ids).size).toBe(ids.length)
    expect(entries.length).toBeGreaterThan(10)

    for (const entry of entries) {
      expect(entry.id).toMatch(/^[a-z0-9_.-]+$/)
      expect(entry.label.length).toBeGreaterThan(2)
      expect(PLATFORM_OPERATION_SCOPES).toContain(entry.scope)
      expect(PLATFORM_OPERATION_CATEGORIES).toContain(entry.category)
      expect(PLATFORM_OPERATION_VISIBILITIES).toContain(entry.visibility)
      expect(PLATFORM_OPERATION_MODES).toContain(entry.mode)
    }
  })

  it('keeps all future actions declared but unimplemented', () => {
    const entries = getPlatformOperationsRegistry()

    for (const entry of entries) {
      for (const action of entry.futureActions) {
        expect(PROCESS_FUTURE_ACTIONS).toContain(action.id)
        expect(action.implemented).toBe(false)
        expect(action.requiresApproval).toBe(true)
      }
    }
  })

  it('references only known or explicitly planned process families', () => {
    const knownFamilies = new Set(getProcessRegistry().map((entry) => entry.id))

    for (const entry of getPlatformOperationsRegistry()) {
      for (const family of entry.relatedProcessFamilies) {
        expect(knownFamilies.has(family) || plannedProcessFamilies.has(family)).toBe(true)
      }
    }
  })

  it('does not expose obvious secret-bearing fields or raw payload surfaces', () => {
    const serialized = JSON.stringify(getPlatformOperationsRegistry()).toLowerCase()

    expect(serialized).not.toContain('access_token')
    expect(serialized).not.toContain('refresh_token')
    expect(serialized).not.toContain('password')
    expect(serialized).not.toContain('client_secret')
    expect(serialized).not.toContain('raw payload')
    expect(serialized).not.toContain('email body')
  })

  it('builds a complete summary', () => {
    const entries = getPlatformOperationsRegistry()
    const summary = summarizePlatformOperationsRegistry(entries)

    expect(summary.total).toBe(entries.length)
    expect(Object.values(summary.by_category).reduce((sum, count) => sum + count, 0)).toBe(
      entries.length
    )
    expect(Object.values(summary.by_scope).reduce((sum, count) => sum + count, 0)).toBe(
      entries.length
    )
  })
})
