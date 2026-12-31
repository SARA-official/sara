import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import translations from '../../../../../messages/de/chat.json'
import { OutboundHttpError, type OutboundDraft } from '@/lib/api/outbound'
import type { MailComposePreviewView } from '../../model/read-model'
import { MailComposePreviewCard } from './MailComposePreviewCard'

const mocks = vi.hoisted(() => ({
  openComposer: vi.fn(), createDraft: vi.fn(), draft: vi.fn(), sendDraft: vi.fn(), cancelSend: vi.fn(),
  statusRefresh: vi.fn(), permissionRefresh: vi.fn(),
  permission: { can_send: true, delivery: { automatic: 'active' }, senders: [], draft: { version: 99 } } as any,
  delivery: null as any,
  statusError: false,
  pollStopped: false,
}))
vi.mock('@/lib/api/outbound', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/api/outbound')>(),
  outboundApi: { createDraft: mocks.createDraft, draft: mocks.draft, sendDraft: mocks.sendDraft, cancelSend: mocks.cancelSend },
}))
vi.mock('@/features/communication/compose/composer-host-store', () => ({ openComposer: mocks.openComposer }))
vi.mock('@/lib/queries/outbound', () => ({
  useOutboundCapabilities: () => ({ data: mocks.permission, isError: false, refetch: mocks.permissionRefresh }),
  useOutboundSendStatus: () => ({ data: mocks.delivery, isError: mocks.statusError, pollStopped: mocks.pollStopped, refetch: mocks.statusRefresh }),
}))
vi.mock('@/design-system', () => ({ Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button> }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key.split('.').reduce((value: any, part) => value?.[part], translations.mailComposePreview) ?? key }))

const preview: MailComposePreviewView = {
  schema: 'sara.mail-compose-preview.v1', request_id: 'preview-a',
  draft_id: 'draft-a', draft_version: 1, subject: 'Gesehener Betreff', body_text: 'Gesehener Text',
  to_addrs: [{ email: 'owner@example.test' }], cc_addrs: [],
  reply_message_id: null, thread_id: null, source_account_id: null,
  composition: { workload: 'mail.compose', model: 'writer', provider: 'provider', prompt_id: 'prompt', trace_id: 'trace', formality_source: 'contact' },
}
const draft = (version = 2, changes: Partial<OutboundDraft> = {}): OutboundDraft => ({
  id: 'draft-a', version, contact_id: null, source_account_id: null,
  to_addrs: [{ email: 'other-owner@example.test' }], cc_addrs: [], bcc_addrs: [],
  subject: 'Aktueller Betreff', body_text: 'Aktueller Text', body_html: null,
  reply_message_id: null, thread_id: null, proposal_source_revision_id: null,
  attachments: [], state: 'draft', updated_at: '2026-10-23T19:00:00Z', ...changes,
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.permission = { can_send: true, delivery: { automatic: 'active' }, senders: [], draft: { version: 99 } }
  mocks.delivery = null
  mocks.statusError = false
  mocks.pollStopped = false
  mocks.sendDraft.mockReset().mockResolvedValue({ id: 'send-a', draft_id: 'draft-a', state: 'queued' })
  mocks.createDraft.mockReset().mockResolvedValue(draft())
  mocks.draft.mockReset().mockResolvedValue(draft())
  mocks.cancelSend.mockReset().mockResolvedValue({ id: 'send-a', draft_id: 'draft-a', state: 'cancelled' })
})

describe('shown Chat mail approval', () => {
  it('shows the blocked reason and never offers Send even after saving the preview', async () => {
    const reason = 'Gesperrt: Empfänger test834-block@example.invalid ist keine deiner eigenen Adressen.'
    render(<MailComposePreviewCard preview={{ ...preview, draft_id: undefined, draft_version: undefined,
      send_available: false, send_unavailable_reason: reason }} />)
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Senden', exact: true })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: translations.mailComposePreview.save, exact: true }))
    await waitFor(() => expect(mocks.createDraft).toHaveBeenCalledOnce())
    await waitFor(() => expect(screen.queryByRole('button', { name: translations.mailComposePreview.save, exact: true })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Senden', exact: true })).not.toBeInTheDocument()
    expect(mocks.sendDraft).not.toHaveBeenCalled()
  })

  it('carries the exact shown revision, not a capability response or a background prop revision', async () => {
    const { rerender } = render(<MailComposePreviewCard preview={preview} />)
    rerender(<MailComposePreviewCard preview={{ ...preview, draft_version: 7, body_text: 'Hintergrundänderung' }} />)
    expect(screen.getByText('Gesehener Text')).toBeInTheDocument()
    expect(screen.queryByText('Hintergrundänderung')).not.toBeInTheDocument()
    expect(mocks.sendDraft).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    await waitFor(() => expect(mocks.sendDraft).toHaveBeenCalledOnce())
    expect(mocks.sendDraft).toHaveBeenCalledWith({ draft_id: 'draft-a', draft_version: 1, request_id: expect.any(String) })
    expect(mocks.draft).not.toHaveBeenCalled()
    expect(mocks.createDraft).not.toHaveBeenCalled()
  })

  it('shows reference warnings and intent corrections only inside writing-step details', () => {
    render(<MailComposePreviewCard preview={{
      ...preview,
      composition: {
        ...preview.composition,
        reference_warnings: ['link', 'attachment', 'rewrite_invalid_output'],
        intent_corrections: ['The request asks to arrange a return, not to confirm a booking.'],
      },
    }} />)
    const details = screen.getByText(translations.mailComposePreview.details).closest('details')
    expect(details).not.toBeNull()
    expect(details).toContainElement(screen.getByText(translations.mailComposePreview.referenceWarnings.link))
    expect(details).toContainElement(screen.getByText(translations.mailComposePreview.referenceWarnings.attachment))
    expect(details).toContainElement(screen.getByText(translations.mailComposePreview.referenceWarnings.rewrite_invalid_output))
    expect(details).toContainElement(screen.getByText('The request asks to arrange a return, not to confirm a booking.'))
    expect(screen.getByText(translations.mailComposePreview.referenceWarnings.link).closest('details')).toBe(details)
  })

  it('keeps historical unbound previews save-only, then displays the returned actual draft before a new click', async () => {
    const { draft_id: _id, draft_version: _version, ...legacy } = preview
    render(<MailComposePreviewCard preview={legacy} />)
    expect(mocks.createDraft).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Senden', exact: true })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: translations.mailComposePreview.save }))
    expect(await screen.findByText('Aktueller Text')).toBeInTheDocument()
    expect(screen.getByText('other-owner@example.test')).toBeInTheDocument()
    expect(mocks.sendDraft).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    await waitFor(() => expect(mocks.sendDraft).toHaveBeenCalledWith(expect.objectContaining({ draft_id: 'draft-a', draft_version: 2 })))
  })

  it('rejects an old approval, displays the current DTO and requires a fresh click with a new request id', async () => {
    mocks.sendDraft.mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    mocks.draft.mockResolvedValue(draft(2, { cc_addrs: [{ email: 'cc@example.test' }], bcc_addrs: [{ email: 'bcc@example.test' }], attachments: [{ asset_id: 'opaque', version: 1, filename: 'Vertrag.pdf' }] }))
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    expect(await screen.findByText('Aktueller Text')).toBeInTheDocument()
    expect(screen.getByText(translations.mailComposePreview.updated)).toBeInTheDocument()
    expect(screen.getByText('Cc: cc@example.test')).toBeInTheDocument()
    expect(screen.getByText('Bcc: bcc@example.test')).toBeInTheDocument()
    expect(screen.getByText('Anhänge: Vertrag.pdf')).toBeInTheDocument()
    expect(screen.queryByText('Gesehener Text')).not.toBeInTheDocument()
    expect(mocks.draft).toHaveBeenCalledWith('draft-a')
    expect(mocks.sendDraft).toHaveBeenCalledOnce()
    expect(mocks.sendDraft.mock.invocationCallOrder[0]).toBeLessThan(mocks.draft.mock.invocationCallOrder[0])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Senden', exact: true })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    await waitFor(() => expect(mocks.sendDraft).toHaveBeenCalledTimes(2))
    const [oldIntent, freshIntent] = mocks.sendDraft.mock.calls.map(call => call[0])
    expect(oldIntent.draft_version).toBe(1)
    expect(freshIntent.draft_version).toBe(2)
    expect(freshIntent.request_id).not.toBe(oldIntent.request_id)
  })

  it('keeps stale approval blocked if reloading fails, and never sends while recovering', async () => {
    mocks.sendDraft.mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    mocks.draft.mockRejectedValueOnce(new Error('offline'))
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    expect(await screen.findByText(translations.mailComposePreview.conflict)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: translations.mailComposePreview.reload })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Senden', exact: true })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: translations.mailComposePreview.reload }))
    expect(await screen.findByText('Aktueller Text')).toBeInTheDocument()
    expect(mocks.sendDraft).toHaveBeenCalledOnce()
  })

  it('retries an uncertain same-version command with the same idempotency identity', async () => {
    mocks.sendDraft.mockRejectedValueOnce(new Error('connection lost'))
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    expect(await screen.findByText(translations.mailComposePreview.commandFailed)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Senden', exact: true })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    await waitFor(() => expect(mocks.sendDraft).toHaveBeenCalledTimes(2))
    expect(mocks.sendDraft.mock.calls[1][0]).toEqual(mocks.sendDraft.mock.calls[0][0])
    expect(mocks.draft).not.toHaveBeenCalled()
  })

  it('does not duplicate a send while a command is in flight', async () => {
    let finish!: (value: unknown) => void
    mocks.sendDraft.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<MailComposePreviewCard preview={preview} />)
    const send = screen.getByRole('button', { name: 'Senden', exact: true })
    fireEvent.click(send); fireEvent.click(send)
    expect(mocks.sendDraft).toHaveBeenCalledOnce()
    await act(async () => finish({ id: 'send-a', draft_id: 'draft-a', state: 'queued' }))
  })

  it('uses the canonical cancel command and adopts its returned draft version before another approval', async () => {
    mocks.delivery = { state: 'queued', commands: { cancel: { available: true } } }
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    const undo = await screen.findByRole('button', { name: 'Rückgängig', exact: true })
    fireEvent.click(undo)
    expect(await screen.findByText(translations.mailComposePreview.cancelled)).toBeInTheDocument()
    expect(mocks.cancelSend).toHaveBeenCalledWith('send-a')
    expect(mocks.sendDraft).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Senden', exact: true })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    await waitFor(() => expect(mocks.sendDraft).toHaveBeenCalledTimes(2))
    expect(mocks.sendDraft.mock.calls[1][0].draft_version).toBe(2)
  })

  it('does not promise cancellation or delivery success when Core does not offer them', async () => {
    mocks.delivery = { state: 'sending', commands: { cancel: { available: false } } }
    mocks.statusError = true
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    expect(await screen.findByRole('button', { name: 'Rückgängig', exact: true })).toBeDisabled()
    expect(screen.queryByText('Gesendet', { exact: true })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: translations.mailComposePreview.refreshStatus }))
    expect(mocks.statusRefresh).toHaveBeenCalledOnce()
    expect(mocks.cancelSend).not.toHaveBeenCalled()
  })

  it('refuses a newly loaded HTML draft that the plain preview cannot fully show', async () => {
    mocks.sendDraft.mockRejectedValueOnce(new OutboundHttpError(409, 'changed', 'DRAFT_VERSION_CONFLICT'))
    mocks.draft.mockResolvedValue(draft(2, { body_html: '<p>Anderer HTML-Inhalt</p>' }))
    render(<MailComposePreviewCard preview={preview} />)
    fireEvent.click(screen.getByRole('button', { name: 'Senden', exact: true }))
    expect(await screen.findByText(translations.mailComposePreview.formattedDraft)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Senden', exact: true })).toBeDisabled()
    expect(mocks.sendDraft).toHaveBeenCalledOnce()
  })
})


it('opens a saved SARA draft in the shared composer without creating or sending anything', () => {
  render(<MailComposePreviewCard preview={{ ...preview, send_available: false }} />)
  expect(screen.queryByRole('button', { name: translations.mailComposePreview.send, exact: true })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: translations.mailComposePreview.openInComposer, exact: true }))
  expect(mocks.openComposer).toHaveBeenCalledTimes(1)
  expect(mocks.openComposer).toHaveBeenCalledWith(expect.objectContaining({ contactId: null, draftId: 'draft-a' }))
  expect(mocks.sendDraft).not.toHaveBeenCalled()
  expect(mocks.createDraft).not.toHaveBeenCalled()
})
