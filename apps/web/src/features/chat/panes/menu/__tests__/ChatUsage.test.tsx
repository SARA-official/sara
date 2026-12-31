import { cleanup, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it } from 'vitest'

import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import chat from '../../../../../../messages/en/chat.json'
import { RunDetails } from '../../conversation/WorkTimeline'
import { priceTotals, type PriceTier } from '../usage-format'

afterEach(cleanup)

it('keeps exact stored amounts separate by currency and event, including zero and missing prices', () => {
  const tier = (amount_micros: string | null, event_type = 'estimated', currency = 'USD') => ({
    event_type, currency, amount_micros, quantity: '6036', rate_micros: '20000', unit_quantity: '1000000',
    sku: 'input_tokens', unit: 'token', prompt_tokens_min: null, prompt_tokens_max: null, price_version_id: null,
  } satisfies PriceTier)
  expect(priceTotals([
    tier('119'), tier('0'), tier('0', 'provider_reported'), tier('-1', 'adjustment'), tier('9007199254740993', 'estimated', 'EUR'),
    tier('9', 'estimated', 'EUR'), tier('1', 'reconciled'), tier(null, 'reconciled'),
  ])).toEqual([
    { event: 'estimated', currency: 'USD', amount: '0.000119' },
    { event: 'provider_reported', currency: 'USD', amount: '0.000000' },
    { event: 'adjustment', currency: 'USD', amount: '-0.000001' },
    { event: 'estimated', currency: 'EUR', amount: '9007199254.741002' },
    { event: 'reconciled', currency: 'USD', amount: null },
  ])
})

it('names helper requests without counting them as executions or adding them to the model line', () => {
  const call = { thinking: { enabled: null }, status: 'completed', provider: 'openai', model: 'Reader' }
  const details = {
    run: {}, settings: {}, model: { actual_models: ['raw'], actual_model_labels: ['Chat model'] },
    tokens: { total_calls: 1, missing_usage_calls: 0 }, calls: [],
    provider_calls: [
      { ...call, id: 'a', role: 'execution', purpose_key: 'canonical_agent.chat', model: 'Chat model' },
      { ...call, id: 'b', role: 'helper', purpose_key: 'document.page_read' },
    ],
    tools: { executed: [], offered: [], withheld: [] }, sources: { history: 'recorded', reads: [] },
    knowledge: { history: 'recorded', reads: [] },
  } as unknown as ChatRunDetails
  render(<NextIntlClientProvider locale="en" messages={{ chat }} onError={error => { throw error }}><RunDetails details={details} /></NextIntlClientProvider>)
  expect(screen.getByText('Chat model', { selector: 'dd' })).toBeVisible()
  expect(screen.getByText('0 of 1 calls without reported usage')).toBeVisible()
  expect(screen.getByText(/^Execution · /)).toBeVisible()
  expect(screen.getByText(/^Helper request · .*Read document/)).toBeVisible()
})
