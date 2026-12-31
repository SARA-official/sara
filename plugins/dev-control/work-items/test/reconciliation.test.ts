import { describe, expect, it } from 'vitest'

import {
  LOST_AFTER_CADENCES,
  reconcile,
  summariseReconciliation,
  type DevelopmentEvidence,
  type SyncWindow,
} from '../src/reconciliation.js'
import type { WorkItem } from '../src/index.js'

/**
 * DEV-606's exit proofs: stale/lost, drift, and source-gap reconciliation.
 *
 * The sharpest one is the gap, because it is the finding a system acts on destructively. An item
 * missing from a sync is only missing if the sync could have shown it — so the same absence must
 * produce a different finding depending on whether the window admitted it was partial. These tests
 * assert exactly that asymmetry, not merely that some finding appears.
 */
const T0 = Date.parse('2026-09-09T08:00:00.000Z')
const MINUTE = 60_000
const CADENCE = 15 * MINUTE

const item = (
  id: string,
  externalId: string,
  title = 'Fix login',
  rawStatus = 'open'
): WorkItem => ({
  id,
  refs: [{ source: 'github', externalId }],
  title: { value: title, source: 'github', observedAtMs: T0 },
  status: { value: 'open', source: 'github', observedAtMs: T0 },
  rawStatus,
})
const window = (overrides: Partial<SyncWindow> = {}): SyncWindow => ({
  source: 'github',
  complete: true,
  observedIds: ['42'],
  observedAtMs: T0,
  cadenceMs: CADENCE,
  ...overrides,
})

describe('an absence means something only when the window was complete', () => {
  it('reports a gap when a complete window omits an item we hold', () => {
    const findings = reconcile([item('i1', '42')], [window({ observedIds: [] })], T0)
    expect(findings.map((finding) => finding.kind)).toEqual(['gap'])
    expect(findings[0].detail).toMatch(/no longer there/u)
  })

  it('reports the same absence as unverifiable when the window was incomplete', () => {
    const findings = reconcile(
      [item('i1', '42')],
      [window({ observedIds: [], complete: false })],
      T0
    )
    expect(findings.map((finding) => finding.kind)).toEqual(['unverifiable'])
    expect(findings[0].detail).toMatch(/absence proves nothing/u)
    // The item is not reported as gone, because nothing here shows it is.
    expect(findings.some((finding) => finding.kind === 'gap')).toBe(false)
  })

  it('does not judge an item against a source that never carried it', () => {
    const saraOnly: WorkItem = {
      ...item('i2', 'ignored'),
      refs: [{ source: 'sara', externalId: 'AU-7' }],
    }
    expect(reconcile([saraOnly], [window({ observedIds: [] })], T0)).toEqual([])
  })
})

describe('drift is surfaced, never resolved', () => {
  it('names both sides for a title and a status that disagree', () => {
    const findings = reconcile(
      [item('i1', '42', 'Fix login', 'open')],
      [
        window({
          observedFields: new Map([['42', { title: 'Fix login flow', rawStatus: 'closed' }]]),
        }),
      ],
      T0
    )
    expect(findings.map((finding) => finding.kind)).toEqual(['drift', 'drift'])
    expect(findings[0].detail).toMatch(
      /we hold "Fix login" \(github\), github reports "Fix login flow"/u
    )
    expect(findings[1].detail).toMatch(/we hold "open", github reports "closed"/u)
  })

  it('is silent when the source agrees with what we hold', () => {
    const findings = reconcile(
      [item('i1', '42', 'Fix login', 'open')],
      [window({ observedFields: new Map([['42', { title: 'Fix login', rawStatus: 'open' }]]) })],
      T0
    )
    expect(findings).toEqual([])
  })
})

describe('a quiet source becomes stale, then lost', () => {
  it('crosses each threshold at its cadence', () => {
    const items = [item('i1', '42')]
    const quiet = (silentFor: number) => reconcile(items, [window()], T0 + silentFor)

    expect(quiet(CADENCE - 1)).toEqual([])
    expect(quiet(CADENCE).map((finding) => finding.kind)).toEqual(['stale'])
    expect(quiet(CADENCE * LOST_AFTER_CADENCES - 1).map((finding) => finding.kind)).toEqual([
      'stale',
    ])
    expect(quiet(CADENCE * LOST_AFTER_CADENCES).map((finding) => finding.kind)).toEqual(['lost'])
  })
})

describe('command and target drift', () => {
  const command = (
    overrides: Partial<NonNullable<DevelopmentEvidence['commands']>[number]> = {}
  ): NonNullable<DevelopmentEvidence['commands']>[number] => ({
    commandId: 'command-1',
    expectedTargetId: 'host-a',
    expectedPayloadSha256: 'a'.repeat(64),
    applicationRequired: true,
    observed: {
      targetId: 'host-a',
      payloadSha256: 'a'.repeat(64),
      applied: true,
    },
    ...overrides,
  })

  it('distinguishes a missing result, a wrong target, a changed payload and delivered-only state', () => {
    const findings = reconcile([], [], T0, {
      commands: [
        command({ commandId: 'missing', observed: null }),
        command({
          commandId: 'wrong-target',
          observed: { targetId: 'host-b', payloadSha256: 'a'.repeat(64), applied: true },
        }),
        command({
          commandId: 'wrong-payload',
          observed: { targetId: 'host-a', payloadSha256: 'b'.repeat(64), applied: true },
        }),
        command({
          commandId: 'not-applied',
          observed: { targetId: 'host-a', payloadSha256: 'a'.repeat(64), applied: false },
        }),
      ],
    })
    expect(findings.map(({ kind, itemId }) => [kind, itemId])).toEqual([
      ['command_drift', 'missing'],
      ['target_drift', 'wrong-target'],
      ['command_drift', 'wrong-payload'],
      ['command_drift', 'not-applied'],
    ])
    expect(findings[3]?.detail).toMatch(/delivered but is not applied/u)
  })

  it('emits no finding for the measured command and target state', () => {
    expect(reconcile([], [], T0, { commands: [command()] })).toEqual([])
  })
})

describe('worktree and ambiguity evidence', () => {
  it('keeps a missing worktree distinct from a path mismatch', () => {
    const findings = reconcile([], [], T0, {
      worktrees: [
        { worktreeId: 'missing', expectedPath: '/work/missing', observedPath: null },
        { worktreeId: 'moved', expectedPath: '/work/expected', observedPath: '/work/actual' },
      ],
    })
    expect(findings.map(({ kind }) => kind)).toEqual(['missing_worktree', 'target_drift'])
    expect(findings[0]?.detail).toContain('/work/missing')
    expect(findings[1]?.detail).toContain('/work/actual')
  })

  it('turns multiple candidates into a deterministic open point without choosing one', () => {
    const findings = reconcile([], [], T0, {
      ambiguities: [
        { subject: 'work-item-42', candidateIds: ['target-b', 'target-a', 'target-b'] },
        { subject: 'unambiguous', candidateIds: ['target-a'] },
      ],
    })
    expect(findings).toEqual([
      {
        kind: 'ambiguity',
        itemId: 'work-item-42',
        source: 'reconciliation',
        detail: 'work-item-42 has 2 possible targets; no target was chosen',
        openPoint: {
          key: 'reconciliation:work-item-42',
          subject: 'work-item-42',
          candidates: ['target-a', 'target-b'],
        },
      },
    ])
    const summary = summariseReconciliation(findings, [])
    expect(summary.openPoints).toEqual([findings[0]?.openPoint])
    expect(summary.safeToApplyReconciliation).toBe(false)
  })
})

describe('the summary tells a caller whether it may act', () => {
  it('refuses to call gaps actionable while any window was incomplete', () => {
    const windows = [
      window({ observedIds: [] }),
      window({ source: 'sara', complete: false, observedIds: [] }),
    ]
    const findings = reconcile([item('i1', '42')], windows, T0)
    const summary = summariseReconciliation(findings, windows)
    expect(summary.byKind.gap).toBe(1)
    expect(summary.incompleteSources).toEqual(['sara'])
    // A gap exists, and acting on gaps is still unsafe: another source could not be seen fully.
    expect(summary.safeToActOnGaps).toBe(false)
    expect(summary.safeToApplyReconciliation).toBe(false)
  })

  it('is safe only when every window was complete', () => {
    const windows = [window({ observedIds: [] })]
    const summary = summariseReconciliation(reconcile([item('i1', '42')], windows, T0), windows)
    expect(summary.safeToActOnGaps).toBe(true)
    expect(summary.safeToApplyReconciliation).toBe(false)
    expect(summary.byKind).toMatchObject({ gap: 1, unverifiable: 0 })
  })

  it('allows application only when no finding or incomplete source remains', () => {
    const summary = summariseReconciliation([], [window()])
    expect(summary.safeToActOnGaps).toBe(true)
    expect(summary.safeToApplyReconciliation).toBe(true)
    expect(summary.openPoints).toEqual([])
  })
})
