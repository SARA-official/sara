/**
 * The mapping between what the backend really emits and what the panes read.
 *
 * The rows below are shaped like the ones the backend actually writes — verified against
 * `capabilityHandoffSemanticFields`, `evidenceResearchHandoffSemanticFields`, the canonical runtime
 * projection and the `ai_context_enabled` column — so a backend rename breaks a test here rather
 * than quietly emptying a card.
 */

import { describe, expect, it } from 'vitest'

import { toChatMessageView, toChatSourceViews } from '../chat-read-model'
import {
  isDecidedWriteProposal,
  normalizeMessageParams,
  readCompactionDisclosure,
  readEvidenceResearchRunId,
  readMessageCoverage,
  readWriteProposal,
} from '../message-params'

const PROPOSAL = {
  schema: 'sara.chat.controlled-write-proposal.v1',
  id: 'proposal-1',
  status: 'awaiting_confirmation',
  risk: 'destructive',
  capability: { id: 'cap', version: '1' },
  target: { provider_key: 'hubspot', resource_key: 'contact', action_key: 'delete' },
  preview: { summary: 'Removes the contact', changes: [], warnings: [], affected_refs: [] },
  proposal_hash: 'hash-1',
  command_id: null,
  expires_at: '2026-08-12T10:00:00.000Z',
  confirmed_at: null,
  cancelled_at: null,
  created_at: '2026-08-12T09:00:00.000Z',
  updated_at: '2026-08-12T09:00:00.000Z',
}

const READ_COMPACTION = {
  state: 'compacted' as const,
  generation: 1,
  read_count: 3,
  source_count: 6,
  originals_retained: true as const,
}

function canonicalRuntime(overrides: Record<string, unknown> = {}) {
  return {
    runtime_trace: {
      status: 'complete',
      currentLabel: null,
      currentToolName: null,
      currentPhase: 'completed',
      log: [],
      canonical_runtime: {
        schema: 'sara.chat.canonical-runtime-state.v1',
        state: 'completed',
        title: 'Evidence research',
        detail: null,
        coverage_gaps: [],
        partial: false,
        cancellable: false,
        write_proposals: [],
        ...overrides,
      },
    },
  }
}

describe('context participation', () => {
  it('reads the column rather than a parameter the backend never sends', () => {
    expect(normalizeMessageParams({ ai_context_enabled: false }, {}).aiContextEnabled).toBe(false)
    expect(normalizeMessageParams({ ai_context_enabled: true }, {}).aiContextEnabled).toBe(true)
  })

  it('leaves the name absent when the row predates the column', () => {
    expect(normalizeMessageParams({}, {})).not.toHaveProperty('aiContextEnabled')
  })
})

describe('run identity', () => {
  it('keeps the one parameter the backend does emit', () => {
    expect(normalizeMessageParams({}, { runId: 'run-1' }).runId).toBe('run-1')
  })

  it('reads an evidence research run off the attachment projection', () => {
    const row = {
      semantic_type: 'evidence_research_handoff',
      attachments: [{ type: 'evidence_research', ref_id: 'run-7', created_at: '2026-08-12' }],
    }

    expect(readEvidenceResearchRunId(row)).toBe('run-7')
    expect(normalizeMessageParams(row, {}).runId).toBe('run-7')
  })

  it('falls back to the synthetic source marker the handoff writes', () => {
    const row = { sources: [{ kind: 'evidence_research_run', research_run_id: 'run-9' }] }
    expect(readEvidenceResearchRunId(row)).toBe('run-9')
  })

  it('reads a capability run off its own attachment', () => {
    const row = { attachments: [{ type: 'run', ref_id: 'run-3' }] }
    expect(readEvidenceResearchRunId(row)).toBeNull()
    expect(normalizeMessageParams(row, {}).runId).toBe('run-3')
  })
})

describe('run status', () => {
  it('translates the canonical runtime state into the frozen status vocabulary', () => {
    expect(normalizeMessageParams(canonicalRuntime({ state: 'active' }), {}).statusKey).toBe(
      'running'
    )
    expect(normalizeMessageParams(canonicalRuntime({ state: 'partial' }), {}).statusKey).toBe(
      'completed_with_warnings'
    )
    expect(normalizeMessageParams(canonicalRuntime({ state: 'needs_input' }), {}).statusKey).toBe(
      'needs_input'
    )
  })

  it('says nothing for a state this build does not know', () => {
    const params = normalizeMessageParams(canonicalRuntime({ state: 'future_state' }), {})
    expect(params).not.toHaveProperty('statusKey')
  })

  it('never overwrites a status the backend sent itself', () => {
    const params = normalizeMessageParams(canonicalRuntime({ state: 'active' }), {
      statusKey: 'queued',
    })
    expect(params.statusKey).toBe('queued')
  })
})

describe('counts', () => {
  it('counts the gaps the backend listed and nothing else', () => {
    const row = canonicalRuntime({ coverage_gaps: ['Postfach Vertrieb', 'Ablage 2023'] })
    expect(normalizeMessageParams(row, {}).gapCount).toBe(2)
  })

  it('counts only sources a reader could actually open', () => {
    const row = {
      ...canonicalRuntime(),
      sources: [
        { kind: 'evidence_research_run', research_run_id: 'run-9' },
        { title: 'Rahmenvertrag 2024' },
      ],
    }
    expect(normalizeMessageParams(row, {}).sourceCount).toBe(1)
  })

  it('drops the run pointer before ordinals are assigned', () => {
    const sources = toChatSourceViews([
      { kind: 'run_attachment', run_id: 'run-3' },
      { title: 'Rahmenvertrag 2024' },
    ])

    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ ordinal: 1, title: 'Rahmenvertrag 2024' })
  })
})

describe('read compaction disclosure', () => {
  it('maps only the five validated public fields and rejects absent or invalid data', () => {
    const row = canonicalRuntime({
      read_compaction: {
        ...READ_COMPACTION,
        private_checkpoint_note: 'do not expose',
        source_hash: 'do not expose',
      },
    })

    expect(readCompactionDisclosure(row)).toEqual(READ_COMPACTION)
    expect(toChatMessageView(row).readCompaction).toEqual(READ_COMPACTION)
    expect(readCompactionDisclosure(canonicalRuntime())).toBeNull()
    expect(readCompactionDisclosure(canonicalRuntime({ read_compaction: null }))).toBeNull()
    expect(
      readCompactionDisclosure(
        canonicalRuntime({ read_compaction: { ...READ_COMPACTION, generation: 0 } })
      )
    ).toEqual({ ...READ_COMPACTION, generation: 0 })

    for (const invalid of [
      { ...READ_COMPACTION, originals_retained: false },
      { ...READ_COMPACTION, state: 'reading' },
      { ...READ_COMPACTION, generation: -1 },
      { ...READ_COMPACTION, generation: 1.5 },
      { ...READ_COMPACTION, read_count: 1.5 },
      { ...READ_COMPACTION, source_count: Number.POSITIVE_INFINITY },
    ]) {
      expect(readCompactionDisclosure(canonicalRuntime({ read_compaction: invalid }))).toBeNull()
    }
  })
})

describe('controlled write proposal', () => {
  const row = { ...canonicalRuntime({ write_proposals: [PROPOSAL] }) }

  it('finds the proposal by its schema stamp', () => {
    expect(readWriteProposal(row)?.id).toBe('proposal-1')
    expect(readWriteProposal(canonicalRuntime({ write_proposals: [{ id: 'x' }] }))).toBeNull()
  })

  it('mirrors the backend gate rather than deciding it', () => {
    expect(normalizeMessageParams(row, {}).requiresConfirmation).toBe(true)

    const confirmed = canonicalRuntime({
      write_proposals: [{ ...PROPOSAL, status: 'confirmed', confirmed_at: '2026-08-12' }],
    })
    expect(normalizeMessageParams(confirmed, {}).requiresConfirmation).toBe(false)
    expect(normalizeMessageParams(confirmed, {}).isDecided).toBe(true)
  })

  it('reads the target type and the risk band as a consequence key', () => {
    const params = normalizeMessageParams(row, {})
    expect(params.targetType).toBe('contact')
    expect(params.consequenceKey).toBe('chat.write.consequence.destructive')
  })

  it('leaves the verb and the target identity absent — the backend names neither', () => {
    const params = normalizeMessageParams(row, {})
    expect(params).not.toHaveProperty('verbKey')
    expect(params).not.toHaveProperty('targetLabel')
  })

  it('treats every terminal status as decided', () => {
    expect(isDecidedWriteProposal({ ...PROPOSAL, status: 'expired' } as never)).toBe(true)
    expect(isDecidedWriteProposal(PROPOSAL as never)).toBe(false)
  })
})

describe('coverage', () => {
  it('reports partial coverage with the backend sentence and its gaps', () => {
    const coverage = readMessageCoverage(
      canonicalRuntime({
        partial: true,
        detail: 'Two mailboxes were not reachable.',
        coverage_gaps: ['Postfach Vertrieb'],
      })
    )

    expect(coverage).toEqual({
      status: 'partial',
      detail: 'Two mailboxes were not reachable.',
      gaps: ['Postfach Vertrieb'],
      read: null,
    })
  })

  it('reads a listed gap as partial even when the partial flag is unset', () => {
    expect(readMessageCoverage(canonicalRuntime({ coverage_gaps: ['Ablage'] }))?.status).toBe(
      'partial'
    )
  })

  it('makes no coverage claim for a row that carries no projection', () => {
    expect(readMessageCoverage({ id: 'm1' })).toBeNull()
  })

  /*
   * One wiki read returned 20 of 147 items, the adapter told the model and the
   * model told nobody. These counts are what the turn renders instead of waiting for a sentence.
   */
  it('carries the backend counts for an incomplete read', () => {
    const coverage = readMessageCoverage(
      canonicalRuntime({
        partial: true,
        read_coverage: {
          incomplete_read_count: 1,
          returned_count: 20,
          examined_count: 147,
          omitted_count: 127,
        },
      })
    )

    expect(coverage?.status).toBe('partial')
    expect(coverage?.read).toEqual({
      incompleteReadCount: 1,
      returnedCount: 20,
      examinedCount: 147,
      omittedCount: 127,
    })
  })

  it('reads counted omissions as partial even when the partial flag is unset', () => {
    expect(
      readMessageCoverage(
        canonicalRuntime({
          read_coverage: {
            incomplete_read_count: 1,
            returned_count: 20,
            examined_count: 147,
            omitted_count: 127,
          },
        })
      )?.status
    ).toBe('partial')
  })

  it('states no counts when a number is missing or the total is below what was delivered', () => {
    expect(
      readMessageCoverage(
        canonicalRuntime({
          partial: true,
          read_coverage: { incomplete_read_count: 1, returned_count: 20, examined_count: 147 },
        })
      )?.read
    ).toBeNull()
    expect(
      readMessageCoverage(
        canonicalRuntime({
          partial: true,
          read_coverage: {
            incomplete_read_count: 1,
            returned_count: 20,
            examined_count: 10,
            omitted_count: 0,
          },
        })
      )?.read
    ).toBeNull()
  })

  /*
   * The backend marks the turn partial off `incomplete_read_count`, so this side must not use a
   * stricter one. Dropping an omission of zero left the rail saying "partial coverage" with no
   * sentence under the answer -- the silent partial this disclosure exists to end.
   */
  it('keeps an incomplete read that states no omission, so the turn can still disclose it', () => {
    expect(
      readMessageCoverage(
        canonicalRuntime({
          partial: true,
          read_coverage: {
            incomplete_read_count: 1,
            returned_count: 20,
            examined_count: 20,
            omitted_count: 0,
          },
        })
      )?.read
    ).toEqual({
      incompleteReadCount: 1,
      returnedCount: 20,
      examinedCount: 20,
      omittedCount: 0,
    })
  })
})

describe('the mapped message view', () => {
  it('carries the adapted parameters, the coverage and the run through one mapping', () => {
    const view = toChatMessageView({
      id: 'message-1',
      thread_id: 'thread-1',
      role: 'assistant',
      content: null,
      semantic_type: 'evidence_research_handoff',
      message_key: 'chat.runtime.evidenceResearchHandoff',
      message_params: { runId: 'run-7' },
      ai_context_enabled: false,
      attachments: [{ type: 'evidence_research', ref_id: 'run-7' }],
      ...canonicalRuntime({ partial: true, coverage_gaps: ['Postfach Vertrieb'] }),
    })

    expect(view.messageParams).toMatchObject({
      runId: 'run-7',
      aiContextEnabled: false,
      gapCount: 1,
    })
    expect(view.coverage).toMatchObject({ status: 'partial' })
    expect(view.evidenceResearchRunId).toBe('run-7')
  })
})
