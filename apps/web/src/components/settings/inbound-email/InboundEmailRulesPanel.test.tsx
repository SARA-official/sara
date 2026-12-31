import { configure, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  InboundEmailRequestError,
  type InboundEmailRules,
  type InboundEmailRulesPatch,
  type InboundEmailSimulation,
  type InboundEmailSimulationFacts,
} from '@/lib/api/settings-inbound-email'

import { InboundEmailRulesPanel } from './InboundEmailRulesPanel'
import { cloneRuleGroups, GROUP_KEYS, SHIPPED_DEFAULTS } from './scales'
import { renderInboundEmail } from './test-utils'

/**
 * The panel renders six named scales, five switches and two value tables at once. In jsdom that is
 * roughly 400 nodes and 17 radios, and a single `getAllByRole` over it was measured at ~3.5 s on a
 * loaded host (2026-08-09). The default 5 s test timeout is not enough for a render plus a handful
 * of role queries, so both budgets are raised here. This is a jsdom cost, not a component one.
 */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })
configure({ asyncUtilTimeout: 20_000 })

function makeRules(overrides: Partial<InboundEmailRules> = {}): InboundEmailRules {
  return {
    schema: 'sara.inbound-email-rules.v1',
    values: cloneRuleGroups(SHIPPED_DEFAULTS),
    defaults: cloneRuleGroups(SHIPPED_DEFAULTS),
    read_only: {
      preview_limit: 120,
      allow_salvage: true,
      embedding_model: 'text-embedding-3-small',
    },
    configuration: [{ stage: 'intake', config_hash: 'hash-a', config_version: 'v3' }],
    rerate_estimate: 412,
    mailbox: { connected: true, count: 1 },
    ...overrides,
  }
}

function makeFacts(verdict: 'accepted' | 'held_back'): InboundEmailSimulationFacts {
  return {
    intake: {
      status: 'complete',
      trust_score: 68,
      relevance_score: 55,
      verdict,
      confidence: verdict === 'accepted' ? 'normal' : null,
      reasons: ['auth_pass'],
      trust_factors: [{ code: 'known_correspondent_bonus', value: 10 }],
      relevance_factors: [{ code: 'reply_thread_bonus', value: 6 }],
    },
    topic: {
      status: 'complete',
      score: 0.62,
      best_match: { id: 'hat-ops', name: 'Operations' },
      candidates: [],
      route_decision: 'normal',
      reasons: [],
    },
    rating: {
      status: 'complete',
      importance: { band: 'normal', score: 0.4 },
      urgency: { band: 'low', score: 0.2 },
      handled_by: null,
      handled_by_score: null,
      takeover: null,
      reasons: [],
    },
  }
}

function makeSimulation(overrides: Partial<InboundEmailSimulation> = {}): InboundEmailSimulation {
  return {
    schema: 'sara.inbound-email-simulation.v1',
    window: { key: '7d', from: '2026-08-02T00:00:00.000Z', to: '2026-08-09T00:00:00.000Z' },
    sample_size: 20,
    changed_count: 1,
    rows: [
      {
        id: 'message-1',
        received_at: '2026-08-08T09:00:00.000Z',
        sender: { address: 'anna@example.com', name: 'Anna Weber' },
        subject: 'Quarterly review',
        before: {
          verdict: 'accepted',
          confidence: 'normal',
          importance: 'normal',
          urgency: 'low',
          handled_by: null,
        },
        after: {
          verdict: 'held_back',
          confidence: null,
          importance: 'low',
          urgency: 'low',
          handled_by: null,
        },
        before_facts: makeFacts('accepted'),
        after_facts: makeFacts('held_back'),
        availability: { status: 'complete', stage: null, reason: null },
        changed: true,
      },
    ],
    simulated_groups: ['blocking'],
    unsupported_groups: [],
    next_cursor: null,
    draft_fingerprint: 'a'.repeat(64),
    ...overrides,
  }
}

/** Renders with the loader resolved, so every test starts on the editing surface. */
async function renderPanel(
  options: {
    rules?: InboundEmailRules
    loadRules?: () => Promise<InboundEmailRules>
    simulation?: InboundEmailSimulation
    simulate?: () => Promise<InboundEmailSimulation>
  } = {}
) {
  const rules = options.rules ?? makeRules()
  const loadRules = options.loadRules ?? vi.fn(async () => rules)
  // Typed at creation, not read back through `mock.calls[0][0]`: an untyped vi.fn gives
  // `mock.calls` the type `[][]`, so indexing it is a TS2493 error that only tsconfig.tests.json
  // and CI can see. Declaring the argument here keeps the call log inspectable and typed.
  const saveRules = vi.fn(async (_input: { patch: InboundEmailRulesPatch }) => rules)
  const simulate = options.simulate ?? vi.fn(async () => options.simulation ?? makeSimulation())

  renderInboundEmail(
    <InboundEmailRulesPanel loadRules={loadRules} saveRules={saveRules} simulate={simulate} />
  )
  await waitFor(() => expect(loadRules).toHaveBeenCalled())
  return { loadRules, saveRules, simulate, rules }
}

describe('InboundEmailRulesPanel — states', () => {
  it('keeps the existing skeleton without inline loading text before rules arrive', () => {
    renderInboundEmail(<InboundEmailRulesPanel loadRules={() => new Promise(() => {})} />)
    expect(screen.queryByText('Loading your inbound email settings')).not.toBeInTheDocument()
    expect(screen.getByTestId('inbound-email-rules-skeleton').children).toHaveLength(3)
  })

  it('offers no save control in the forbidden state', async () => {
    const loadRules = vi.fn(async () => {
      throw new InboundEmailRequestError(403, 'FORBIDDEN', 'Not allowed.')
    })
    renderInboundEmail(<InboundEmailRulesPanel loadRules={loadRules} />)

    await screen.findByText('You do not have access to inbound email settings.')
    expect(screen.queryByRole('button', { name: 'Save rules' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show me what changes' })).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  })

  it('sends a user without a connected mailbox to integrations instead of erroring', async () => {
    await renderPanel({ rules: makeRules({ mailbox: { connected: false, count: 0 } }) })

    expect(
      await screen.findByText('No mailbox is connected, so there is nothing to rate yet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connect a mailbox' })).toHaveAttribute(
      'href',
      '/settings/integrations'
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save rules' })).not.toBeInTheDocument()
  })

  it('offers a retry when the rules could not be loaded', async () => {
    const loadRules = vi.fn(async () => {
      throw new Error('Unable to load your rules.')
    })
    renderInboundEmail(<InboundEmailRulesPanel loadRules={loadRules} />)

    expect(await screen.findByText('Unable to load your rules.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(loadRules).toHaveBeenCalledTimes(2))
  })

  it('recomputes fallback errors when the active locale changes in place', async () => {
    const loadRules = vi.fn(() => Promise.reject(null))
    const view = renderInboundEmail(<InboundEmailRulesPanel loadRules={loadRules} />)

    expect(await screen.findByText('This page could not be loaded.')).toBeInTheDocument()

    view.rerenderInboundEmail(<InboundEmailRulesPanel loadRules={loadRules} />, 'de')

    await waitFor(() => expect(loadRules).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Diese Seite konnte nicht geladen werden.')).toBeInTheDocument()
    expect(screen.queryByText('This page could not be loaded.')).not.toBeInTheDocument()
  })

  it('links to the canonical role management route, not its compatibility alias', async () => {
    await renderPanel()
    // /settings/hats is an alias that redirects here; linking to it would cost users a redirect
    // and trips the navigation guard that forbids alias sources in navigation sources.
    expect(screen.getByRole('link', { name: 'Manage roles' })).toHaveAttribute('href', '/hats')
  })
})

describe('InboundEmailRulesPanel — named scales', () => {
  it('keeps operational and exact configuration on the Expert settings owner', async () => {
    await renderPanel()

    expect(await screen.findByRole('link', { name: 'Open Expert settings' })).toHaveAttribute(
      'href',
      '/settings/inbound-email/expert'
    )
    expect(screen.queryByText('Operational values')).not.toBeInTheDocument()
    expect(screen.queryByText('Exact values')).not.toBeInTheDocument()
    expect(screen.queryByText('text-embedding-3-small')).not.toBeInTheDocument()
  })

  it('starts every group on the shipped middle position', async () => {
    await renderPanel()
    expect(
      screen.getByRole('radio', { name: 'Balanced', description: /Weak signatures/ })
    ).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Confident' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('No changes to save.')).toBeInTheDocument()
  })

  it('renders a stored configuration that matches no position as Custom with its exact values', async () => {
    const rules = makeRules()
    // Values a user of the operator page can have today. They match no named position.
    rules.values.blocking.trust_drop_threshold = 17
    rules.values.blocking.trust_quarantine_threshold = 33

    const { saveRules } = await renderPanel({ rules })

    const custom = await screen.findByRole('radio', { name: 'Custom' })
    expect(custom).toHaveAttribute('aria-checked', 'true')
    // The exact stored values are on screen, not a nearest preset.
    expect(screen.getByText('17')).toBeInTheDocument()
    expect(screen.getByText('33')).toBeInTheDocument()
    // Nothing was rewritten on render: there is nothing to save and nothing was saved.
    expect(screen.getByText('No changes to save.')).toBeInTheDocument()
    expect(saveRules).not.toHaveBeenCalled()
  })

  it('keeps the Custom position reachable after a preset was picked, so nothing is lost', async () => {
    const rules = makeRules()
    rules.values.blocking.trust_drop_threshold = 17
    await renderPanel({ rules })

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    expect(screen.getByRole('radio', { name: 'Strict' })).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    expect(screen.getByRole('radio', { name: 'Custom' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('17')).toBeInTheDocument()
    expect(screen.getByText('No changes to save.')).toBeInTheDocument()
  })
})

describe('InboundEmailRulesPanel — saving', () => {
  it('does not save until the re-rating consequence has been shown and confirmed', async () => {
    const { saveRules } = await renderPanel()

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    // The disclosure is on screen and nothing has been written yet.
    expect(
      await screen.findByText(
        'Saving changes your configuration, and 412 messages that were already processed will be rated again.'
      )
    ).toBeInTheDocument()
    expect(saveRules).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Save and re-rate' }))
    await waitFor(() => expect(saveRules).toHaveBeenCalledTimes(1))
  })

  it('lets the user keep editing instead of saving', async () => {
    const { saveRules } = await renderPanel()

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))

    expect(saveRules).not.toHaveBeenCalled()
  })

  it('discloses re-rating without a number when the estimate is null, and never shows zero', async () => {
    const { saveRules } = await renderPanel({ rules: makeRules({ rerate_estimate: null }) })

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent(
      'Saving changes your configuration, and mail that was already processed will be rated again. The number of affected messages is not available.'
    )
    expect(dialog.textContent).not.toMatch(/\b0\b/)
    expect(dialog.textContent).not.toMatch(/messages that were already processed/)
    expect(saveRules).not.toHaveBeenCalled()
  })

  it('sends a patch containing only the keys of the group the user changed', async () => {
    const { saveRules } = await renderPanel()

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save and re-rate' }))

    await waitFor(() => expect(saveRules).toHaveBeenCalledTimes(1))
    const patch: InboundEmailRulesPatch = saveRules.mock.calls[0][0].patch
    expect(Object.keys(patch)).toEqual(['blocking'])
    for (const key of Object.keys(patch.blocking ?? {})) {
      expect(GROUP_KEYS.blocking).toContain(key)
    }
  })

  it('writes only the relevance group when a switch is toggled', async () => {
    const { saveRules } = await renderPanel()

    fireEvent.click(await screen.findByRole('switch', { name: 'Contacts I write to' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save and re-rate' }))

    await waitFor(() => expect(saveRules).toHaveBeenCalledTimes(1))
    const patch: InboundEmailRulesPatch = saveRules.mock.calls[0][0].patch
    expect(Object.keys(patch)).toEqual(['relevance'])
    expect(patch.relevance).toEqual({ known_correspondent_trust_bonus: 0 })
  })
})

describe('InboundEmailRulesPanel — simulation', () => {
  it('shows before and after verdicts without saving anything', async () => {
    const { saveRules, simulate } = await renderPanel()

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show me what changes' }))

    await waitFor(() => expect(simulate).toHaveBeenCalledTimes(1))
    expect(
      await screen.findByText('1 of 20 recent messages would be rated differently.')
    ).toBeInTheDocument()
    expect(screen.getByText('Quarterly review')).toBeInTheDocument()
    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(screen.getByText('Held back')).toBeInTheDocument()
    expect(
      screen.getByText('Nothing has been saved. This is a preview of a sample of recent mail.')
    ).toBeInTheDocument()
    // A preview writes nothing.
    expect(saveRules).not.toHaveBeenCalled()
  })

  it('says so when the preview does not cover every changed group', async () => {
    const { saveRules } = await renderPanel({
      simulation: makeSimulation({
        simulated_groups: ['blocking'],
        unsupported_groups: [
          { group: 'lean', reason: 'stage_cannot_preview' },
          { group: 'autonomy', reason: 'stage_unavailable' },
        ],
      }),
    })

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show me what changes' }))

    expect(
      await screen.findByText('This preview does not cover every change you made.')
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'What the rating leans on cannot be previewed, so its effect is not shown here.'
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'What SARA may do on its own was unavailable, so its effect is not shown here.'
      )
    ).toBeInTheDocument()
    expect(saveRules).not.toHaveBeenCalled()
  })

  it('reports a failed preview without blocking the page', async () => {
    const simulate = vi.fn(async () => {
      throw new Error('Unable to show what would change.')
    })
    const { saveRules } = await renderPanel({ simulate })

    fireEvent.click(await screen.findByRole('radio', { name: 'Strict' }))
    fireEvent.click(screen.getByRole('button', { name: 'Show me what changes' }))

    expect(await screen.findByText('Unable to show what would change.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save rules' })).toBeEnabled()
    expect(saveRules).not.toHaveBeenCalled()
  })
})
