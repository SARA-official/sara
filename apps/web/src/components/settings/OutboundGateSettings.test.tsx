import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import settings from '../../../messages/de/settings.json'
import { outboundGateApi, type OutboundGateState } from '@/lib/api/outbound-gate'
import { OutboundGateSettings } from './OutboundGateSettings'

vi.mock('@/lib/api/outbound-gate', () => ({ outboundGateApi: { get: vi.fn(), set: vi.fn() } }))
const text = settings.outboundGate
const state = (patch: Partial<OutboundGateState> = {}): OutboundGateState => ({
  mode: 'own_addresses_only', hard_off: false, readable: true, updated_by: 'u', updated_at: '2026-11-03T21:00:00Z', ...patch,
})
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><NextIntlClientProvider locale="de" messages={{ settings }} timeZone="UTC"><OutboundGateSettings /></NextIntlClientProvider></QueryClientProvider>)
}
const radio = (label: string) => screen.findByRole('radio', { name: label })
describe('OutboundGateSettings', () => {
  beforeEach(() => vi.resetAllMocks())
  it('shows the three levels with the current one selected and the last change in Vienna time', async () => {
    vi.mocked(outboundGateApi.get).mockResolvedValue(state())
    mount()
    expect((await radio(text.modes.own_addresses_only.label)).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: text.modes.off.label }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/Zuletzt geändert am 03\.11\.26, 22:00/)).toBeTruthy()
  })
  it('switches to a safer level without asking', async () => {
    vi.mocked(outboundGateApi.get).mockResolvedValue(state())
    vi.mocked(outboundGateApi.set).mockResolvedValue(state({ mode: 'off' }))
    mount()
    fireEvent.click(await radio(text.modes.off.label))
    await waitFor(() => expect(outboundGateApi.set).toHaveBeenCalledWith('off'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
  it('asks before normal and saves only after the confirmation', async () => {
    vi.mocked(outboundGateApi.get).mockResolvedValue(state())
    vi.mocked(outboundGateApi.set).mockResolvedValue(state({ mode: 'normal' }))
    mount()
    fireEvent.click(await radio(text.modes.normal.label))
    const dialog = await screen.findByRole('alertdialog')
    expect(outboundGateApi.set).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: text.confirm.confirm }))
    await waitFor(() => expect(outboundGateApi.set).toHaveBeenCalledWith('normal'))
    expect(dialog).toBeTruthy()
  })
  it('states the environment block and an unreadable level as text; unreadable acts as off', async () => {
    vi.mocked(outboundGateApi.get).mockResolvedValue(state({ mode: null, readable: false, hard_off: true, updated_at: null }))
    mount()
    expect((await radio(text.modes.off.label)).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(new RegExp(text.hardOff))).toBeTruthy()
    expect(screen.getByText(new RegExp(text.unreadable))).toBeTruthy()
  })
})
