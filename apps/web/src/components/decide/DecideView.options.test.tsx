import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import common from '../../../messages/de/common.json'
import notifications from '../../../messages/de/notifications.json'
import { DecideView } from './DecideView'

const m = vi.hoisted(() => ({ feedback: vi.fn(), choose: vi.fn(), send: vi.fn(), discard: vi.fn(),
  view: 'cards', version: 1, options: true, proposals: false, accept: vi.fn(), reject: vi.fn(), toast: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => '/decide', useSearchParams: () => new URLSearchParams(`view=${m.view}`) }))
vi.mock('@/lib/api/autonomy', () => ({ getApprovals: async () => ({ approvals: [] }) }))
vi.mock('@/lib/toast', () => ({ toast: m.toast }))
vi.mock('@/features/work/work-read-data', () => ({ useWorkReadScope: () => ({ scope: { userId: 'owner', tenantId: 'tenant' } }) }))
vi.mock('@/components/notifications/NotificationProvider', () => ({ useNotifications: () => ({ refreshNotifications: vi.fn() }) }))
vi.mock('@/lib/api/proposals', () => ({ getProposals: async () => m.proposals ? [{ id: 'proposal', title: 'TEST Vorschlag', type: 'summary' }] : [],
  acceptProposal: m.accept, rejectProposal: m.reject, updateProposal: vi.fn() }))
vi.mock('@/lib/api/start', () => ({ getStartOverview: async () => ({ blocks: { attention_queue: { items: [] } } }) }))
vi.mock('@/features/communication/compose/Composer', () => ({ Composer: () => null }))
const alternatives = [{ label: 'Absage', subject: 'TEST Absage', body_text: 'Leider passt Donnerstag nicht.' },
  { label: 'Erst nachfragen', subject: 'TEST Nachfrage', body_text: 'Welche Uhrzeit ist am Donnerstag vorgesehen?' }]
const draft = () => ({ id: 'draft', version: m.version, subject: 'TEST Zusage', body_text: 'Donnerstag passt.', state: 'draft',
  source_account_id: 'account', to_addrs: [{ email: 'erika.muster@example.invalid' }], cc_addrs: [], bcc_addrs: [], attachments: [], contact_id: null,
  created_at: '2026-11-03T09:00:00Z', body_html: null,
  decision_options: m.options ? { id: 'options', target_version: 1, alternatives, rejection_reasons: ['Zu verbindlich', 'Termin noch offen'] } : null })
vi.mock('@/lib/api/outbound', () => ({ outboundApi: {
  drafts: async () => ({ items: m.proposals ? [] : [draft()], total: m.proposals ? 0 : 1, next_cursor: null }),
  decisionFeedback: m.feedback, chooseDraftAlternative: m.choose, sendDraft: m.send, discardDraft: m.discard,
  capabilities: async () => ({ can_send: true, draft: { id: 'draft', version: m.version }, senders: [{ account_id: 'account', address: { email: 'me@example.invalid' } }] }),
} }))
let client: QueryClient
beforeEach(() => {
  vi.clearAllMocks(); m.view = 'cards'; m.version = 1; m.options = true; m.proposals = false
  m.feedback.mockResolvedValue({ id: 'feedback' }); m.send.mockResolvedValue({ state: 'queued' }); m.discard.mockResolvedValue({ state: 'discarded' })
  m.choose.mockImplementation(async (_id, _version, _request, _optionSet, index) => {
    m.version = 2
    return { ...draft(), ...alternatives[index], decision_options: null }
  })
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    pointerId = 1; pointerType = 'touch'
  })
})
afterEach(() => { client?.clear(); vi.unstubAllGlobals() })
async function setup() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <NextIntlClientProvider locale="de" messages={{ common, notifications }} timeZone="Europe/Vienna">
      <QueryClientProvider client={client}><DecideView /></QueryClientProvider>
    </NextIntlClientProvider>
  )
  expect((await screen.findByText(m.proposals ? 'TEST Vorschlag' : 'TEST Zusage')).closest('h2')).not.toBeNull()
  if (!m.proposals) await waitFor(() => expect(button('Freigeben und senden')).toBeEnabled())
}
function button(name: string) { return screen.getByText(name).closest('button')! }
function swipe(direction: 'left' | 'right') {
  const card = document.querySelector('section')!
  Object.defineProperty(card, 'setPointerCapture', { value: vi.fn() })
  fireEvent.pointerDown(card, { clientX: 200, clientY: 100 })
  fireEvent.pointerUp(card, { clientX: direction === 'left' ? 100 : 300, clientY: 100 })
}
function selectAlternative(label: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name: label }), { button: 0, ctrlKey: false })
}
it.each(['cards', 'table'])('10.72 previews the saved second alternative and approves its server-bound next version in %s', async view => {
  m.view = view; await setup()
  selectAlternative('Erst nachfragen')
  expect(screen.getByRole('heading', { name: 'TEST Nachfrage' })).toBeVisible()
  expect(screen.getByText(alternatives[1].body_text)).toBeVisible()
  expect(screen.getByText('Donnerstag passt.')).toHaveAttribute('aria-hidden', 'true')
  fireEvent.click(button('Freigeben und senden'))
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ choice: 'alternative', version: 2,
    option_set_id: 'options', alternative_index: 1, alternative_label: 'Erst nachfragen', reason_chips: [] })))
  expect(m.choose).toHaveBeenCalledWith('draft', 1, expect.any(String), 'options', 1)
  expect(m.send).toHaveBeenCalledWith({ draft_id: 'draft', draft_version: 2, request_id: expect.any(String) })
  expect(m.choose.mock.invocationCallOrder[0]).toBeLessThan(m.send.mock.invocationCallOrder[0])
  expect(m.send.mock.invocationCallOrder[0]).toBeLessThan(m.feedback.mock.invocationCallOrder[0])
  if (view === 'table') {
    expect(screen.getByRole('columnheader', { name: 'Gewählt' })).toBeVisible()
    expect(screen.getByRole('cell', { name: 'Erst nachfragen' })).toBeVisible()
  }
})
it('10.72 left swipe offers standard reasons first and a single tap stores exactly the chip', async () => {
  await setup(); swipe('left')
  await screen.findByText('Warum? (optional)')
  const names = Array.from(document.querySelectorAll('button')).map(button => button.textContent)
  const first = names.indexOf('Nicht mehr nötig')
  expect(names.slice(first, first + 4)).toEqual(['Nicht mehr nötig', 'Redundant', 'Zu verbindlich', 'Termin noch offen'])
  fireEvent.click(button('Redundant'))
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ choice: 'rejected', version: 1,
    option_set_id: 'options', reason_chips: [{ source: 'standard', key: 'redundant', text: 'Redundant' }] })))
  expect(m.feedback.mock.calls[0][0]).not.toHaveProperty('text')
  expect(m.send).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByText('Warum? (optional)')).not.toBeInTheDocument())
})
it('10.72 more details combines multiple chips and the literal comment; skip sends neither chips nor text', async () => {
  await setup(); fireEvent.click(button('Verwerfen'))
  await screen.findByText('Warum? (optional)')
  fireEvent.click(button('Weitere Angaben'))
  fireEvent.click(button('Nicht mehr nötig'))
  fireEvent.click(button('Zu verbindlich'))
  fireEvent.change(screen.getByRole('textbox', { name: 'Kommentar an SARA' }), { target: { value: '  zu förmlich\n' } })
  fireEvent.click(button('Speichern'))
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ text: '  zu förmlich\n', reason_chips: [
    { source: 'standard', key: 'not_needed', text: 'Nicht mehr nötig' }, { source: 'sara', key: 'sara:0', text: 'Zu verbindlich' },
  ] })))
})
it('10.72 skip records rejected without an invented sentence', async () => {
  await setup(); fireEvent.click(button('Verwerfen'))
  await screen.findByText('Warum? (optional)'); fireEvent.click(button('Überspringen'))
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ choice: 'rejected', reason_chips: [] })))
  expect(m.feedback.mock.calls[0][0]).not.toHaveProperty('text')
})
it('10.72 right swipe accepts the displayed draft as is and records its option set', async () => {
  await setup(); swipe('right')
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ choice: 'accepted_as_is', version: 1,
    option_set_id: 'options', alternative_index: null, alternative_label: null, reason_chips: [] })))
  expect(m.choose).not.toHaveBeenCalled()
  expect(m.send).toHaveBeenCalledWith({ draft_id: 'draft', draft_version: 1, request_id: expect.any(String) })
})
it('10.72 right swipe accepts the selected alternative and sends its server-bound next version', async () => {
  await setup()
  selectAlternative('Erst nachfragen')
  expect(screen.getByRole('heading', { name: 'TEST Nachfrage' })).toBeVisible()
  expect(screen.getByText(alternatives[1].body_text)).toBeVisible()
  expect(screen.getByText('Donnerstag passt.')).toHaveAttribute('aria-hidden', 'true')

  swipe('right')

  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ choice: 'alternative', version: 2,
    option_set_id: 'options', alternative_index: 1, alternative_label: 'Erst nachfragen', reason_chips: [] })))
  expect(m.choose).toHaveBeenCalledWith('draft', 1, expect.any(String), 'options', 1)
  expect(m.send).toHaveBeenCalledWith({ draft_id: 'draft', draft_version: 2, request_id: expect.any(String) })
  expect(m.choose.mock.invocationCallOrder[0]).toBeLessThan(m.send.mock.invocationCallOrder[0])
  expect(m.send.mock.invocationCallOrder[0]).toBeLessThan(m.feedback.mock.invocationCallOrder[0])
})
it('10.72 chat without alternatives has no empty switch; proposals get only the two fixed reasons', async () => {
  m.options = false; await setup()
  expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
  client.clear()
})
it('10.72 proposals show no prepared options and retain rejection with two fixed reasons', async () => {
  m.proposals = true; await setup()
  expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
  fireEvent.click(button('Verwerfen'))
  await screen.findByText('Warum? (optional)')
  expect(button('Nicht mehr nötig')).toBeVisible()
  expect(button('Redundant')).toBeVisible()
  expect(screen.queryByText('Zu verbindlich')).not.toBeInTheDocument()
  expect(m.reject).toHaveBeenCalledWith('proposal', '')
})

it('10.72 a failed choice receipt exposes a manual feedback retry and never resends the mail', async () => {
  m.feedback.mockRejectedValueOnce(new Error('feedback unavailable')).mockResolvedValueOnce({ id: 'feedback' })
  await setup(); fireEvent.click(button('Freigeben und senden'))
  await waitFor(() => expect(m.toast).toHaveBeenCalled())
  expect(m.send).toHaveBeenCalledTimes(1)
  const retryAction = m.toast.mock.calls[0][0].action
  retryAction.props.onClick()
  await waitFor(() => expect(m.feedback).toHaveBeenCalledTimes(2))
  expect(m.feedback.mock.calls[0][0]).toEqual(m.feedback.mock.calls[1][0])
  expect(m.send).toHaveBeenCalledTimes(1)
})
