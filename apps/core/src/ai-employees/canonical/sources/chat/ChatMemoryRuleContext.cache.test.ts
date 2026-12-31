import { describe, expect, it, vi } from 'vitest'
import { ChatMemoryRuleUnitCache, type RuleUnitSections } from './ChatMemoryRuleContext'

const sections = (marker: string): RuleUnitSections => ({
  rules: [{ assertion: { unit_id: marker } } as unknown as RuleUnitSections['rules'][number]],
  terminology: [],
  factUnits: [],
  ruleOmissions: { contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 },
  factOmissions: { contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 },
  terminologyOmissions: { contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 },
  factsComplete: true,
  factsOmittedCount: 0,
  terminologyComplete: true,
  terminologyOmittedCount: 0,
  complete: true,
  omittedCount: 0,
  inactiveByPart: {},
  limitations: [],
})

describe('ChatMemoryRuleUnitCache', () => {
  it('reuses a read only under the revision it was read at, so a correction invalidates it', () => {
    const cache = new ChatMemoryRuleUnitCache()
    cache.set('tenant:user:thread', 'user:41', sections('old wording'))
    expect(cache.get('tenant:user:thread', 'user:41')?.rules[0]!.assertion.unit_id).toBe('old wording')
    // A correction writes a new unit in the same transaction that advances the revision.
    expect(cache.get('tenant:user:thread', 'user:42')).toBeNull()
  })

  it('treats a withdrawn access right as a new revision too', () => {
    const cache = new ChatMemoryRuleUnitCache()
    cache.set('tenant:user:thread', 'user:10', sections('rule'))
    expect(cache.get('tenant:user:thread', 'user:11')).toBeNull()
  })

  it('never expires by time: the same revision still hits a day later', () => {
    vi.useFakeTimers()
    try {
      const cache = new ChatMemoryRuleUnitCache()
      cache.set('tenant:user:thread', 'user:7', sections('rule'))
      vi.setSystemTime(new Date('2026-12-16T05:00:00.000Z'))
      expect(cache.get('tenant:user:thread', 'user:7')?.rules).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands out a copy so per-turn annotations never enter the entry', () => {
    const cache = new ChatMemoryRuleUnitCache()
    cache.set('tenant:user:thread', 'user:1', sections('rule'))
    const first = cache.get('tenant:user:thread', 'user:1')!
    first.rules[0]!.fixed_rule = { rule_number: 4 } as never
    first.limitations.push('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
    expect(cache.get('tenant:user:thread', 'user:1')!.rules[0]!.fixed_rule).toBeUndefined()
    expect(cache.get('tenant:user:thread', 'user:1')!.limitations).toEqual([])
  })

  it('keeps scopes apart and holds at most the configured number of entries', () => {
    const cache = new ChatMemoryRuleUnitCache(1)
    cache.set('scope-a', 'user:1', sections('a'))
    expect(cache.get('scope-b', 'user:1')).toBeNull()
    cache.set('scope-b', 'user:1', sections('b'))
    expect(cache.size).toBe(1)
    expect(cache.get('scope-a', 'user:1')).toBeNull()
  })
})

it('separates preference data from rule data and discards a changed instruction boundary', () => {
  const cache = new ChatMemoryRuleUnitCache()
  const preferences = { preferences: [], weekly_priorities: [], complete: true, omitted_count: 0, limitations: [] }
  cache.set('tenant:user:preferences', '1:2:3:4:700', preferences)
  expect(cache.preferences('tenant:user:preferences', '1:2:3:4:700')).toEqual(preferences)
  expect(cache.get('tenant:user:preferences', '1:2:3:4:700')).toBeNull()
  expect(cache.preferences('tenant:other:preferences', '1:2:3:4:700')).toBeNull()
  expect(cache.preferences('tenant:user:preferences', '1:2:3:5:700')).toBeNull()
  expect(cache.preferences('tenant:user:preferences', '1:2:3:4:unbounded')).toBeNull()
})
