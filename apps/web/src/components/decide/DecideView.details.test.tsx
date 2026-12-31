import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import common from '../../../messages/de/common.json'
import notifications from '../../../messages/de/notifications.json'
import { DecideView } from './DecideView'

const m = vi.hoisted(() => ({ discard: vi.fn(), feedback: vi.fn(), send: vi.fn(), view: 'cards' }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => '/decide', useSearchParams: () => new URLSearchParams(`view=${m.view}`) }))
vi.mock('@/lib/api/autonomy', () => ({ getApprovals: async () => ({ approvals: [] }) }))
vi.mock('@/features/work/work-read-data', () => ({ useWorkReadScope: () => ({ scope: { userId: 'test', tenantId: 'tenant' } }) }))
vi.mock('@/components/notifications/NotificationProvider', () => ({ useNotifications: () => ({ refreshNotifications: vi.fn() }) }))
vi.mock('@/lib/api/proposals', () => ({ getProposals: async () => [], acceptProposal: vi.fn(), rejectProposal: vi.fn(), updateProposal: vi.fn() }))
vi.mock('@/lib/api/start', () => ({ getStartOverview: async () => ({ blocks: { attention_queue: { items: [] } } }) }))
const draft = { id: 'draft', version: 1, subject: 'TEST Entscheidung', body_text: 'Original', state: 'draft',
  source_account_id: 'account', to_addrs: [{ email: 'tester@example.invalid' }], cc_addrs: [], bcc_addrs: [], attachments: [], contact_id: null,
  created_at: '2026-10-19T09:00:00Z', decision_context: { origin: 'chat', chat_href: '/chat?conversation=test',
    reply: { id: 'mail', from_name: 'Jörg', from_email: 'joerg@example.invalid', subject: 'Originalmail', date: '2026-10-17T09:33:00Z', excerpt: 'Erste Zeile\nZweite Zeile' } } }
vi.mock('@/lib/api/outbound', () => ({ outboundApi: {
  drafts: async () => ({ items: [draft], total: 1, next_cursor: null }), discardDraft: m.discard, decisionFeedback: m.feedback, sendDraft: m.send,
  capabilities: async () => ({ can_send: true, draft: { id: 'draft', version: 1 }, senders: [{ account_id: 'account', address: { email: 'me@example.invalid' } }] }),
} }))
vi.mock('@/features/communication/compose/Composer', () => ({ Composer: ({ onSaved, onOpenChange }: any) => <button onClick={() => { onSaved({ ...draft, version: 2, body_text: 'Meine Korrektur' }); onOpenChange(false) }}>Editor speichern</button> }))
beforeEach(() => { vi.clearAllMocks(); m.view = 'cards'; m.discard.mockResolvedValue({}); m.feedback.mockResolvedValue({ id: 'comment' }) })
function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <NextIntlClientProvider locale="de" messages={{ common, notifications }} timeZone="Europe/Vienna">
      <QueryClientProvider client={client}><DecideView /></QueryClientProvider>
    </NextIntlClientProvider>
  )
  return client
}
it.each(['cards', 'table'])('does not update DecideView while a %s item creates its capabilities query', async view => {
  m.view = view
  const renderUpdates: string[] = []
  const originalError = console.error
  const errors = vi.spyOn(console, 'error').mockImplementation((...args) => {
    if (String(args[0]).includes('Cannot update a component')) {
      renderUpdates.push(`${args.join(' ')}\n${new Error().stack}`)
    } else originalError(...args)
  })
  const client = setup()
  try {
    expect(await screen.findByText('TEST Entscheidung')).toBeVisible()
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['decide'] })
      .find(query => query.queryKey.includes('capabilities'))?.state.status).toBe('success'))
    expect(renderUpdates).toEqual([])
  } finally {
    errors.mockRestore()
    client.clear()
  }
})
it('preserves the slow-read edge and ignores notifications queued before unmount', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <NextIntlClientProvider locale="de" messages={{ common, notifications }} timeZone="Europe/Vienna">
      <QueryClientProvider client={client}><DecideView /></QueryClientProvider>
    </NextIntlClientProvider>
  )
  await screen.findByText('TEST Entscheidung')
  await waitFor(() => expect(client.isFetching()).toBe(0))
  const scopeKey = client.getQueryCache().findAll({ queryKey: ['decide'] })[0].queryKey[1]
  vi.useFakeTimers()
  let resolveRead!: (value: string) => void
  const read = () => new Promise<string>(resolve => { resolveRead = resolve })
  const edge = () => view.container.querySelector('main > div[aria-hidden="true"]')
  const timers = vi.spyOn(window, 'setTimeout')
  try {
    let pending!: Promise<string>
    act(() => { pending = client.fetchQuery({ queryKey: ['decide', scopeKey, 'slow-read'], queryFn: read }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(5001) })
    expect(edge()).not.toBeNull()
    await act(async () => {
      resolveRead('done')
      await pending
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(edge()).toBeNull()
    timers.mockClear()
    act(() => {
      pending = client.fetchQuery({ queryKey: ['decide', scopeKey, 'retired-read'], queryFn: read })
      void pending.catch(() => undefined) // Unmount intentionally cancels this scoped read.
      view.unmount()
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(timers.mock.calls.filter(([, delay]) => delay === 5000)).toHaveLength(0)
    await act(async () => { resolveRead('retired'); await pending.catch(() => undefined) })
  } finally {
    view.unmount()
    client.clear()
    timers.mockRestore()
    vi.useRealTimers()
  }
})
it.each(['cards', 'table'])('shows age and closed details in %s, then preserves edited version and offers optional discard reason', async view => {
  m.view = view
  const client = setup()
  expect(await screen.findByText('TEST Entscheidung')).toBeVisible()
  expect(screen.getByText(/Antwort auf Mail von Jörg/)).toBeVisible()
  // The disclosure is the canonical Accordion: closed, its content is not in the document at all.
  const details = screen.getByRole('button', { name: 'Details' })
  expect(details).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('Originalmail')).not.toBeInTheDocument()
  fireEvent.click(details)
  expect(screen.getByText('Originalmail')).toBeVisible()
  fireEvent.click(screen.getByText('Bearbeiten').closest('button')!)
  fireEvent.click(screen.getByText('Editor speichern').closest('button')!)
  expect(await screen.findByText('Fassung 2')).toBeVisible()
  expect(screen.getByText('Meine Korrektur')).toBeVisible()
  fireEvent.click(screen.getByText('Verwerfen').closest('button')!)
  expect(await screen.findByText('Warum? (optional)')).toBeVisible()
  expect(m.discard).toHaveBeenCalledWith('draft', 2, expect.any(String))
  expect(m.feedback).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Weitere Angaben').closest('button')!)
  const text = 'zu förmlich, bitte kürzer'
  fireEvent.change(screen.getByRole('textbox', { name: 'Kommentar an SARA' }), { target: { value: text } })
  fireEvent.click(screen.getByText('Speichern').closest('button')!)
  await waitFor(() => expect(m.feedback).toHaveBeenCalledWith(expect.objectContaining({ kind: 'draft', target_id: 'draft', version: 2, text, decision: 'discard', choice: 'rejected', reason_chips: [] })))
  expect(m.send).not.toHaveBeenCalled()
  client.clear()
})
