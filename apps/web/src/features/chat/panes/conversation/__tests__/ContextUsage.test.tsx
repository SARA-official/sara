import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it } from 'vitest'
import { ContextUsageDetails, CompactionDetails } from '../ContextUsage'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'

const messages = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
const tokens: ChatRunDetails['tokens'] = { prompt: 900_000, completion: 40, source: 'ai_provider_attempt_outcome', provider_usage: [],
  context_used_tokens: 391_458, cached_input_tokens: 381_824, context_window_tokens: 1_000_000, context_used_percent: 39.1458 }
const show = (children: React.ReactNode) => render(<NextIntlClientProvider locale="de" messages={{ chat: messages }}>{children}</NextIntlClientProvider>)
afterEach(cleanup)

it('shows the latest MAIN occupancy in Details, with distinct cache and fresh counts', () => {
  show(<ContextUsageDetails tokens={tokens} />)
  expect(screen.getByText('Kontext: 391.458 von 1.000.000 Tokens (39 %)')).toBeVisible()
  expect(screen.getByText('381.824 Tokens aus dem Cache')).toBeVisible()
  expect(screen.getByText('9.634 Tokens neu gelesen')).toBeVisible()
  expect(document.body.textContent).not.toContain('900.000')
})
it('keeps unknown cache distinct from zero', () => {
  const unknown = { ...tokens, cached_input_tokens: null, context_window_tokens: null, context_used_percent: null }
  show(<ContextUsageDetails tokens={unknown} />)
  expect(screen.getByText('– Tokens aus dem Cache')).toBeVisible()
  expect(screen.getByText('– Tokens neu gelesen')).toBeVisible()
})
it('keeps compaction occurrences inside debugging with their reason and no invented original link', () => {
  show(<CompactionDetails entries={[{ event_id: 'event', occurred_at: '2026-11-04T04:20:00Z', checkpoint_id: 'checkpoint',
    generation: 2, message_count: 36, tokens_before: 796000, tokens_after: 480000,
    reason: 'transcript_budget', configured_threshold_tokens: 500000, effective_threshold_tokens: 112000,
    size_counting_source: 'estimate', trigger_count_source: 'provider', trigger_input_tokens: 120000,
    trigger_cached_input_tokens: 90000, trigger_new_input_tokens: 30000,
    replacement_kind: 'full_compaction', model_window_too_small: true }]} />)
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Generation 2/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Fürs Debugging' }))
  fireEvent.click(screen.getByRole('button', { name: 'Generation 2 · 796.000 / 480.000 Tokens' }))
  expect(screen.getByText('Geschätzt vorher 796.000 Tokens, nachher 480.000 Tokens')).toBeVisible()
  expect(screen.getByText('Generation 2 · 36 verdichtete Nachrichten')).toBeVisible()
  expect(screen.getByText('Grund: Kontextgrenze erreicht')).toBeVisible()
  expect(screen.getByText('Wirksame Schwelle: 112.000 Tokens (Einstellung: 500.000 Tokens)')).toBeVisible()
  expect(screen.getByText('Zählquelle vorher/nachher: Schätzung')).toBeVisible()
  expect(screen.getByText('Auslöser: 120.000 Tokens · Zählquelle: Provider')).toBeVisible()
  expect(screen.getByText('Beim Auslöser: 90.000 Tokens aus dem Cache, 30.000 Tokens neu gelesen')).toBeVisible()
  expect(screen.getByText('Ersetzt durch: Vollverdichtung')).toBeVisible()
  expect(screen.getByText('Modellfenster zu klein für diesen Mitarbeiter')).toBeVisible()
  expect(screen.getByText(/Verdichtet am/)).toBeVisible()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
})
it('creates no compaction notice without a recorded occurrence', () => {
  const view = show(<CompactionDetails entries={[]} />)
  expect(view.container).toBeEmptyDOMElement()
})

it('keeps historical unknowns and pointers inside debugging', () => {
  show(<CompactionDetails entries={[{ event_id: 'legacy', occurred_at: null, checkpoint_id: null,
    generation: null, message_count: null, tokens_before: null, tokens_after: null,
    reason: 'read_reference_projection', replacement_kind: 'pointers' }]} />)
  expect(screen.queryByText('Ersetzt durch: Zeiger')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Fürs Debugging' }))
  fireEvent.click(screen.getByRole('button', { name: 'Generation – · – / – Tokens' }))
  expect(screen.getByText('Wirksame Schwelle: – Tokens (Einstellung: – Tokens)')).toBeVisible()
  expect(screen.getByText('Auslöser: – Tokens · Zählquelle: nicht gemeldet')).toBeVisible()
  expect(screen.getByText('Ersetzt durch: Zeiger')).toBeVisible()
  expect(screen.queryByText('Modellfenster zu klein für diesen Mitarbeiter')).not.toBeInTheDocument()
})
