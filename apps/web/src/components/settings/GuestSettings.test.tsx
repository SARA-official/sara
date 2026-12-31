import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { guestFileName, type Guest } from '@sara/contracts'

import settings from '../../../messages/de/settings.json'
import { guestsApi } from '@/lib/api/guests'
import { GuestSettings } from './GuestSettings'

vi.mock('@/lib/api/guests', () => ({ guestsApi: { list: vi.fn(), create: vi.fn(), update: vi.fn(), renewKey: vi.fn(), revokeKey: vi.fn(), content: vi.fn() } }))
const text = settings.guests
const guest = (patch: Partial<Guest> = {}): Guest => ({
  id: 'g', active: true, sees: 'main_user', send_mail: 'never', decide: false, external_login: false,
  key_created_at: '2026-12-24T11:00:00Z', key_on_server: false, last_sign_in: { at: '2026-12-24T11:30:00Z', origin: 'server', address: null }, updated_at: '2026-12-24T11:00:00Z', ...patch,
})
const list = (...items: Array<[string, Guest | null, boolean?]>) =>
  vi.mocked(guestsApi.list).mockResolvedValue({ items: items.map(([name, value, mine = true]) => ({ agent_id: name, name, file: guestFileName(name), guest: value, mine })) })
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><NextIntlClientProvider locale="de" messages={{ settings }} timeZone="UTC"><GuestSettings /></NextIntlClientProvider></QueryClientProvider>)
}
const access = (name: string) => screen.findByRole('switch', { name: `Gastzugang für ${name}` })

describe('GuestSettings', () => {
  beforeEach(() => vi.resetAllMocks())

  it('gives an access with one click and shows the key once', async () => {
    list(['Astra', null])
    vi.mocked(guestsApi.create).mockResolvedValue({ guest: guest(), key: 'TEST-key' })
    mount()
    fireEvent.click(await access('Astra'))
    await waitFor(() => expect(guestsApi.create).toHaveBeenCalledWith('Astra'))
    expect((await screen.findByLabelText<HTMLInputElement>(text.key.label)).value).toBe('TEST-key')
    expect(screen.getByText(text.key.showOnce)).toBeTruthy()
    // The command never holds the key.
    expect(screen.getByText('sara-auftrag setup astra')).toBeTruthy()
  })
  it('has nothing to copy when SARA has put the key on its own server', async () => {
    list(['Claude', null])
    vi.mocked(guestsApi.create).mockResolvedValue({ guest: guest({ key_on_server: true }), key: null })
    mount()
    fireEvent.click(await access('Claude'))
    expect(await screen.findByRole('dialog', { name: text.stored.title })).toBeTruthy()
    expect(screen.queryByText(/sara-auftrag/u)).toBeNull()
    expect(document.querySelector('input[readonly]')).toBeNull()
  })
  it('shows the stored key as stored, and the command only for another machine', async () => {
    list(['Claude', guest({ key_on_server: true })])
    const { unmount } = mount()
    fireEvent.click(await screen.findByRole('button', { name: text.more }))
    expect(screen.getByText(text.stored.title)).toBeTruthy()
    expect(screen.queryByText(/sara-auftrag setup/u)).toBeNull()
    unmount()
    list(['Claude', guest({ key_on_server: true, external_login: true })])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: text.more }))
    expect(screen.getByText(/sara-auftrag setup claude http/u)).toBeTruthy()
  })
  it('says where the key goes: on the server without an address, elsewhere with the public one', async () => {
    list(['Qwen Code (ds)', guest({ external_login: true })])
    mount()
    fireEvent.click(await screen.findByRole('button', { name: text.more }))
    expect(screen.getByText(`sara-auftrag setup qwen-code-ds ${window.location.origin}`)).toBeTruthy()
    expect(screen.getByText(text.place.outside.replace('{name}', 'Qwen Code (ds)'))).toBeTruthy()
    expect(['Astra', 'DeepSeek', 'Jörg'].map(guestFileName)).toEqual(['astra', 'deepseek', 'jorg'])
  })
  it('switches off with one click and says when he was last here', async () => {
    list(['Astra', guest()])
    vi.mocked(guestsApi.update).mockResolvedValue(guest({ active: false }))
    mount()
    const control = await access('Astra')
    expect(screen.getByText('Zuletzt angemeldet 24.12.26, 12:30, auf dem Server')).toBeTruthy()
    fireEvent.click(control)
    await waitFor(() => expect(guestsApi.update).toHaveBeenCalledWith('g', { active: false }))
  })
  it('changes what he may do, and asks before a key is replaced', async () => {
    list(['Astra', guest()])
    vi.mocked(guestsApi.update).mockResolvedValue(guest())
    vi.mocked(guestsApi.renewKey).mockResolvedValue({ guest: guest(), key: 'TEST-new' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: text.more }))
    fireEvent.click(screen.getByRole('radio', { name: text.send_mail.own_addresses }))
    await waitFor(() => expect(guestsApi.update).toHaveBeenCalledWith('g', { send_mail: 'own_addresses' }))
    await waitFor(() => expect(screen.getByRole('button', { name: text.key.renew }).getAttribute('disabled')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: text.key.renew }))
    await screen.findByRole('alertdialog')
    expect(guestsApi.renewKey).not.toHaveBeenCalled()
  })
  it('is locked for whoever did not give the access, and absent without the right', async () => {
    list(['Astra', guest(), false])
    const { unmount } = mount()
    expect((await access('Astra')).getAttribute('disabled')).not.toBeNull()
    unmount()
    vi.mocked(guestsApi.list).mockRejectedValue(new Error('403'))
    const { container } = mount()
    await waitFor(() => expect(container.textContent).toBe(''))
  })
})
