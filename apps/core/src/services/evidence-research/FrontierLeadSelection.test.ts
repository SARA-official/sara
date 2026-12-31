import { describe, expect, it, vi } from 'vitest'

import type { EvidenceResearchChildBinding } from '../../ai-employees/canonical/subprocess/contracts'
import { resolveFrontierLeadSelection } from './FrontierLeadSelection'
import type { EvidenceResearchFrontierTerm } from './ResearchStageContracts'

function lead(
  value: string,
  kind: EvidenceResearchFrontierTerm['kind'],
  reason: EvidenceResearchFrontierTerm['reason']
): EvidenceResearchFrontierTerm {
  return {
    value,
    kind,
    reason,
    source_refs: ['email_message:message-1'],
    fingerprint: value.toLowerCase(),
    state: 'accepted',
  }
}

// The exact lead mix of the 2026-08-02 canary: three precise addresses next to
// household-name companies and the account holder's own firm, all pursued,
// 6,527 candidates.
const CANARY_LEADS = [
  lead('office@sample-firm.invalid', 'email_address', 'email_address'),
  lead('erika.muster@sample-firm.invalid', 'email_address', 'email_address'),
  lead('Example Audit', 'named_entity', 'named_phrase'),
  lead('Example Construction', 'named_entity', 'named_phrase'),
  lead('Muster & Partner', 'named_entity', 'named_phrase'),
]

function call(
  overrides: {
    kernel?: unknown
    synthesizer?: unknown
    leads?: unknown
    childBinding?: EvidenceResearchChildBinding
  } = {}
) {
  return resolveFrontierLeadSelection({
    kernel: (overrides.kernel ?? {
      countTerms: vi.fn(async ({ terms }: { terms: string[] }) =>
        terms.map((term) => ({
          term,
          matches: term.includes('@') ? 40 : 25_000,
        }))
      ),
      workspaceIdentity: vi.fn(async () => ({
        emails: ['office@workspace.invalid'],
        displayNames: ['Erika Muster'],
      })),
    }) as never,
    synthesizer: (overrides.synthesizer ?? {
      selectFrontierLeads: vi.fn(async () => ['office@sample-firm.invalid', 'erika.muster@sample-firm.invalid']),
    }) as never,
    tenantId: 'tenant-1',
    actorUserId: 'user-1',
    researchRunId: 'run-1',
    question: 'What is the relationship with Sample Firm?',
    request: { question: 'What is the relationship with Sample Firm?' } as never,
    leads: (overrides.leads ?? CANARY_LEADS) as never,
    ...(overrides.childBinding ? { childBinding: overrides.childBinding } : {}),
    signal: new AbortController().signal,
  })
}

describe('evidence research frontier lead selection', () => {
  it('shows the model what each lead would actually match', async () => {
    const selectFrontierLeads = vi.fn(async () => ['office@sample-firm.invalid'])
    const resolution = await call({ synthesizer: { selectFrontierLeads } })

    expect(resolution.leads.map((item) => item.value)).toEqual(['office@sample-firm.invalid'])
    expect(resolution.telemetry.outcome).toBe('selected')
    const calls = selectFrontierLeads.mock.calls as unknown as Array<
      [{ leads: Array<{ value: string; matches: number }>; corpusSize: number }]
    >
    const shown = calls[0]![0]
    expect(shown.leads).toContainEqual(
      expect.objectContaining({ value: 'office@sample-firm.invalid', matches: 40 })
    )
    expect(shown.leads).toContainEqual(expect.objectContaining({ value: 'Example Audit', matches: 25_000 }))
    expect(shown.corpusSize).toBe(25_000)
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
    const selectFrontierLeads = vi.fn(async () => ['office@sample-firm.invalid'])
    const countTerms = vi.fn(async ({ terms }: { terms: string[] }) =>
      terms.map((term) => ({ term, matches: 40 }))
    )
    const workspaceIdentity = vi.fn(async () => ({ emails: [], displayNames: [] }))

    await call({
      childBinding,
      kernel: { countTerms, workspaceIdentity },
      synthesizer: { selectFrontierLeads },
      leads: [CANARY_LEADS[0]],
    })

    const modelCalls = selectFrontierLeads.mock.calls as unknown as Array<
      [{ childBinding?: unknown }]
    >
    const countCalls = countTerms.mock.calls as unknown as Array<[Record<string, unknown>]>
    expect(modelCalls[0]![0].childBinding).toEqual(childBinding)
    expect(countCalls[0]![0]).not.toHaveProperty('childBinding')
  })

  it('refuses a lead naming the workspace itself before the model ever sees it', async () => {
    // Searching a mailbox for its owner returns the mailbox. This holds even
    // if the model asks for it: it was never offered.
    const selectFrontierLeads = vi.fn(async () => ['office@workspace.invalid', 'Erika Muster', 'Example Audit'])
    const resolution = await call({
      leads: [
        lead('office@workspace.invalid', 'email_address', 'email_address'),
        lead('Erika Muster', 'named_entity', 'named_phrase'),
        lead('Example Audit', 'named_entity', 'named_phrase'),
      ],
      synthesizer: { selectFrontierLeads },
    })

    expect(resolution.telemetry.excluded_identity.sort()).toEqual([
      'Erika Muster',
      'office@workspace.invalid',
    ])
    expect(resolution.leads.map((item) => item.value)).toEqual(['Example Audit'])
    const calls = selectFrontierLeads.mock.calls as unknown as Array<
      [{ leads: Array<{ value: string }> }]
    >
    expect(calls[0]![0].leads.map((item) => item.value)).toEqual(['Example Audit'])
  })

  it('lets the model decline every lead', async () => {
    const resolution = await call({ synthesizer: { selectFrontierLeads: vi.fn(async () => []) } })
    expect(resolution.leads).toEqual([])
    expect(resolution.telemetry.outcome).toBe('model_declined')
    expect(resolution.telemetry.offered).toBe(5)
  })

  it('never pursues a lead the model was not shown', async () => {
    const resolution = await call({
      synthesizer: { selectFrontierLeads: vi.fn(async () => ['Beratungsvertrag']) },
    })
    expect(resolution.leads).toEqual([])
    expect(resolution.telemetry.outcome).toBe('model_choice_filtered')
    expect(resolution.telemetry.filtered_out).toEqual(['Beratungsvertrag'])
  })

  it('narrows to precise lead kinds when selection cannot run, and says why', async () => {
    // The pre-regression fallback - pursue everything - is exactly the failure
    // this exists to prevent. An address or an order number cannot sweep a
    // workspace the way a company name can.
    const measureFailed = await call({
      kernel: {
        countTerms: vi.fn(async () => {
          throw new Error('index unavailable')
        }),
        workspaceIdentity: vi.fn(async () => ({ emails: [], displayNames: [] })),
      },
    })
    expect(measureFailed.leads.map((item) => item.value)).toEqual([
      'office@sample-firm.invalid',
      'erika.muster@sample-firm.invalid',
    ])
    expect(measureFailed.telemetry.outcome).toBe('fallback_precise_kinds')
    expect(measureFailed.telemetry.error).toBe('index unavailable')

    const noSynthesizer = await call({ synthesizer: {} })
    expect(noSynthesizer.leads.map((item) => item.value)).toEqual([
      'office@sample-firm.invalid',
      'erika.muster@sample-firm.invalid',
    ])
    expect(noSynthesizer.telemetry.outcome).toBe('fallback_precise_kinds')
  })

  it('holds the identity refusal on every fallback path', async () => {
    const resolution = await call({
      leads: [
        lead('office@workspace.invalid', 'email_address', 'email_address'),
        lead('office@sample-firm.invalid', 'email_address', 'email_address'),
      ],
      synthesizer: {},
    })
    expect(resolution.leads.map((item) => item.value)).toEqual(['office@sample-firm.invalid'])
    expect(resolution.telemetry.excluded_identity).toEqual(['office@workspace.invalid'])
  })

  it('reports how many lead counts timed out as unknown', async () => {
    const selectFrontierLeads = vi.fn(async () => [])
    const resolution = await call({
      kernel: {
        countTerms: vi.fn(async ({ terms }: { terms: string[] }) =>
          terms.map((term) => ({ term, matches: -1 }))
        ),
        workspaceIdentity: vi.fn(async () => ({ emails: [], displayNames: [] })),
      },
      synthesizer: { selectFrontierLeads },
    })
    expect(resolution.telemetry.unmeasured_lead_count).toBe(5)
    const calls = selectFrontierLeads.mock.calls as unknown as Array<
      [{ leads: Array<{ matches: number }> }]
    >
    expect(calls[0]![0].leads.every((item) => item.matches === -1)).toBe(true)
  })

  it('states when every lead named the workspace', async () => {
    const resolution = await call({
      leads: [lead('Erika Muster', 'named_entity', 'named_phrase')],
    })
    expect(resolution.leads).toEqual([])
    expect(resolution.telemetry.outcome).toBe('all_leads_excluded')
  })

  it('does nothing when there are no leads', async () => {
    const resolution = await call({ leads: [] })
    expect(resolution.leads).toEqual([])
    expect(resolution.telemetry.outcome).toBe('no_leads')
  })
})
