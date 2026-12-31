import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutboundCapabilities, OutboundDraft, OutboundSendStatus } from '@/lib/api/outbound'

vi.mock('next-intl', () => ({
  useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
    const scope = namespace?.replace('crm.contactsV2.compose', '').replace(/^\./, '')
    const full = scope ? `${scope}.${key}` : key
    return values ? `${full} ${JSON.stringify(values)}` : full
  },
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
}))

const api = vi.hoisted(() => ({
  capabilities: vi.fn(),
  draft: vi.fn(),
  drafts: vi.fn(),
  createDraft: vi.fn(),
  saveDraft: vi.fn(),
  discardDraft: vi.fn(),
  sendDraft: vi.fn(),
  sendStatus: vi.fn(),
  sends: vi.fn(),
  cancelSend: vi.fn(),
  reconcileSend: vi.fn(),
  retrySend: vi.fn(),
  reopenDraft: vi.fn(),
  attachmentCandidates: vi.fn(),
  uploadAttachment: vi.fn(),
}))

vi.mock('@/lib/api/outbound', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/outbound')>('@/lib/api/outbound')
  return { ...actual, outboundApi: api }
})

import { OutboundHttpError } from '@/lib/api/outbound'
import { Composer } from './Composer'

const contactId = '00000000-0000-4000-8000-000000000001'

function capabilities(overrides: Partial<OutboundCapabilities> = {}): OutboundCapabilities {
  return {
    can_compose: true,
    compose_reason_code: null,
    can_send: true,
    send_reason_code: null,
    senders: [
      {
        account_id: 'acc-1',
        provider: 'google',
        address: { email: 'me@example.com' },
        label: 'Work',
        state: 'ready',
      },
    ],
    draft: null,
    delivery: { automatic: 'inactive', reason_code: 'drain_not_enabled', observed_at: null },
    commands: {
      cancel: { available: false, reason_code: 'schema_pending' },
      reconcile: { available: false, reason_code: 'schema_pending' },
      reopen: { available: false, reason_code: 'schema_pending' },
    },
    attachment_sources: ['dam', 'upload'],
    binding: { schema: 'pending', pending_migration: 'M2' },
    ...overrides,
  }
}

function draft(overrides: Partial<OutboundDraft> = {}): OutboundDraft {
  return {
    id: 'draft-1',
    version: 1,
    contact_id: contactId,
    source_account_id: 'acc-1',
    to_addrs: [{ email: 'anna@example.com' }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: 'Offer',
    body_text: 'Hello',
    body_html: null,
    reply_message_id: null,
    thread_id: null,
    proposal_source_revision_id: null,
    attachments: [],
    state: 'draft',
    updated_at: '2026-09-19T10:00:00.000Z',
    ...overrides,
  }
}

function status(overrides: Partial<OutboundSendStatus> = {}): OutboundSendStatus {
  return {
    id: 'send-1',
    draft_id: 'draft-1',
    draft_version: 1,
    state: 'queued',
    provider: 'google',
    sender: { email: 'me@example.com', name: null },
    recipients: { to: [{ email: 'anna@example.com', name: null }], cc: [], bcc: [] },
    subject: 'Offer',
    attachments: [],
    created_at: '2026-09-19T10:00:00.000Z',
    updated_at: '2026-09-19T10:00:00.000Z',
    sent_at: null,
    cancelled_at: null,
    attempts: 0,
    next_retry_at: null,
    retry_eligible: false,
    provider_reference: null,
    error: null,
    late_acceptance: null,
    reconciliation: null,
    commands: {
      cancel: { available: false, reason_code: 'schema_pending' },
      reconcile: { available: false, reason_code: 'not_unknown' },
      retry: { available: false, reason_code: 'not_retryable', duplicate_risk: false },
      reopen: { available: false, reason_code: 'not_reopenable' },
    },
    binding: { schema: 'pending', pending_migration: 'M2' },
    ...overrides,
  }
}

function renderComposer(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onOpenChange = vi.fn()
  const onDraftChange = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <Composer
        open
        onOpenChange={onOpenChange}
        contactId={contactId}
        contactAddresses={['anna@example.com']}
        onDraftChange={onDraftChange}
        {...props}
      />
    </QueryClientProvider>
  )
  return { onOpenChange, onDraftChange, client }
}

// The canonical select scrolls to the chosen option when it opens; jsdom has no scrollIntoView.
Element.prototype.scrollIntoView = () => undefined

const online = { value: true }

describe('Composer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    online.value = true
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => online.value,
    })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    })
    api.capabilities.mockResolvedValue(capabilities())
    api.drafts.mockResolvedValue({ items: [], total: 0 })
    api.sends.mockResolvedValue({ items: [], total: 0 })
    api.attachmentCandidates.mockResolvedValue({ items: [], total: 0, next_cursor: null })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows Core’s reason instead of composing for a contact in the trash', async () => {
    api.capabilities.mockResolvedValue(
      capabilities({
        can_compose: false,
        compose_reason_code: 'contact_in_trash',
        can_send: false,
        send_reason_code: 'contact_in_trash',
      })
    )
    renderComposer()
    expect(await screen.findByText('composeReason.contact_in_trash')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'save' })).toBeDisabled()
    expect(api.capabilities).toHaveBeenCalledWith({ contactId, draftId: null })
  })

  it('lists a sender that needs reconnecting but does not let it be chosen', async () => {
    api.capabilities.mockResolvedValue(
      capabilities({
        can_send: false,
        send_reason_code: 'sender_reauth_required',
        senders: [
          {
            account_id: 'acc-2',
            provider: 'microsoft',
            address: { email: 'old@example.com' },
            label: null,
            state: 'reauth_required',
          },
        ],
      })
    )
    renderComposer()
    await screen.findByText('sendReason.sender_reauth_required')
    const sender = screen.getByLabelText('from')
    sender.focus()
    fireEvent.keyDown(sender, { key: 'ArrowDown' })
    const option = await screen.findByRole('option', { name: /old@example.com/ })
    expect(option).toHaveAttribute('aria-disabled', 'true')
    expect(option.textContent).toContain('senderState.reauth_required')
    expect(screen.getByText('sendReason.sender_reauth_required')).toBeInTheDocument()
    // The open list hides the rest of the page from assistive technology.
    expect(screen.getByRole('button', { name: 'send', hidden: true })).toBeDisabled()
  })

  it('autosaves a new draft once and reports its id for the URL', async () => {
    api.createDraft.mockResolvedValue(draft({ subject: 'Hello there', to_addrs: [] }))
    const { onDraftChange } = renderComposer()
    await screen.findByRole('combobox', { name: 'from' })
    await waitFor(() => expect(api.capabilities).toHaveBeenCalled())
    fireEvent.change(screen.getByLabelText('subject'), { target: { value: 'Hello there' } })
    await waitFor(() => expect(api.createDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(api.createDraft.mock.calls[0]?.[1]).toMatchObject({
      subject: 'Hello there',
      contact_id: contactId,
      body_html: null,
    })
    await waitFor(() => expect(onDraftChange).toHaveBeenCalledWith('draft-1'))
    expect(await screen.findByText(/draftVersion/)).toBeInTheDocument()
  })

  it('reflects Core’s pinned default sender so later autosaves keep that exact account', async () => {
    api.createDraft.mockResolvedValue(draft({ subject: 'Hello there' }))
    api.saveDraft.mockResolvedValue(draft({ version: 2, subject: 'Hello there' }))
    renderComposer()

    fireEvent.change(screen.getByLabelText('subject'), { target: { value: 'Hello there' } })
    await waitFor(() => expect(api.createDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await waitFor(() =>
      expect(screen.getByLabelText('from')).toHaveTextContent('Work <me@example.com>')
    )

    fireEvent.change(screen.getByLabelText('cc'), { target: { value: 'copy@example.com' } })
    await waitFor(() => expect(api.saveDraft).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(api.saveDraft.mock.calls[0]?.[3]).toMatchObject({ source_account_id: 'acc-1' })
  })

  it('offers saved drafts of the contact and resumes the chosen one', async () => {
    api.drafts.mockResolvedValue({
      items: [draft({ id: 'draft-7', version: 4, subject: 'Follow-up' })],
      total: 3,
    })
    api.draft.mockResolvedValue(draft({ id: 'draft-7', version: 4, subject: 'Follow-up' }))
    const { onDraftChange } = renderComposer()
    expect(await screen.findByText('drafts.countPartial {"shown":1,"total":3}')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'drafts.resume' }))
    expect(onDraftChange).toHaveBeenCalledWith('draft-7')
    await waitFor(() =>
      expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Follow-up')
    )
    expect(screen.queryByRole('button', { name: 'drafts.showMore' })).toBeNull()
  })

  it('embeds the canonical editor in Decide, reports the new version and closes without saving it twice', async () => {
    api.draft.mockResolvedValue(draft())
    api.saveDraft.mockResolvedValue(draft({ version: 2, body_text: 'Meine Korrektur' }))
    const onSaved = vi.fn()
    const { onOpenChange } = renderComposer({ draftId: 'draft-1', inline: true, onSaved })
    await waitFor(() => expect((screen.getByLabelText('body') as HTMLTextAreaElement).value).toBe('Hello'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'send' })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.change(screen.getByLabelText('body'), { target: { value: 'Meine Korrektur' } })
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ version: 2, body_text: 'Meine Korrektur' })), { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(api.saveDraft).toHaveBeenCalledTimes(1)
    expect(api.saveDraft).toHaveBeenCalledWith('draft-1', 1, expect.any(String), expect.objectContaining({ body_text: 'Meine Korrektur' }))
  })

  it('shows a version conflict with a reload instead of overwriting', async () => {
    api.draft.mockResolvedValue(draft())
    api.saveDraft.mockRejectedValue(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() =>
      expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Offer')
    )
    fireEvent.change(screen.getByLabelText('subject'), { target: { value: 'Offer v2' } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(await screen.findByText('conflict')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'reload' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
  })

  it('shows the changed draft after a stale send and requires a new explicit approval', async () => {
    const current = draft({ version: 2, subject: 'Updated offer', body_text: 'Updated content' })
    api.draft.mockReset()
      .mockResolvedValueOnce(draft())
      .mockResolvedValueOnce(current)
      .mockResolvedValue({ ...current, version: 3, state: 'queued' })
    api.sendDraft.mockReset()
      .mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
      .mockResolvedValueOnce({ id: 'send-1', draft_id: 'draft-1', state: 'queued' })
    api.sendStatus.mockResolvedValue(status())
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(screen.getByLabelText('subject')).toHaveValue('Updated offer'))
    expect(screen.getByLabelText('body')).toHaveValue('Updated content')
    expect(await screen.findByText('notice.reloaded')).toBeInTheDocument()
    expect(api.sendDraft).toHaveBeenCalledTimes(1)
    expect(api.sendDraft.mock.calls[0][0]).toMatchObject({ draft_id: 'draft-1', draft_version: 1 })
    expect(api.draft).toHaveBeenCalledTimes(2) // Refresh happens after rejection, never before approval.
    expect(screen.queryByRole('region', { name: 'deliveryTitle' })).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await screen.findByRole('region', { name: 'deliveryTitle' })
    expect(api.sendDraft).toHaveBeenCalledTimes(2)
    expect(api.sendDraft.mock.calls[1][0]).toMatchObject({ draft_id: 'draft-1', draft_version: 2 })
    expect(api.sendDraft.mock.calls[1][0].request_id).not.toBe(api.sendDraft.mock.calls[0][0].request_id)
  })

  it('preserves edits typed while the rejected send is loading its changed draft', async () => {
    const current = draft({ version: 2, subject: 'Server offer' })
    let resolveCurrent!: (value: OutboundDraft) => void
    const pending = new Promise<OutboundDraft>((resolve) => { resolveCurrent = resolve })
    api.draft.mockReset()
      .mockResolvedValueOnce(draft())
      .mockReturnValueOnce(pending)
      .mockResolvedValue(current)
    api.sendDraft.mockReset()
      .mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(api.draft).toHaveBeenCalledTimes(2))
    fireEvent.change(screen.getByLabelText('subject'), { target: { value: 'My unsaved edit' } })
    resolveCurrent(current)
    await waitFor(() => expect(screen.getByRole('button', { name: 'reload' })).toBeEnabled())
    expect(screen.getByLabelText('subject')).toHaveValue('My unsaved edit')
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
    expect(screen.queryByText('notice.reloaded')).toBeNull()
    expect(api.sendDraft).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    await waitFor(() => expect(screen.getByLabelText('subject')).toHaveValue('Server offer'))
    expect(api.sendDraft).toHaveBeenCalledTimes(1)
  })

  it('keeps sending blocked if the changed draft cannot load and reuses explicit reload', async () => {
    const current = draft({ version: 2, subject: 'Updated offer' })
    api.draft.mockReset()
      .mockResolvedValueOnce(draft())
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValue(current)
    api.sendDraft.mockReset()
      .mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    expect(await screen.findByText('draftUnavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
    expect(screen.getByLabelText('subject')).toHaveValue('Offer')
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    await waitFor(() => expect(screen.getByLabelText('subject')).toHaveValue('Updated offer'))
    expect(await screen.findByText('notice.reloaded')).toBeInTheDocument()
    expect(api.sendDraft).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
  })

  it('shows a queued send honestly when nothing drains the queue here, and locks the draft', async () => {
    api.draft
      .mockResolvedValueOnce(draft())
      .mockResolvedValue(draft({ version: 2, state: 'queued' }))
    api.sendDraft.mockResolvedValue({ id: 'send-1', draft_id: 'draft-1', state: 'queued' })
    api.sendStatus.mockResolvedValue(status())
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() =>
      expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Offer')
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    const panel = await screen.findByRole('region', { name: 'deliveryTitle' })
    expect(within(panel).getByText('delivery.queued')).toBeInTheDocument()
    expect(within(panel).getByText('deliveryInactive')).toBeInTheDocument()
    expect(api.sendDraft).toHaveBeenCalledWith(
      expect.objectContaining({ draft_id: 'draft-1', draft_version: 1 })
    )
    await waitFor(() => expect(screen.getByLabelText('subject')).toBeDisabled())
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
    // Cancel exists but waits for the schema update, and says so.
    expect(within(panel).getByRole('button', { name: 'cancelSend' })).toBeDisabled()
    expect(within(panel).getByText('commandReason.schema_pending')).toBeInTheDocument()
  })

  it('does not report success when Core refuses the send', async () => {
    api.draft.mockResolvedValue(draft())
    api.sendDraft.mockRejectedValue(
      new OutboundHttpError(422, 'Attachment is not ready', 'ATTACHMENT_UNAVAILABLE')
    )
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() =>
      expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Offer')
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'send' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    expect(await screen.findByText('commandError.ATTACHMENT_UNAVAILABLE')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'deliveryTitle' })).toBeNull()
  })

  it('resolves an uncertain delivery only through an explicit human decision', async () => {
    api.draft.mockResolvedValue(draft({ version: 2, state: 'queued' }))
    api.sends.mockResolvedValue({
      items: [
        status({
          state: 'delivery_unknown',
          draft_version: 1,
          attempts: 1,
          error: {
            code: 'PROVIDER_SERVER_ERROR',
            message: 'x',
            retry_after_seconds: null,
            http_status: 503,
          },
        }),
      ],
      total: 1,
    })
    api.sendStatus.mockResolvedValue(
      status({
        state: 'delivery_unknown',
        draft_version: 1,
        attempts: 1,
        error: {
          code: 'PROVIDER_SERVER_ERROR',
          message: 'x',
          retry_after_seconds: null,
          http_status: 503,
        },
        commands: {
          cancel: { available: false, reason_code: 'not_cancellable' },
          reconcile: { available: true, reason_code: null },
          retry: { available: true, reason_code: null, duplicate_risk: true },
          reopen: { available: false, reason_code: 'not_reopenable' },
        },
      })
    )
    api.retrySend.mockResolvedValue(status({ state: 'queued' }))
    renderComposer({ draftId: 'draft-1' })
    const panel = await screen.findByRole('region', { name: 'deliveryTitle' })
    expect(
      await within(panel).findByText('deliveryError.PROVIDER_SERVER_ERROR')
    ).toBeInTheDocument()
    expect(within(panel).queryByText('delivery.sent')).toBeNull()
    // The reconcile form needs reference and detail before it records anything.
    const record = await within(panel).findByRole('button', { name: 'reconcile.submit' })
    expect(record).toBeDisabled()
    fireEvent.change(within(panel).getByLabelText('reconcile.reference'), {
      target: { value: 'gmail-123' },
    })
    fireEvent.change(within(panel).getByLabelText('reconcile.detail'), {
      target: { value: 'Found it in Sent' },
    })
    expect(record).toBeEnabled()
    const again = within(panel).getByRole('button', { name: 'retryAnyway' })
    expect(again).toBeDisabled()
    fireEvent.click(within(panel).getByLabelText('duplicateRiskAck'))
    expect(again).toBeEnabled()
    fireEvent.click(again)
    await waitFor(() => expect(api.retrySend).toHaveBeenCalledWith('send-1', true))
    expect(api.reconcileSend).not.toHaveBeenCalled()
  })

  it('records a reconciliation with the evidence the user entered', async () => {
    api.draft.mockResolvedValue(draft({ version: 2, state: 'queued' }))
    const unknown = status({
      state: 'delivery_unknown',
      attempts: 1,
      commands: {
        cancel: { available: false, reason_code: 'not_cancellable' },
        reconcile: { available: true, reason_code: null },
        retry: { available: true, reason_code: null, duplicate_risk: true },
        reopen: { available: false, reason_code: 'not_reopenable' },
      },
    })
    api.sends.mockResolvedValue({ items: [unknown], total: 1 })
    api.sendStatus.mockResolvedValue(unknown)
    const sent = status({ state: 'sent', provider_reference: 'gmail-123' })
    api.reconcileSend.mockImplementation(async () => {
      api.sendStatus.mockResolvedValue(sent)
      return sent
    })
    renderComposer({ draftId: 'draft-1' })
    const panel = await screen.findByRole('region', { name: 'deliveryTitle' })
    fireEvent.change(await within(panel).findByLabelText('reconcile.reference'), {
      target: { value: 'gmail-123' },
    })
    fireEvent.change(within(panel).getByLabelText('reconcile.detail'), {
      target: { value: 'Found it in Sent' },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'reconcile.submit' }))
    await waitFor(() => expect(api.reconcileSend).toHaveBeenCalled())
    expect(api.reconcileSend.mock.calls[0]?.[0]).toBe('send-1')
    expect(api.reconcileSend.mock.calls[0]?.[1]).toMatchObject({
      resolution: 'sent',
      evidence: {
        source: 'provider_sent_item',
        reference: 'gmail-123',
        detail: 'Found it in Sent',
      },
    })
    expect(await within(panel).findByText('sentNote')).toBeInTheDocument()
  })

  it('cancels an unclaimed send once Core offers it and edits the handed-back draft', async () => {
    api.draft
      .mockResolvedValueOnce(draft({ version: 2, state: 'queued' }))
      .mockResolvedValue(draft({ version: 3, state: 'draft' }))
    const queued = status({
      commands: {
        cancel: { available: true, reason_code: null },
        reconcile: { available: false, reason_code: 'not_unknown' },
        retry: { available: false, reason_code: 'not_retryable', duplicate_risk: false },
        reopen: { available: false, reason_code: 'not_reopenable' },
      },
    })
    api.sends.mockResolvedValue({ items: [queued], total: 1 })
    api.sendStatus.mockResolvedValue(queued)
    api.cancelSend.mockResolvedValue(status({ state: 'cancelled' }))
    renderComposer({ draftId: 'draft-1' })
    const panel = await screen.findByRole('region', { name: 'deliveryTitle' })
    const cancel = await within(panel).findByRole('button', { name: 'cancelSend' })
    await waitFor(() => expect(cancel).toBeEnabled())
    fireEvent.click(cancel)
    await waitFor(() => expect(api.cancelSend).toHaveBeenCalledWith('send-1'))
    expect(await screen.findByText('notice.cancelled')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('subject')).toBeEnabled())
    expect(screen.queryByRole('region', { name: 'deliveryTitle' })).toBeNull()
  })

  it('warns about unsaved input instead of closing', async () => {
    const { onOpenChange } = renderComposer()
    await screen.findByRole('combobox', { name: 'from' })
    await waitFor(() => expect(api.capabilities).toHaveBeenCalled())
    fireEvent.change(screen.getByLabelText('body'), { target: { value: 'Draft text' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'close' }).at(-1)!)
    expect(await screen.findByText('unsavedWarning')).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('keeps sending off while offline', async () => {
    online.value = false
    api.draft.mockResolvedValue(draft())
    renderComposer({ draftId: 'draft-1' })
    await waitFor(() =>
      expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Offer')
    )
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
    expect(screen.getAllByText(/^offline/).length).toBeGreaterThan(0)
  })

  it('prefills a reply and keeps its thread reference', async () => {
    api.createDraft.mockResolvedValue(draft({ reply_message_id: 'm-1', thread_id: 't-1' }))
    renderComposer({
      reply: {
        messageId: 'm-1',
        threadId: 't-1',
        subject: 'Offer',
        to: ['anna@example.com'],
        accountId: 'acc-1',
      },
    })
    await screen.findByRole('combobox', { name: 'from' })
    await waitFor(() => expect(api.capabilities).toHaveBeenCalled())
    expect((screen.getByLabelText('subject') as HTMLInputElement).value).toBe('Re: Offer')
    expect((screen.getByLabelText('to') as HTMLInputElement).value).toBe('anna@example.com')
    expect(screen.getByText('replyContext')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('body'), { target: { value: 'Thanks' } })
    await waitFor(() => expect(api.createDraft).toHaveBeenCalled(), { timeout: 3000 })
    expect(api.createDraft.mock.calls[0]?.[1]).toMatchObject({
      reply_message_id: 'm-1',
      thread_id: 't-1',
      subject: 'Re: Offer',
      source_account_id: 'acc-1',
    })
  })

  it("opens straight on a known send (from the contact's list) without looking it up", async () => {
    api.draft.mockResolvedValue(draft({ version: 2, state: 'queued' }))
    api.sendStatus.mockResolvedValue(
      status({
        state: 'failed',
        error: {
          code: 'PROVIDER_REJECTED',
          message: 'x',
          retry_after_seconds: null,
          http_status: 400,
        },
      })
    )
    renderComposer({ draftId: 'draft-1', send: { id: 'send-1', state: 'failed' } })
    const panel = await screen.findByRole('region', { name: 'deliveryTitle' })
    expect(within(panel).getByText('delivery.failed')).toBeInTheDocument()
    expect(api.sendStatus).toHaveBeenCalledWith('send-1')
    expect(api.sends).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByLabelText('subject')).toBeDisabled())
  })
})
