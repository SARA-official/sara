import { describe, expect, it, vi } from 'vitest'

import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'
import { callerSuppliedAnchorResolution, evidenceResearchSubjectHasNoMailMatches, resolveEvidenceResearchAnchors } from './TermAnchoring'

const planned = {
  question: 'Research the relationship between Alex Morgan and Example Company.',
  must_all_terms: [],
  should_any_terms: ['Alex Morgan', 'Morgan', 'Example Company', 'Example Company Ltd'],
} as never

function call(
  overrides: {
    kernel?: unknown
    synthesizer?: unknown
    childBinding?: EvidenceResearchChildBinding
  } = {}
) {
  return resolveEvidenceResearchAnchors({
    kernel: (overrides.kernel ?? {
      countTerms: vi.fn(async () => [
        { term: 'Alex Morgan', matches: 56_594 },
        { term: 'Morgan', matches: 68_434 },
        { term: 'Example Company', matches: 366 },
        { term: 'Example Company Ltd', matches: 203 },
      ]),
    }) as never,
    synthesizer: (overrides.synthesizer ?? {
      anchorTerms: vi.fn(async () => ['Example Company']),
    }) as never,
    tenantId: 'tenant-1',
    actorUserId: 'user-1',
    researchRunId: 'run-1',
    planned,
    ...(overrides.childBinding ? { childBinding: overrides.childBinding } : {}),
    signal: new AbortController().signal,
  })
}

describe('evidence research term anchoring', () => {
  it('only stops on complete subject zeros, preserving explicit evidence and unknowns', () => {
    const request = { question: 'Ludolf Schallmoser', should_any_terms: ['Schallmoser', 'Ludolf Schallmoser'] }
    const zero = request.should_any_terms.map(term => ({ term, matches: 0, is_workspace_identity: false }))
    expect(evidenceResearchSubjectHasNoMailMatches(request, zero)).toBe(true)
    expect(evidenceResearchSubjectHasNoMailMatches(request, [zero[0]!, { ...zero[1]!, matches: 1 }])).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches(request, [zero[0]!, { ...zero[1]!, matches: -1 }])).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches(request, [zero[0]!])).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ question: request.question }, [])).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ ...request, selected_message_ids: ['known-source'] }, zero)).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ ...request, selected_candidate_refs: ['email_message:known-source'] }, zero)).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ ...request,
      entities: [{ kind: 'email', value: 'subject@example.test', role: 'participant' }] }, zero)).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ ...request, entities: [
      { kind: 'email', value: 'subject@example.test', role: 'participant' },
      { kind: 'person', value: 'Unknown Person', role: 'participant' },
    ] }, zero)).toBe(false)
    expect(evidenceResearchSubjectHasNoMailMatches({ ...request, should_any_terms: [...request.should_any_terms, 'Owner'] },
      [...zero, { term: 'Owner', matches: 527, is_workspace_identity: true }])).toBe(true)
  })

  it('records all-zero mail subject counts without asking the anchor model to broaden them', async () => {
    const anchorTerms = vi.fn(async () => [])
    const result = await resolveEvidenceResearchAnchors({
      kernel: { countTerms: async () => [{ term: 'Schallmoser', matches: 0 }] },
      synthesizer: { anchorTerms }, planned: { question: 'Ludolf Schallmoser', should_any_terms: ['Schallmoser'] },
      tenantId: 'tenant-1', actorUserId: 'user-1', researchRunId: 'run-1', signal: new AbortController().signal,
    })
    expect(result.telemetry).toMatchObject({ outcome: 'subject_terms_zero', measured: [{ term: 'Schallmoser', matches: 0 }] })
    expect(result.anchors).toEqual([])
    expect(anchorTerms).not.toHaveBeenCalled()
  })

  it('shows the model what each term would actually match', async () => {
    // The failure this exists to prevent: Morgan matched 68,434 messages and
    // Example Company 366. OR-ed with no anchor, the 366 were 0.5% of the candidate set,
    // sat in 2023 behind years of recent mail, and the run reported that no
    // relationship existed at all.
    const anchorTerms = vi.fn(async () => ['Example Company'])
    const resolution = await call({ synthesizer: { anchorTerms } })

    expect(resolution.anchors).toEqual(['Example Company'])
    expect(resolution.telemetry.outcome).toBe('anchored')
    // vi.fn stubs declared without parameters record their calls as an empty
    // tuple, so the argument must be read through its real shape.
    const anchorCalls = anchorTerms.mock.calls as unknown as Array<
      [{ cardinality: Array<{ term: string; matches: number }>; corpusSize: number }]
    >
    const shown = anchorCalls[0]![0]
    expect(shown.cardinality).toContainEqual(
      expect.objectContaining({ term: 'Example Company', matches: 366 })
    )
    expect(shown.cardinality).toContainEqual(
      expect.objectContaining({ term: 'Morgan', matches: 68_434 })
    )
    expect(shown.corpusSize).toBe(68_434)
  })

  it('forwards the private child binding only to the model port', async () => {
    const childBinding = {
      schema: 'sara.evidence-research.child-binding.v1',
      tenant_id: '11111111-1111-4111-8111-111111111111',
      agent_id: '22222222-2222-4222-8222-222222222222',
      dispatch_id: '33333333-3333-4333-8333-333333333333',
      child_session_id: '44444444-4444-4444-8444-444444444444',
      child_run_id: '55555555-5555-4555-8555-555555555555',
      parent_session_id: '66666666-6666-4666-8666-666666666666',
      parent_run_id: '77777777-7777-4777-8777-777777777777',
      source_chat_turn_id: '88888888-8888-4888-8888-888888888888',
      requested_by_user_id: '99999999-9999-4999-8999-999999999999',
      capability_graph_snapshot_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      data_scopes: ['email.read'],
      budget_reserved: { input_tokens: 100, output_tokens: 200, tool_calls: 1, cost_micros: 10 },
      deadline_at: '2026-10-06T05:00:00.000Z',
    } satisfies EvidenceResearchChildBinding
    const anchorTerms = vi.fn(async () => ['Example Company'])
    const countTerms = vi.fn(async () => [{ term: 'Example Company', matches: 366 }])

    await call({ childBinding, kernel: { countTerms }, synthesizer: { anchorTerms } })

    const anchorCalls = anchorTerms.mock.calls as unknown as Array<[{ childBinding?: unknown }]>
    const cardinalityCalls = countTerms.mock.calls as unknown as Array<[Record<string, unknown>]>
    expect(anchorCalls[0]![0].childBinding).toEqual(childBinding)
    expect(cardinalityCalls[0]![0]).not.toHaveProperty('childBinding')
  })

  it('measures every planned term, mandatory and optional alike', async () => {
    const countTerms = vi.fn(async () => [{ term: 'Example Company', matches: 366 }])
    await call({ kernel: { countTerms } })
    const countCalls = countTerms.mock.calls as unknown as Array<[{ terms: string[] }]>
    const measured = countCalls[0]![0].terms
    expect(measured).toEqual(['Alex Morgan', 'Morgan', 'Example Company', 'Example Company Ltd'])
  })

  it('never anchors on a term the model was not shown', async () => {
    // A hallucinated anchor would silently empty the result set.
    const resolution = await call({
      synthesizer: { anchorTerms: vi.fn(async () => ['Example Company', 'Auftragsbestätigung']) },
    })
    expect(resolution.anchors).toEqual(['Example Company'])
    expect(resolution.telemetry.filtered_out).toEqual(['Auftragsbestätigung'])
  })

  it('leaves research exactly as it was when anchoring cannot run, and says why', async () => {
    // Anchoring improves a run; it is never a precondition for one. But an
    // unanchored run must state that it is one: the 2026-08-02 canary fell
    // back silently and swept 14x the candidates of the anchored baseline.
    const measureFailed = await call({
      kernel: {
        countTerms: vi.fn(async () => {
          throw new Error('index unavailable')
        }),
      },
    })
    expect(measureFailed.anchors).toEqual([])
    expect(measureFailed.telemetry.outcome).toBe('resolver_error')
    expect(measureFailed.telemetry.error).toBe('index unavailable')

    const modelFailed = await call({
      synthesizer: {
        anchorTerms: vi.fn(async () => {
          throw new Error('model down')
        }),
      },
    })
    expect(modelFailed.anchors).toEqual([])
    expect(modelFailed.telemetry.outcome).toBe('resolver_error')
    expect(modelFailed.telemetry.error).toBe('model down')

    const noSynthesizer = await call({ synthesizer: {} })
    expect(noSynthesizer.anchors).toEqual([])
    expect(noSynthesizer.telemetry.outcome).toBe('synthesizer_unavailable')

    const noCounts = await call({ kernel: { countTerms: vi.fn(async () => []) } })
    expect(noCounts.anchors).toEqual([])
    expect(noCounts.telemetry.outcome).toBe('cardinality_unavailable')
  })

  it('reports how many term counts timed out as unknown', async () => {
    // A -1 count is "could not measure", never zero. When the counts the model
    // needed were unknown, that fact must survive into the run record.
    const resolution = await call({
      kernel: {
        countTerms: vi.fn(async () => [
          { term: 'Morgan', matches: -1 },
          { term: 'Example Company', matches: -1 },
          { term: 'Example Company Ltd', matches: 203 },
        ]),
      },
      synthesizer: { anchorTerms: vi.fn(async () => []) },
    })
    expect(resolution.telemetry.outcome).toBe('model_declined')
    expect(resolution.telemetry.unmeasured_term_count).toBe(2)
  })

  it('records a caller-supplied constraint as one', () => {
    const resolution = callerSuppliedAnchorResolution(['Example Company'])
    expect(resolution.anchors).toEqual(['Example Company'])
    expect(resolution.telemetry.outcome).toBe('caller_supplied')
  })

  it('tells the model which terms merely name the mailbox owner', async () => {
    // Searching a mailbox for its owner returns the mailbox: `Morgan` matched
    // 62.5% of this workspace because the owner's name is in every signature and
    // reply chain. A model given only the count could still reasonably anchor on
    // it as "the subject of the question", which would be exactly wrong.
    const anchorTerms = vi.fn(async () => ['Example Company'])
    await resolveEvidenceResearchAnchors({
      kernel: {
        countTerms: vi.fn(async () => [
          { term: 'Alex Morgan', matches: 56_594 },
          { term: 'Morgan', matches: 68_434 },
          { term: 'Example Company', matches: 366 },
        ]),
      } as never,
      synthesizer: { anchorTerms } as never,
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      researchRunId: 'run-1',
      planned: {
        question: 'Alex Morgan and Example Company',
        should_any_terms: ['Alex Morgan', 'Morgan', 'Example Company'],
        account_emails: ['alex.morgan@example.invalid', 'owner@example.invalid'],
      } as never,
      signal: new AbortController().signal,
    })

    const calls = anchorTerms.mock.calls as unknown as Array<
      [{ cardinality: Array<{ term: string; is_workspace_identity: boolean }>; corpusSize: number }]
    >
    const shown = calls[0]![0]
    const flagged = Object.fromEntries(
      shown.cardinality.map((entry) => [entry.term, entry.is_workspace_identity])
    )
    expect(flagged).toEqual({ 'Alex Morgan': true, Morgan: true, 'Example Company': false })

    // The owner's own name measures the mailbox, not the question, so it must
    // not set the scale everything else is judged against.
    expect(shown.corpusSize).toBe(366)
  })

  it('learns the owner from the names they sign mail under, not the address', async () => {
    // An office@ mailbox never reveals the person behind it, so the address
    // alone is not enough. The workspace signs as "Alex Morgan" 25,382 times.
    const anchorTerms = vi.fn(async () => ['Alex Morgan', 'Example Company'])
    const { anchors, telemetry } = await resolveEvidenceResearchAnchors({
      kernel: {
        countTerms: vi.fn(async () => [
          { term: 'Alex Morgan', matches: 56_594 },
          { term: 'Example Company', matches: 366 },
        ]),
        workspaceIdentity: vi.fn(async () => ({
          emails: ['office@example.invalid'],
          displayNames: ['Alex Morgan', 'KommR Alex Morgan'],
        })),
      } as never,
      synthesizer: { anchorTerms } as never,
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      researchRunId: 'run-1',
      planned: {
        question: 'Alex Morgan and Example Company',
        should_any_terms: ['Alex Morgan', 'Example Company'],
        // Deliberately anonymous: identity must come from the display names.
        account_emails: ['office@example.invalid'],
      } as never,
      signal: new AbortController().signal,
    })

    // Even though the model asked to anchor on the owner, anchoring on the
    // mailbox owner selects the whole mailbox and cannot narrow anything.
    expect(anchors).toEqual(['Example Company'])
    expect(telemetry.filtered_out).toEqual(['Alex Morgan'])

    const calls = anchorTerms.mock.calls as unknown as Array<
      [{ cardinality: Array<{ term: string; is_workspace_identity: boolean }> }]
    >
    const flagged = Object.fromEntries(
      calls[0]![0].cardinality.map((entry) => [entry.term, entry.is_workspace_identity])
    )
    expect(flagged).toEqual({ 'Alex Morgan': true, 'Example Company': false })
  })

  it('resolves identity from the tenant, not from the request', async () => {
    // Production calls this at planning time, when account_emails and
    // source_account_ids on the request are still empty - they are attached
    // during partitioning. Reading identity from the request left the exclusion
    // silently inert in the first canary, which then anchored on the owner.
    const workspaceIdentity = vi.fn(async () => ({
      emails: ['alex.morgan@example.invalid'],
      displayNames: ['Alex Morgan'],
    }))
    const { anchors } = await resolveEvidenceResearchAnchors({
      kernel: {
        countTerms: vi.fn(async () => [
          { term: 'Alex Morgan', matches: 56_594 },
          { term: 'Example Company', matches: 366 },
        ]),
        workspaceIdentity,
      } as never,
      synthesizer: { anchorTerms: vi.fn(async () => ['Alex Morgan', 'Example Company']) } as never,
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      researchRunId: 'run-1',
      planned: {
        question: 'Alex Morgan and Example Company',
        should_any_terms: ['Alex Morgan', 'Example Company'],
        // Exactly what planning sees: no identities on the request yet.
        account_emails: [],
        source_account_ids: [],
      } as never,
      signal: new AbortController().signal,
    })

    expect(workspaceIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' })
    )
    expect(anchors).toEqual(['Example Company'])
  })

  it('accepts that no term distinguishes the subject', async () => {
    const resolution = await call({ synthesizer: { anchorTerms: vi.fn(async () => []) } })
    expect(resolution.anchors).toEqual([])
    expect(resolution.telemetry.outcome).toBe('model_declined')
  })
})
