import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChatAnsweredBy } from '@sara/contracts'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import { MessageTurn } from '../MessageTurn'
import { messageView, testMessages } from './test-harness'

const api = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@/lib/api/chat-run-details', () => ({ fetchChatRunDetails: api.read }))
const catalogue = JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8'))
const RUN = '11111111-1111-4111-8111-111111111111'
const prose = 'Die Abschnitte 15.5.5 und 15.5.11 habe ich vollständig gelesen.'
const base = { run: { id: RUN }, model: { actual_models: [], configured_model_id: null },
  tokens: { prompt: null, completion: null }, settings: {}, calls: [], tools: { executed: [], offered: [], withheld: [] },
  sources: { history: 'recorded', reads: [] }, knowledge: { history: 'recorded', reads: [] } } as unknown as ChatRunDetails

function openDetails() {
  fireEvent.keyDown(screen.getByRole('button', { name: catalogue.actions.groupLabel }), { key: 'Enter' })
  fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(catalogue.actions.messageDetails) }))
}

function open(answeredBy: ChatAnsweredBy | null = null, expand = true, onRetrySelected?: (messageId: string) => void, latestSaraAnswer = false) {
  const view = render(<NextIntlClientProvider locale="de" messages={{ ...testMessages, chat: catalogue }} timeZone="Europe/Vienna">
    <MessageTurn message={messageView({ role: 'assistant', details: prose, agentSessionRunId: RUN, messageParams: answeredBy ? { answered_by: JSON.stringify(answeredBy) } : {} })}
      latestSaraAnswer={latestSaraAnswer} onRetrySelected={onRetrySelected} currentUserAvatarUrl={null} isSourceTurnActive={false} onSelectMessageSources={vi.fn()} onOpenSourcePeek={vi.fn()}
      actions={{ onCopyMessage: null, onCopyTranscript: null, onFork: null, onToggleContext: null, onDelete: null }}>
      <p>Die gespeicherte Antwort bleibt unverändert.</p>
    </MessageTurn>
  </NextIntlClientProvider>)
  if (expand) openDetails()
  return view
}
beforeEach(() => { api.read.mockReset() })
afterEach(cleanup)

it('keeps every note in one closed line under the answer and shows none of them twice', async () => {
  api.read.mockResolvedValue(base)
  const omitted = 'Die Mailabfrage zeigte 1 von 178 geprüften Treffern.'
  const box = 'TEST Postfach (IMAP): kein Abgleich verzeichnet'
  const body = 'Die gespeicherte Antwort bleibt unverändert.'
  const message = messageView({ content: body, details: prose, agentSessionRunId: RUN, sourceOmissions: { count: 0, notice: null },
    messageParams: { source_status_notice: JSON.stringify({ lines: [omitted, box], summary: '177 Mails nicht angezeigt' }) } })
  const { container } = render(<NextIntlClientProvider locale="de" messages={{ ...testMessages, chat: catalogue }} timeZone="Europe/Vienna">
    <MessageTurn message={message} isSourceTurnActive={false} onSelectMessageSources={vi.fn()} onOpenSourcePeek={vi.fn()}
      actions={{ onCopyMessage: null, onCopyTranscript: null, onFork: null, onToggleContext: null, onDelete: null }}>
      <p>{message.content}</p>
    </MessageTurn>
  </NextIntlClientProvider>)
  const notes = container.querySelectorAll('[data-chat-answer-notes]')
  expect(notes).toHaveLength(1)
  expect(notes[0]!.previousElementSibling).toContainElement(screen.getByText(body))
  expect(screen.getAllByText('177 Mails nicht angezeigt')).toHaveLength(1)
  expect(screen.queryByText(box)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: catalogue.answerFooter.notesDetails }))
  openDetails()
  await screen.findByText(prose)
  for (const text of [omitted, box, '177 Mails nicht angezeigt']) expect(screen.getAllByText(text)).toHaveLength(1)
})

it('still shows the lines of an answer stored before there was a summary', () => {
  const line = 'Postfächer für diese Abfrage: 8 aktiv, 1 inaktiv.'
  render(<NextIntlClientProvider locale="de" messages={{ ...testMessages, chat: catalogue }} timeZone="Europe/Vienna">
    <MessageTurn message={messageView({ role: 'assistant', messageParams: { source_status_notice: JSON.stringify({ lines: [line] }) } })}
      isSourceTurnActive={false} onSelectMessageSources={vi.fn()} onOpenSourcePeek={vi.fn()}
      actions={{ onCopyMessage: null, onCopyTranscript: null, onFork: null, onToggleContext: null, onDelete: null }}>
      <p>Alt</p>
    </MessageTurn>
  </NextIntlClientProvider>)
  expect(screen.getByText(catalogue.answerFooter.notes)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: catalogue.answerFooter.notesDetails }))
  expect(screen.getByText(line)).toBeVisible()
})

it('never flashes model read claims before loading or instead of measured web history', async () => {
  let resolve!: (value: ChatRunDetails) => void
  api.read.mockReturnValue(new Promise<ChatRunDetails>(done => { resolve = done }))
  open()
  expect(screen.queryByText(prose)).not.toBeInTheDocument()
  await act(async () => resolve({ ...base, web_read_history: { reads: [{ history: 'recorded', mode: 'page_read',
    status: 'partial', title: 'RFC 9110', url: null, returned_count: null, ranges: [{ start: 1, end: 12000, total: 447588 }] }] } }))
  expect(await screen.findByText('Geliefert: Zeichen 1–12.000 von 447.588.')).toBeVisible()
  expect(screen.queryByText(prose)).not.toBeInTheDocument()
  expect(screen.getByText('Die gespeicherte Antwort bleibt unverändert.')).toBeVisible()
})
it('preserves model details on non-web runs once their provenance was loaded', async () => {
  api.read.mockResolvedValue(base)
  open()
  expect(await screen.findByText(prose)).toBeVisible()
})
it('does not present unverified read claims after the details lookup fails', async () => {
  api.read.mockRejectedValue(new Error('access denied'))
  open()
  expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toBeVisible()
  expect(screen.queryByText(prose)).not.toBeInTheDocument()
  expect(screen.getByText('Die gespeicherte Antwort bleibt unverändert.')).toBeVisible()
})


const normalAttribution: ChatAnsweredBy = {
  provider: 'deepseek', model: 'deepseek-chat', model_label: 'DeepSeek Flash', preset: null,
  prompt_id: 'prompt-418', thinking_enabled: false, thinking_effort: null, thinking_budget: null,
  failed_over_from: null,
}

it.each([
  {},
  { read_coverage_warning: true },
  { web_read_history: { reads: [] } },
])('places normal saved attribution first in Details and leaves no footer (%j)', async extra => {
  api.read.mockResolvedValue({ ...base, ...extra, answered_by: normalAttribution,
    tokens: { prompt: 17, completion: 3 }, settings: { prompt_id: 'prompt-418' } })
  const { container } = open(normalAttribution, false)
  expect(container.querySelector('[data-sara-answered-by]')).toBeNull()
  openDetails()
  await screen.findByText(/DeepSeek Flash/)
  const disclosure = container.querySelector('[data-message-details]')!
  const runDetails = disclosure.querySelector('[data-sara-run-details]')!
  expect(disclosure.firstElementChild).toBe(runDetails)
  expect(runDetails.firstElementChild).toHaveAttribute('data-sara-answered-by', 'recorded')
  expect(runDetails.firstElementChild).toHaveTextContent('DeepSeek Flash')
  expect(runDetails.firstElementChild).toHaveTextContent(catalogue.runDetails.thinkingOff)
  expect(screen.getByText('prompt-418')).toBeVisible()
  expect(screen.getByText('17')).toBeVisible()
  expect(screen.getByText('3')).toBeVisible()
  if (!('web_read_history' in extra)) expect(screen.getByText(prose)).toBeVisible()
})

it('does not replace the removed normal footer with an unknown-attribution line', () => {
  const { container } = open(null, false)
  expect(container.querySelector('[data-sara-answered-by]')).toBeNull()
  expect(screen.queryByText(catalogue.answeredBy.notRecorded)).not.toBeInTheDocument()
})

it('keeps a genuine fallback attribution under the answer unchanged when Details opens', async () => {
  const fallback: ChatAnsweredBy = { ...normalAttribution, provider: 'qwen', model: 'qwen-flash', model_label: 'Qwen Flash',
    failed_over_from: { model: 'DeepSeek Flash', reason: 'PROVIDER_NETWORK_ERROR' } }
  api.read.mockResolvedValue({ ...base, answered_by: fallback })
  const { container } = open(fallback, false)
  const footer = container.querySelector('[data-sara-answered-by="recorded"]')!
  const original = footer.textContent
  expect(footer.closest('[data-message-details]')).toBeNull()
  expect(footer).toHaveTextContent(fallback.model_label)
  expect(footer).toHaveTextContent(fallback.failed_over_from!.model)
  expect(footer).toHaveTextContent(/^Antwort von Qwen Flash \(Ersatz\)\. Dein gewähltes Modell DeepSeek Flash hat nicht geantwortet\.$/)
  expect(footer).not.toHaveTextContent(catalogue.answeredBy.providerUnknown)
  openDetails()
  await waitFor(() => expect(container.querySelectorAll('[data-sara-answered-by="recorded"]')).toHaveLength(2))
  expect(container.querySelector('[data-sara-answered-by="recorded"]')?.textContent).toBe(original)
  expect(container.querySelector('[data-message-details] [data-sara-answered-by]')).toHaveTextContent(catalogue.runDetails.thinkingOff)
})


it('displays every recorded two-rail step after reopening historical Details, using translated native names', async () => {
  const executed = [
    { id: 'search', step_index: 1, tool_key: 'get_my_capabilities', result_status: 'success' },
    { id: 'read', step_index: 2, tool_key: 'workspace_read', result_status: 'success' },
    { id: 'write', step_index: 3, tool_key: 'note_create', result_status: 'error' },
    { id: 'reply', step_index: 4, tool_key: 'chat_message_create', result_status: 'success' },
  ]
  api.read.mockResolvedValue({ ...base, tools: { ...base.tools, executed } })
  const { container } = open()
  await screen.findByText('Ausgeführte Schritte (4)')
  const steps = container.querySelector('[data-sara-executed-steps]')!
  expect(steps.children).toHaveLength(executed.length)
  expect(steps.textContent).toContain('Schritt 1:')
  expect(steps.textContent).toContain('Schritt 4:')
  expect(steps.textContent).not.toMatch(/get_my_capabilities|workspace_read|note_create|chat_message_create|operation:/)
})

it('gives saved steps under former and current tool names the same label', async () => {
  const executed = [
    { id: 'old-read', step_index: 1, tool_key: 'tool_broker_read', result_status: 'success' },
    { id: 'new-read', step_index: 2, tool_key: 'connected_system_read', result_status: 'success' },
  ]
  api.read.mockResolvedValue({ ...base, tools: { ...base.tools, executed } })
  const { container } = open()
  await screen.findByText('Ausgeführte Schritte (2)')
  const steps = container.querySelectorAll('[data-sara-executed-steps] li')
  expect(Array.from(steps, step => step.textContent)).toEqual([
    expect.stringContaining(catalogue.tools.toolBrokerRead),
    expect.stringContaining(catalogue.tools.toolBrokerRead),
  ])
})

it('shows a repeated write as without effect in historical Details', async () => {
  api.read.mockResolvedValue({ ...base, tools: { ...base.tools, executed: [
    { id: 'write', step_index: 1, tool_key: 'task_create', result_status: 'success', write_outcome: 'executed_no_effect' },
  ] } })
  const { container } = open()
  await screen.findByText('Ausgeführte Schritte (1)')
  const steps = container.querySelector('[data-sara-executed-steps]')!
  expect(steps.textContent).toContain('ohne Wirkung')
  expect(steps.textContent).not.toMatch(/erledigt|ausgeführt|angelegt|task_create/)
})

it('renders the recorded reason separately from the retry button', () => {
  const attribution: ChatAnsweredBy = { ...normalAttribution, provider: 'qwen', model_label: 'Qwen Flash',
    failed_over_from: { model: 'DeepSeek Flash', model_id: 'deepseek-flash', provider: 'deepseek',
      http_status: 401, reason: 'PROVIDER_HTTP_ERROR' } }
  const { container } = open(attribution, false, vi.fn())
  const line = container.querySelector('[data-sara-answered-by]')
  expect(line).toHaveTextContent('Antwort von Qwen Flash (Ersatz). Dein gewähltes Modell DeepSeek Flash hat nicht geantwortet. DeepSeek hat den Zugriff abgelehnt (401).')
  expect(line).not.toHaveTextContent('Denken')
  expect(line?.querySelector('button')).toBeNull()
  expect(screen.getByRole('button', { name: 'Mit DeepSeek Flash neu beantworten' })).toBeVisible()
})
it('clicks the selected-model offer once without changing the old answer text', () => {
  const retry = vi.fn()
  const attribution: ChatAnsweredBy = { ...normalAttribution, failed_over_from: {
    model: 'DeepSeek Flash', model_id: 'deepseek-flash', provider: 'deepseek', reason: 'PROVIDER_HTTP_ERROR', http_status: 401 } }
  const { container } = open(attribution, false, retry)
  const before = container.textContent
  fireEvent.click(screen.getByRole('button', { name: 'Mit DeepSeek Flash neu beantworten' }))
  expect(retry).toHaveBeenCalledTimes(1)
  expect(container.textContent).toBe(before)
})
it('lets Core recover the selection from older completed answers', () => {
  const retry = vi.fn()
  open({ ...normalAttribution, failed_over_from: { model: 'DeepSeek Flash', reason: 'OTHER' } }, false, retry)
  fireEvent.click(screen.getByRole('button', { name: 'Mit DeepSeek Flash neu beantworten' }))
  expect(retry).toHaveBeenCalledTimes(1)
})

it('shows below the answer that a save still runs, then the saved sentence, or why it failed', async () => {
  const source = { source_message_id: null, thread_id: null, source_quote: null }
  const details = (entries: unknown[], saving: boolean) => ({ ...base, memory_pass: { status: null, reason: null, saving, entries: [] },
    tools: { ...base.tools, executed: [{ tool_key: 'knowledge_remember', after_answer: true, entries }] } }) as unknown as ChatRunDetails
  const footer = (container: HTMLElement) => container.querySelector('[data-answer-metadata]')
  api.read.mockResolvedValue(details([], true))
  const first = open(null, false, undefined, true)
  await waitFor(() => expect(footer(first.container)).toHaveTextContent(catalogue.knowledgeReceipt.saving))
  expect(first.container.querySelector('[data-saved-after-answer]')).toBeNull()
  first.unmount()
  api.read.mockResolvedValue(details([{ unit_id: 'unit', action: 'stored', activated: true, kind: 'constraint', said_by: 'owner',
    wording: 'Berichte kommen freitags.', source }], false))
  const second = open(null, false, undefined, true)
  expect(await screen.findByText('Gemerkt: Berichte kommen freitags.')).toBeVisible()
  second.unmount()
  api.read.mockResolvedValue(details([{ unit_id: null, action: 'rejected', activated: false, kind: null,
    error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', source }], false))
  const third = open(null, false, undefined, true)
  await waitFor(() => expect(footer(third.container)).toHaveTextContent('Speichern fehlgeschlagen: '))
  expect(third.container.querySelector('[data-saved-after-answer]')).toBeNull()
})

it('reports each active scratchpad line once, separately from knowledge, even on a scratchpad-only turn', async () => {
  const note = { unit_id: 'line', kind: 'chat_note', action: 'stored', activated: true }
  const memory = { status: 'completed', reason: 'committed', saving: false, entries: [
    note, { ...note }, { ...note, unit_id: 'inactive', activated: false }, { ...note, unit_id: null },
  ] }
  api.read.mockResolvedValue({ ...base, memory_pass: memory })
  const first = open(null, false, undefined, true)
  const footer = (container: HTMLElement) => container.querySelector('[data-answer-metadata]')
  await waitFor(() => expect(footer(first.container)).toHaveTextContent('1 Eintrag im Scratchpad'))
  expect(footer(first.container)).not.toHaveTextContent(catalogue.answerFooter.rememberedNone)
  first.unmount()
  api.read.mockResolvedValue({ ...base, memory_pass: { ...memory, entries: [...memory.entries,
    { ...note, unit_id: 'second', action: 'updated' },
    { ...note, unit_id: 'fact', kind: 'fact', said_by: 'owner' },
  ] } })
  const second = open(null, false, undefined, true)
  await waitFor(() => expect(footer(second.container)).toHaveTextContent('1 Notiz gemerkt: 1 von dir gesagt · 2 Einträge im Scratchpad'))
})
