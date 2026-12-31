import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import { MailVoiceSettings } from './MailVoiceSettings'
const api = vi.hoisted(() => ({ settings: vi.fn(), update: vi.fn(), profile: vi.fn(), preview: vi.fn() }))
vi.mock('@/lib/api/mail-compose', async original => ({
  ...await original<typeof import('@/lib/api/mail-compose')>(),
  getMailVoiceSettings: api.settings,
  updateMailVoiceSettings: api.update,
  getMailVoiceProfile: api.profile,
  previewMailCompose: api.preview,
}))
vi.mock('@/lib/api/contacts', () => ({ getContactsEnhanced: async () => ({ people: [], total: 0, page: 1, hasNextPage: false }) }))
vi.mock('@/lib/api/current-tenant', () => ({ getCurrentTenant: async () => ({}) }))
vi.mock('./OutboundGateSettings', () => ({ OutboundGateSettings: () => null }))
vi.mock('./settings-route-policy', () => ({ isWorkspaceAdminTenant: () => true }))
const profile = { formality: 'unknown', salutation: '', closing: '', known_fields: { salutation: false, closing: false } }
const result = { recipient: 'first@example.test', subject: 'Fictional subject', body_text: 'Fictional body', profile, provider: 'fixture', model: 'fixture', evidence: { examples: [{ metadata: {}, pages: [] }, { metadata: {}, pages: [] }], continuation: { token: 'more' } } }
function show(locale: 'en' | 'de' = 'en') {
  return render(<NextIntlClientProvider locale={locale} timeZone="UTC" messages={{ settings: locale === 'de' ? deSettings : enSettings }}><MailVoiceSettings /></NextIntlClientProvider>)
}
async function add(email = 'first@example.test', locale: 'en' | 'de' = 'en') {
  const text = locale === 'de' ? deSettings.mailVoice : enSettings.mailVoice
  const input = await screen.findByRole('textbox', { name: text.emailFallbackLabel })
  fireEvent.change(input, { target: { value: email } }); fireEvent.submit(input.closest('form')!)
}
function start(locale: 'en' | 'de' = 'en', intent = 'ASMÖ original request') {
  const text = locale === 'de' ? deSettings.mailVoice : enSettings.mailVoice
  fireEvent.change(screen.getByRole('textbox', { name: text.intent }), { target: { value: intent } })
  fireEvent.click(screen.getByRole('button', { name: locale === 'de' ? 'Eine Vorschau erstellen' : 'Create one preview' }))
}
beforeEach(() => {
  const settings = { revision: 1, instruction: { effective_text: '', legacy_rule_hint: true }, rules: [], profiles: {}, fixed_rules: [], send_permission: { mode: 'manual_approval', method: 'POST', path: '/api/outbound/send' } }
  api.settings.mockReset().mockResolvedValue(settings)
  api.update.mockReset().mockResolvedValue(settings)
  api.profile.mockReset(); api.preview.mockReset()
})
describe('MailVoiceSettings bounded writing requests', () => {
  it('retries explicitly with the same recipient and intent after the editor changes', async () => {
    api.preview.mockRejectedValueOnce(new Error('Connection closed')).mockResolvedValueOnce(result)
    show(); await add(); start()
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection closed')
    expect(api.preview).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByRole('textbox', { name: enSettings.mailVoice.intent }), { target: { value: 'Changed intent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }))
    expect(await screen.findByText('Fictional body')).toBeVisible()
    expect(api.preview.mock.calls.map(call => call.slice(0, 2))).toEqual([['first@example.test', 'ASMÖ original request'], ['first@example.test', 'ASMÖ original request']])
  })
  it.each(['de', 'en'] as const)('shows actual sample count and continuation in %s with distinct search label', async locale => {
    const text = locale === 'de' ? deSettings.mailVoice : enSettings.mailVoice
    api.preview.mockResolvedValue(result); show(locale); await add('first@example.test', locale)
    const contact = screen.getByRole('combobox', { name: text.contactSearchLabel })
    expect(contact).toHaveTextContent(text.contactSearch); expect(text.contactSearchLabel).not.toBe(text.contactSearch)
    start(locale); await screen.findByText('Fictional body')
    fireEvent.click(screen.getByRole('button', { name: text.previewDetails }))
    expect(screen.getByText(locale === 'de' ? 'Grundlage: 2 gesendete Mails.' : 'Based on 2 sent emails.')).toBeVisible()
    expect(screen.getByText(text.previewMoreExamples)).toBeVisible()
    expect(screen.queryByText(/Seite \d|Page \d|Stichprobe|sample/)).not.toBeInTheDocument()
  })
  it('keeps the editable stored tone note separate from a fresh read-only SARA assessment', async () => {
    const settings = await api.settings()
    settings.profiles['first@example.test'] = { ...profile, tone_note: 'Fictional stored wish', tone_note_source: 'legacy_unknown' }
    api.settings.mockResolvedValue(settings)
    api.update.mockResolvedValue({ ...settings, revision: 2 })
    api.profile.mockResolvedValue({ ...result, profile: { ...profile, tone_note: 'Fictional fresh assessment', tone_note_source: 'model' }, formality_source: 'proposal' })
    show(); await add()
    const saved = screen.getByRole('textbox', { name: enSettings.mailVoice.legacyToneNote })
    expect(saved).toHaveValue('Fictional stored wish')
    expect(screen.queryByText('Fictional fresh assessment')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.suggestion.propose }))
    expect(await screen.findByText('Fictional fresh assessment')).toBeVisible()
    expect(screen.getByRole('button', { name: enSettings.mailVoice.suggestion.adopt })).toBeVisible()
    expect(saved).toHaveValue('Fictional stored wish')
    fireEvent.change(saved, { target: { value: 'My edited note' } })
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.confirmProfile }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(expect.objectContaining({
      expected_revision: 1,
      profiles: expect.objectContaining({ 'first@example.test': expect.objectContaining({ tone_note: 'My edited note' }) }),
    })))
  })
  it('deletes a stored tone note only through the explicit audited save', async () => {
    const settings = await api.settings()
    settings.profiles['first@example.test'] = { ...profile, tone_note: 'Delete me', tone_note_source: 'legacy_unknown' }
    api.settings.mockResolvedValue(settings)
    show(); await add()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.toneNote.clear }))
    expect(api.update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.confirmProfile }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(expect.objectContaining({
      expected_revision: 1,
      profiles: expect.objectContaining({ 'first@example.test': expect.objectContaining({ tone_note: '' }) }),
    })))
  })
  it('adopts a fresh SARA assessment with one explicit settings write when none is stored', async () => {
    api.profile.mockResolvedValue({ ...result, profile: { ...profile, tone_note: 'Fresh proposal', tone_note_source: 'model' }, formality_source: 'proposal' })
    show(); await add()
    expect(screen.queryByRole('textbox', { name: enSettings.mailVoice.toneNote.label })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.suggestion.propose }))
    expect(await screen.findByText('Fresh proposal')).toBeVisible()
    expect(api.update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.suggestion.adopt }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(expect.objectContaining({
      expected_revision: 1,
      profiles: expect.objectContaining({ 'first@example.test': expect.objectContaining({ tone_note: 'Fresh proposal' }) }),
    })))
  })
  it('discards a late preview after switching recipient and aborts profile work on unmount', async () => {
    let resolve!: (value: unknown) => void
    api.preview.mockImplementation(() => new Promise(done => { resolve = done }))
    api.profile.mockImplementation(() => new Promise(() => {}))
    const view = show(); await add(); start()
    await waitFor(() => expect(api.preview).toHaveBeenCalledTimes(1))
    const signal = api.preview.mock.calls[0][2].signal
    await add('second@example.test'); expect(signal.aborted).toBe(true)
    await act(async () => { resolve(result) }); expect(screen.queryByText('Fictional body')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: enSettings.mailVoice.suggestion.propose }))
    view.unmount(); expect(api.profile.mock.calls[0][2].signal.aborted).toBe(true)
  })
})
