import {
  findByRef,
  formatWorkItemForCli,
  mapPriority,
  mapSeverity,
  mapStatus,
  mapType,
  mergeWorkItems,
  resolveField,
  statusCoverage,
  upsertObservation,
  type StatusVocabulary,
  type WorkItem,
  type WorkItemObservation,
} from '../src/index.js'
import { describe, expect, it } from 'vitest'

/**
 * DEV-603's exit proofs: source-aware upsert, dedupe, merge, and status coverage.
 *
 * Each test targets a failure that ships easily and hides afterwards — a title-based dedupe that
 * fuses two issues, a sync that reverts a person's correction, and a status coercion that makes a
 * board look complete while counting the wrong things as done.
 *
 * The suite lives beside the domain because `scripts/plugin-platform/boundary.mjs` forbids
 * dev-control's vocabulary — `WorkItem` among it — in generic platform paths, and it is right to:
 * work items are this plugin's domain, not the platform's. Keeping the module in
 * `packages/plugin-contracts` would have meant renaming the concept to dodge a boundary rather than
 * placing the code where it belongs. See the PR for how this suite reaches CI.
 */
const T0 = Date.parse('2026-09-08T14:00:00.000Z')
const MINUTE = 60_000

const VOCABULARY: StatusVocabulary = {
  bySource: {
    manual: { open: 'open', done: 'done' },
    sara: { open: 'open', in_progress: 'in_progress', done: 'done' },
    github: { open: 'open', closed: 'done' },
    custom: {},
  },
  typeBySource: {
    manual: { task: 'task', bug: 'bug', feature: 'feature', incident: 'incident' },
    sara: { task: 'task', defect: 'bug', feature: 'feature', incident: 'incident' },
    github: { issue: 'task', bug: 'bug', enhancement: 'feature' },
    custom: {},
  },
  severityBySource: {
    manual: { none: 'none', low: 'low', medium: 'medium', high: 'high', critical: 'critical' },
    sara: { none: 'none', minor: 'low', major: 'high', critical: 'critical' },
    github: { none: 'none', low: 'low', medium: 'medium', high: 'high', critical: 'critical' },
    custom: {},
  },
  priorityBySource: {
    manual: { none: 'none', low: 'low', medium: 'medium', high: 'high', urgent: 'urgent' },
    sara: { p4: 'low', p3: 'medium', p2: 'high', p1: 'urgent' },
    github: { low: 'low', medium: 'medium', high: 'high', urgent: 'urgent' },
    custom: {},
  },
}
let counter = 0
const newId = () => `item-${(counter += 1)}`
const observe = (
  source: 'manual' | 'sara' | 'github' | 'custom',
  externalId: string,
  title: string,
  rawStatus: string,
  observedAtMs = T0,
  classification: Pick<WorkItemObservation, 'rawType' | 'rawSeverity' | 'rawPriority'> = {}
): WorkItemObservation => ({
  ref: { source, externalId },
  title,
  rawStatus,
  observedAtMs,
  ...classification,
})

describe('source-aware upsert and dedupe', () => {
  it('updates in place for the same source reference', () => {
    counter = 0
    const first = upsertObservation(
      [],
      observe('github', '42', 'Fix login', 'open'),
      VOCABULARY,
      newId
    )
    const second = upsertObservation(
      first,
      observe('github', '42', 'Fix login flow', 'closed', T0 + MINUTE),
      VOCABULARY,
      newId
    )
    expect(second).toHaveLength(1)
    expect(second[0].title.value).toBe('Fix login flow')
    expect(second[0].status.value).toBe('done')
  })

  it('does not fuse two sources that merely look alike', () => {
    counter = 0
    const items = [
      observe('github', '42', 'Fix login', 'open'),
      observe('sara', 'AU-7', 'Fix login', 'open'),
    ].reduce<readonly WorkItem[]>(
      (accumulator, observation) => upsertObservation(accumulator, observation, VOCABULARY, newId),
      []
    )
    // Identical titles, different identities: two items, not one.
    expect(items).toHaveLength(2)
    expect(findByRef(items, { source: 'github', externalId: '42' })?.id).not.toBe(
      findByRef(items, { source: 'sara', externalId: 'AU-7' })?.id
    )
  })
})

describe('a person edit outranks a sync', () => {
  it('does not let a newer automated observation revert a manual value', () => {
    const manual = { value: 'Corrected title', source: 'manual' as const, observedAtMs: T0 }
    const sync = { value: 'Stale title', source: 'github' as const, observedAtMs: T0 + MINUTE }
    expect(resolveField(manual, sync)).toEqual(manual)
  })

  it('still lets a later manual edit win, and keeps recency between automated sources', () => {
    const github = { value: 'From GitHub', source: 'github' as const, observedAtMs: T0 }
    const manual = { value: 'From a person', source: 'manual' as const, observedAtMs: T0 + MINUTE }
    expect(resolveField(github, manual)).toEqual(manual)

    const sara = { value: 'From SARA', source: 'sara' as const, observedAtMs: T0 + 2 * MINUTE }
    expect(resolveField(github, sara)).toEqual(sara)
  })
})

describe('status mapping and coverage', () => {
  it('maps a known status and leaves an unknown one unknown', () => {
    expect(mapStatus(VOCABULARY, 'github', 'closed')).toBe('done')
    expect(mapStatus(VOCABULARY, 'github', 'triage')).toBe('unknown')
    expect(mapStatus(VOCABULARY, 'custom', 'anything')).toBe('unknown')
  })

  it('reports which raw statuses did not map, not just how many', () => {
    counter = 0
    const items = [
      observe('github', '1', 'A', 'open'),
      observe('github', '2', 'B', 'triage'),
      observe('custom', '3', 'C', 'wontfix'),
      observe('custom', '4', 'D', 'wontfix'),
    ].reduce<readonly WorkItem[]>(
      (accumulator, observation) => upsertObservation(accumulator, observation, VOCABULARY, newId),
      []
    )
    const coverage = statusCoverage(items)
    expect(coverage).toMatchObject({ total: 4, mapped: 1, unknown: 3 })
    // The strings are what let someone close the gap instead of guessing at it.
    expect(coverage.unmappedRawStatuses).toEqual(['triage', 'wontfix'])
  })
})

describe('type, severity, and priority classification', () => {
  it('maps each source vocabulary without guessing unknown values', () => {
    expect(mapType(VOCABULARY, 'github', 'enhancement')).toBe('feature')
    expect(mapSeverity(VOCABULARY, 'sara', 'major')).toBe('high')
    expect(mapPriority(VOCABULARY, 'sara', 'p1')).toBe('urgent')
    expect(mapType(VOCABULARY, 'custom', 'story')).toBe('unknown')
    expect(mapSeverity(VOCABULARY, 'github', 'catastrophic')).toBe('unknown')
    expect(mapPriority(VOCABULARY, 'github', 'whenever')).toBe('unknown')
  })

  it('upserts source classifications and preserves fields an observation omits', () => {
    counter = 0
    const first = upsertObservation(
      [],
      observe('github', '42', 'Fix login', 'open', T0, {
        rawType: 'bug',
        rawSeverity: 'high',
        rawPriority: 'urgent',
      }),
      VOCABULARY,
      newId
    )
    expect(first[0]).toMatchObject({
      type: { value: 'bug', source: 'github' },
      severity: { value: 'high', source: 'github' },
      priority: { value: 'urgent', source: 'github' },
      rawType: 'bug',
      rawSeverity: 'high',
      rawPriority: 'urgent',
    })

    const withoutClassification = upsertObservation(
      first,
      observe('github', '42', 'Fix login flow', 'open', T0 + MINUTE),
      VOCABULARY,
      newId
    )
    expect(withoutClassification[0]).toMatchObject({
      type: first[0].type,
      severity: first[0].severity,
      priority: first[0].priority,
      rawType: 'bug',
      rawSeverity: 'high',
      rawPriority: 'urgent',
    })
  })

  it('applies manual authority independently to each classified field', () => {
    counter = 0
    const manual = upsertObservation(
      [],
      observe('manual', 'local-1', 'Fix login', 'open', T0, {
        rawType: 'incident',
        rawSeverity: 'critical',
        rawPriority: 'urgent',
      }),
      VOCABULARY,
      newId
    )
    const merged = mergeWorkItems(
      [
        ...manual,
        ...upsertObservation(
          [],
          observe('github', '42', 'Fix login', 'open', T0 + MINUTE, {
            rawType: 'bug',
            rawSeverity: 'low',
            rawPriority: 'low',
          }),
          VOCABULARY,
          newId
        ),
      ],
      manual[0].id,
      'item-2'
    )
    expect(Array.isArray(merged)).toBe(true)
    if (!Array.isArray(merged)) return
    expect(merged[0]).toMatchObject({
      type: { value: 'incident', source: 'manual' },
      severity: { value: 'critical', source: 'manual' },
      priority: { value: 'urgent', source: 'manual' },
      rawType: 'incident',
      rawSeverity: 'critical',
      rawPriority: 'urgent',
    })
  })
})

describe('links and the CLI projection', () => {
  it('keeps source-attributed links unique across upsert and deliberate merge', () => {
    counter = 0
    const githubLink = { source: 'github' as const, label: 'Issue 42', url: 'https://git/42' }
    const first = upsertObservation(
      [],
      { ...observe('github', '42', 'Fix login', 'open'), links: [githubLink, githubLink] },
      VOCABULARY,
      newId
    )
    const second = upsertObservation(
      [],
      {
        ...observe('sara', 'AU-7', 'Fix login', 'open'),
        links: [{ source: 'sara', label: 'SARA item', url: 'https://sara/AU-7' }],
      },
      VOCABULARY,
      newId
    )
    const merged = mergeWorkItems([...first, ...second], first[0].id, second[0].id)
    expect(Array.isArray(merged)).toBe(true)
    if (!Array.isArray(merged)) return
    expect(merged[0].links).toEqual([
      githubLink,
      { source: 'sara', label: 'SARA item', url: 'https://sara/AU-7' },
    ])
  })

  it('renders a stable line and makes missing classifications explicit', () => {
    counter = 0
    const items = upsertObservation(
      [],
      {
        ...observe('github', '42', 'Fix login', 'open'),
        links: [{ source: 'github', label: 'Issue 42', url: 'https://git/42' }],
      },
      VOCABULARY,
      newId
    )
    expect(formatWorkItemForCli(items[0])).toBe(
      '[open] Fix login (item-1) type=unknown severity=unknown priority=unknown links=https://git/42'
    )
  })
})

describe('merging is deliberate and survives the next sync', () => {
  it('carries both references, so either source lands on the merged item', () => {
    counter = 0
    const items = [
      observe('github', '42', 'Fix login', 'open'),
      observe('sara', 'AU-7', 'Fix login', 'open'),
    ].reduce<readonly WorkItem[]>(
      (accumulator, observation) => upsertObservation(accumulator, observation, VOCABULARY, newId),
      []
    )
    const merged = mergeWorkItems(items, items[0].id, items[1].id)
    expect(Array.isArray(merged)).toBe(true)
    if (!Array.isArray(merged)) return
    expect(merged).toHaveLength(1)
    expect(merged[0].refs).toHaveLength(2)

    // The next observation from the absorbed source updates the merged item rather than
    // resurrecting the one that disappeared.
    const after = upsertObservation(
      merged,
      observe('sara', 'AU-7', 'Fix login flow', 'done', T0 + MINUTE),
      VOCABULARY,
      newId
    )
    expect(after).toHaveLength(1)
    expect(after[0].status.value).toBe('done')
  })

  it('refuses to merge an item with itself or with something unknown', () => {
    counter = 0
    const items = upsertObservation([], observe('github', '42', 'A', 'open'), VOCABULARY, newId)
    expect(mergeWorkItems(items, items[0].id, items[0].id)).toBe('SAME_ITEM')
    expect(mergeWorkItems(items, items[0].id, 'nope')).toBe('UNKNOWN_ITEM')
  })
})
