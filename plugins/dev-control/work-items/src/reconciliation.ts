import type { WorkItem, WorkItemSource } from './index.js'

/**
 * Development reconciliation: what a source says now, against what we hold.
 *
 * Reconciliation is where a system is most tempted to act on an absence. An item we know about is
 * missing from today's sync — was it deleted, or did the sync simply not mention it? Those are
 * different facts, and only one of them justifies doing anything. **Absence is evidence only when
 * the sync that produced it was complete**, so a window that admits it was partial can never yield a
 * gap; it yields `unverifiable`, which is a finding about our knowledge rather than about the item.
 *
 * Nothing here deletes, merges or corrects. Every outcome is a finding someone or something else
 * acts on, because the failure mode of an automatic reconciler is silent and one-directional: it
 * removes what it could not see, and what it could not see is exactly what it had no information
 * about.
 *
 * Staleness reuses the vocabulary of the session projection — `stale` says the source has gone quiet
 * for longer than its cadence and may come back, `lost` says enough cadences have passed that
 * waiting is no longer the reasonable reading. Two modules describing the same idea with different
 * words is how a product ends up with two answers to one question.
 */

export type ReconciliationKind =
  | 'drift'
  | 'stale'
  | 'lost'
  | 'gap'
  | 'unverifiable'
  | 'command_drift'
  | 'target_drift'
  | 'missing_worktree'
  | 'ambiguity'

export type ReconciliationSubject = WorkItemSource | 'command' | 'worktree' | 'reconciliation'

export interface ReconciliationOpenPoint {
  readonly key: string
  readonly subject: string
  readonly candidates: readonly string[]
}

export interface ReconciliationFinding {
  readonly kind: ReconciliationKind
  readonly itemId: string
  readonly source: ReconciliationSubject
  readonly detail: string
  readonly openPoint?: ReconciliationOpenPoint
}

export interface CommandTargetEvidence {
  readonly commandId: string
  readonly expectedTargetId: string
  readonly expectedPayloadSha256: string
  readonly applicationRequired: boolean
  readonly observed: null | {
    readonly targetId: string
    readonly payloadSha256: string
    readonly applied: boolean
  }
}

export interface WorktreeEvidence {
  readonly worktreeId: string
  readonly expectedPath: string
  readonly observedPath: string | null
}

export interface AmbiguityEvidence {
  readonly subject: string
  readonly candidateIds: readonly string[]
}

export interface DevelopmentEvidence {
  readonly commands?: readonly CommandTargetEvidence[]
  readonly worktrees?: readonly WorktreeEvidence[]
  readonly ambiguities?: readonly AmbiguityEvidence[]
}

/**
 * One source's report of what it currently holds.
 *
 * `complete` is the load-bearing field. A paged fetch that stopped early, a rate-limited crawl, a
 * search that matched a filter — all of them produce an id list that looks exactly like a complete
 * one and means something entirely different.
 */
export interface SyncWindow {
  readonly source: WorkItemSource
  readonly complete: boolean
  /** External ids the source reported in this window. */
  readonly observedIds: readonly string[]
  readonly observedAtMs: number
  /** Latest title and raw status per external id, for drift detection. Optional. */
  readonly observedFields?: ReadonlyMap<
    string,
    { readonly title: string; readonly rawStatus: string }
  >
  /** How often this source is expected to report. Used for stale and lost. */
  readonly cadenceMs: number
}

/** After how many missed cadences a quiet source stops being stale and is called lost. */
export const LOST_AFTER_CADENCES = 4

const refFor = (item: WorkItem, source: WorkItemSource): string | null =>
  item.refs.find((ref) => ref.source === source)?.externalId ?? null

/**
 * Compares what we hold against each source's window.
 *
 * An item is only ever judged against a source it actually carries a reference for: a work item that
 * GitHub never knew about is not missing from GitHub, and reporting it as a gap there would fill the
 * findings with absences that were never presences.
 */
export const reconcile = (
  items: readonly WorkItem[],
  windows: readonly SyncWindow[],
  nowMs: number,
  evidence: DevelopmentEvidence = {}
): readonly ReconciliationFinding[] => {
  const findings: ReconciliationFinding[] = []
  for (const window of windows) {
    const observed = new Set(window.observedIds)
    const silentFor = nowMs - window.observedAtMs
    for (const item of items) {
      const externalId = refFor(item, window.source)
      if (externalId === null) continue

      if (!observed.has(externalId)) {
        findings.push(
          window.complete
            ? {
                kind: 'gap',
                itemId: item.id,
                source: window.source,
                detail: `${window.source} reported a complete window without ${externalId}; it is no longer there`,
              }
            : {
                kind: 'unverifiable',
                itemId: item.id,
                source: window.source,
                detail: `${externalId} was absent from an incomplete ${window.source} window; absence proves nothing here`,
              }
        )
        continue
      }

      const fields = window.observedFields?.get(externalId)
      if (fields !== undefined) {
        if (fields.title !== item.title.value) {
          findings.push({
            kind: 'drift',
            itemId: item.id,
            source: window.source,
            detail: `title differs: we hold "${item.title.value}" (${item.title.source}), ${window.source} reports "${fields.title}"`,
          })
        }
        if (fields.rawStatus !== item.rawStatus) {
          findings.push({
            kind: 'drift',
            itemId: item.id,
            source: window.source,
            detail: `status differs: we hold "${item.rawStatus}", ${window.source} reports "${fields.rawStatus}"`,
          })
        }
      }
    }

    if (silentFor >= window.cadenceMs) {
      const covered = items.filter((item) => refFor(item, window.source) !== null)
      for (const item of covered) {
        findings.push({
          kind: silentFor >= window.cadenceMs * LOST_AFTER_CADENCES ? 'lost' : 'stale',
          itemId: item.id,
          source: window.source,
          detail: `${window.source} has not reported for ${silentFor}ms against a cadence of ${window.cadenceMs}ms`,
        })
      }
    }
  }
  for (const command of evidence.commands ?? []) {
    if (command.observed === null) {
      findings.push({
        kind: 'command_drift',
        itemId: command.commandId,
        source: 'command',
        detail: `command ${command.commandId} has no observed result for target ${command.expectedTargetId}`,
      })
      continue
    }
    if (command.observed.targetId !== command.expectedTargetId) {
      findings.push({
        kind: 'target_drift',
        itemId: command.commandId,
        source: 'command',
        detail: `command ${command.commandId} targeted ${command.observed.targetId}; expected ${command.expectedTargetId}`,
      })
    }
    if (
      command.observed.payloadSha256 !== command.expectedPayloadSha256 ||
      (command.applicationRequired && !command.observed.applied)
    ) {
      findings.push({
        kind: 'command_drift',
        itemId: command.commandId,
        source: 'command',
        detail:
          command.observed.payloadSha256 !== command.expectedPayloadSha256
            ? `command ${command.commandId} payload hash differs from the expected hash`
            : `command ${command.commandId} was delivered but is not applied`,
      })
    }
  }
  for (const worktree of evidence.worktrees ?? []) {
    if (worktree.observedPath === null) {
      findings.push({
        kind: 'missing_worktree',
        itemId: worktree.worktreeId,
        source: 'worktree',
        detail: `worktree ${worktree.worktreeId} is missing from ${worktree.expectedPath}`,
      })
    } else if (worktree.observedPath !== worktree.expectedPath) {
      findings.push({
        kind: 'target_drift',
        itemId: worktree.worktreeId,
        source: 'worktree',
        detail: `worktree ${worktree.worktreeId} is at ${worktree.observedPath}; expected ${worktree.expectedPath}`,
      })
    }
  }
  for (const ambiguity of evidence.ambiguities ?? []) {
    const candidates = [...new Set(ambiguity.candidateIds)].sort()
    if (candidates.length <= 1) continue
    findings.push({
      kind: 'ambiguity',
      itemId: ambiguity.subject,
      source: 'reconciliation',
      detail: `${ambiguity.subject} has ${candidates.length} possible targets; no target was chosen`,
      openPoint: {
        key: `reconciliation:${ambiguity.subject}`,
        subject: ambiguity.subject,
        candidates,
      },
    })
  }
  return findings
}

export interface ReconciliationSummary {
  readonly byKind: Readonly<Record<ReconciliationKind, number>>
  /** Sources whose latest window was incomplete. Nothing they omitted can be concluded from. */
  readonly incompleteSources: readonly WorkItemSource[]
  /**
   * True only when every window was complete. A caller acting on gaps — closing items, notifying —
   * must check this first, because the gaps from an incomplete run are indistinguishable from the
   * ones it never saw.
   */
  readonly safeToActOnGaps: boolean
  /** False while any finding still requires a choice or correction. */
  readonly safeToApplyReconciliation: boolean
  readonly openPoints: readonly ReconciliationOpenPoint[]
}

export const summariseReconciliation = (
  findings: readonly ReconciliationFinding[],
  windows: readonly SyncWindow[]
): ReconciliationSummary => {
  const byKind: Record<ReconciliationKind, number> = {
    drift: 0,
    stale: 0,
    lost: 0,
    gap: 0,
    unverifiable: 0,
    command_drift: 0,
    target_drift: 0,
    missing_worktree: 0,
    ambiguity: 0,
  }
  for (const finding of findings) byKind[finding.kind] += 1
  const incompleteSources = windows
    .filter((window) => !window.complete)
    .map((window) => window.source)
  return {
    byKind,
    incompleteSources,
    safeToActOnGaps: incompleteSources.length === 0,
    safeToApplyReconciliation: findings.length === 0 && incompleteSources.length === 0,
    openPoints: findings.flatMap((finding) =>
      finding.openPoint === undefined ? [] : [finding.openPoint]
    ),
  }
}
