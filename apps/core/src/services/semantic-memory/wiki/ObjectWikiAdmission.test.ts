import { describe, expect, it } from 'vitest'

import {
  admitObjectWikiUnits,
  groupObjectWikiUnits,
  type ObjectWikiAdmissionCandidate,
} from './ObjectWikiAdmission'

function unit(
  id: string,
  value = id,
  observedAt = '2026-04-01T00:00:00.000Z'
): ObjectWikiAdmissionCandidate {
  return {
    assertion: {
      unit_id: id,
      observed_at: observedAt,
      unit_type: 'fact',
      label_key: 'person.attribute',
      label_schema_version: 1,
      value_type: 'string',
      value: { type: 'string', value },
      qualifier_schema_version: 1,
      qualifiers: {
        schema_id: 'person_subject.v1',
        schema_version: 1,
        fields: { binding: 'author', subject_name: 'nora@example.invalid' },
      },
      assessment: {
        support_state: 'supported',
        confirmation_state: 'system_confirmed',
        authority_class: 'user_statement',
        confidence_kind: 'model',
        calibrated_score: 0.8,
        limitations: [],
      },
      lineage: { sources: [{ object_ref_id: `source-${id}` }] },
    },
    head: { updated_at: '2026-10-01T00:00:00.000Z' },
    contested: false,
    contradiction_group_id: null,
  }
}
const ids = (units: readonly ObjectWikiAdmissionCandidate[]) =>
  units.map((entry) => entry.assertion.unit_id)
const identity = (entry: ObjectWikiAdmissionCandidate) =>
  entry.assertion.label_key === 'person.attribute'
function work(id: string, observedAt = '2026-09-01T00:00:00.000Z'): ObjectWikiAdmissionCandidate {
  const entry = unit(id, `Work ${id}`, observedAt)
  return {
    ...entry,
    assertion: { ...entry.assertion, label_key: 'email.pending_action', unit_type: 'commitment' },
  }
}

describe('ObjectWiki grouped admission', () => {
  it('spends one slot on literal normalized duplicates and retains every original member and source', () => {
    const older = unit('older', 'Cafe\u0301   detail', '2025-01-01T00:00:00.000Z')
    const newer = unit('newer', 'Café detail')
    const other = unit('other', 'Another fact', '2024-01-01T00:00:00.000Z')
    const result = admitObjectWikiUnits([older, other, newer], 1)
    expect(result.selectedGroups).toEqual([[newer, older]])
    expect(result.selected).toEqual([newer, older])
    expect(result.currentTail).toEqual([other])
    expect(
      result.selected.flatMap((entry) =>
        entry.assertion.lineage!.sources!.map((source) => source.object_ref_id)
      )
    ).toEqual(['source-newer', 'source-older'])
    expect(older.assertion.value).toEqual({ type: 'string', value: 'Cafe\u0301   detail' })
  })

  it('does not turn different languages or fuller sentences into equivalent assertions', () => {
    expect(
      groupObjectWikiUnits([
        unit('a', 'Telephone 123'),
        unit('b', 'Telefon 123'),
        unit('c', 'Her telephone is 123'),
        unit('d', 'telephone 123'),
      ])
    ).toHaveLength(4)
  })

  it('keeps actor, qualifier, confidence, correction and state differences separate', () => {
    const base = unit('base', 'Same fact')
    const changed = (assertion: Partial<ObjectWikiAdmissionCandidate['assertion']>) => ({
      ...base,
      assertion: { ...base.assertion, ...assertion },
    })
    const others = [
      changed({
        qualifiers: {
          schema_id: 'person_subject.v1',
          schema_version: 1,
          fields: { binding: 'author', subject_name: 'other@example.invalid' },
        },
      }),
      changed({ qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} } }),
      changed({ valid_until: '2026-04-02T00:00:00.000Z' }),
      changed({ unit_type: 'preference' }),
      changed({ label_key: 'chat.source_fact' }),
      changed({ assessment: { ...base.assertion.assessment, support_state: 'unsupported' } }),
      changed({ assessment: { ...base.assertion.assessment, confirmation_state: 'unconfirmed' } }),
      changed({ assessment: { ...base.assertion.assessment, calibrated_score: 0.9 } }),
      changed({ assessment: { ...base.assertion.assessment, confidence_kind: 'deterministic' } }),
      changed({
        assessment: { ...base.assertion.assessment, authority_class: 'owner_correction' },
      }),
      changed({ assessment: { ...base.assertion.assessment, limitations: ['OWNER_CORRECTION'] } }),
      { ...base, contested: true },
      { ...base, contradiction_group_id: 'contradiction' },
    ]
    for (const [index, other] of others.entries()) {
      const candidate = { ...other, assertion: { ...other.assertion, unit_id: `other-${index}` } }
      expect(groupObjectWikiUnits([base, candidate]), `guard ${index}`).toHaveLength(2)
    }
    const corrected = changed({
      assessment: { ...base.assertion.assessment, limitations: ['OWNER_CORRECTION'] },
    })
    const nearMarker = changed({
      unit_id: 'near-marker',
      assessment: {
        ...base.assertion.assessment,
        limitations: [' OWNER_CORRECTION '],
      },
    })
    expect(groupObjectWikiUnits([corrected, nearMarker])).toHaveLength(2)
  })

  it('does not merge structural callers without a typed meaning', () => {
    const first = {
      assertion: { unit_id: 'first', observed_at: '2026-01-01T00:00:00.000Z' },
      head: null,
      contested: false,
    }
    const second = { ...first, assertion: { ...first.assertion, unit_id: 'second' } }
    expect(groupObjectWikiUnits([first, second])).toHaveLength(2)
  })

  it('reserves identity within each pool and favours independent sources over repeated rows from one source', () => {
    const singleton = unit('singleton', 'Recent identity', '2026-08-01T00:00:00.000Z')
    const repeatedSameSource = Array.from({ length: 6 }, (_, index) => {
      const entry = unit(`same-${index}`, 'Identity seen repeatedly', '2025-01-01T00:00:00.000Z')
      return {
        ...entry,
        assertion: { ...entry.assertion, lineage: { sources: [{ object_ref_id: 'one-mail' }] } },
      }
    })
    const independent = [
      unit('independent-a', 'Stable identity', '2024-01-01T00:00:00.000Z'),
      unit('independent-b', 'Stable identity', '2024-02-01T00:00:00.000Z'),
    ]
    const historyIdentity = {
      ...unit('historical-identity', 'Historical identity', '2024-01-01T00:00:00.000Z'),
      head: null,
    }
    const currentWork = Array.from({ length: 17 }, (_, index) => work(`current-${index}`))
    const historicalWork = Array.from({ length: 19 }, (_, index) => ({
      ...work(`historical-${index}`),
      head: null,
    }))
    // 20 current groups and 20 historical groups ->10 slots each. Each reserves one identity group.
    const population = [
      ...currentWork,
      ...historicalWork,
      singleton,
      ...repeatedSameSource,
      ...independent,
      historyIdentity,
    ]
    const result = admitObjectWikiUnits(population, 20, identity)
    const selected = ids(result.selected)
    expect(selected).toContain('independent-a')
    expect(selected).toContain('independent-b')
    expect(selected).toContain('historical-identity')
    expect(selected).not.toContain('singleton')
    expect(selected).not.toContain('same-0')
    expect(
      result.selectedGroups.filter((group) => group.some((entry) => entry.head !== null))
    ).toHaveLength(10)
    expect(
      result.selectedGroups.filter((group) => group.every((entry) => entry.head === null))
    ).toHaveLength(10)
    expect(
      ids([...result.selected, ...result.currentTail, ...result.historicalTail]).sort()
    ).toEqual(ids(population).sort())
  })

  it('returns unused identity reservation to ordinary order and discloses every omitted group member', () => {
    const first = work('first', '2026-03-01T00:00:00.000Z')
    const second = work('second', '2026-02-01T00:00:00.000Z')
    const old = work('old', '2026-01-01T00:00:00.000Z')
    const oldCopy = { ...old, assertion: { ...old.assertion, unit_id: 'old-copy' } }
    const result = admitObjectWikiUnits([old, second, first, oldCopy], 2, identity)
    expect(ids(result.selected)).toEqual(['first', 'second'])
    expect(ids(result.currentTail)).toEqual(['old', 'old-copy'])
    expect(result.historicalTail).toEqual([])
  })

  it('classifies a mixed group as current while retaining its historical member', () => {
    const current = unit('current', 'Same assertion', '2025-01-01T00:00:00.000Z')
    const historical = { ...unit('historical', 'Same assertion'), head: null }
    const otherHistory = { ...unit('other-history', 'Different assertion'), head: null }
    const result = admitObjectWikiUnits([current, historical, otherHistory], 2)
    expect(result.selectedGroups).toHaveLength(2)
    expect(ids(result.selected)).toEqual(['historical', 'other-history', 'current'])
    expect(result.currentTail).toEqual([])
    expect(result.historicalTail).toEqual([])
    // With one slot, the unchanged proportional split assigns it to the one historical group.
    // Both members of the mixed group therefore appear together in the CURRENT omission tail.
    const limited = admitObjectWikiUnits([current, historical, otherHistory], 1)
    expect(ids(limited.selected)).toEqual(['other-history'])
    expect(ids(limited.currentTail)).toEqual(['historical', 'current'])
    expect(limited.historicalTail).toEqual([])
  })
})
