import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TodayPreparation } from '@sara/contracts'

import settings from '../../../messages/de/settings.json'
import { todayPreparationApi } from '@/lib/api/today-preparation'
import { TodayPreparationSettings } from './TodayPreparationSettings'

vi.mock('@/lib/api/today-preparation', () => ({ todayPreparationApi: { read: vi.fn(), update: vi.fn() } }))
const text = settings.todayPreparation
const state = (patch: Partial<TodayPreparation> = {}): TodayPreparation => ({
  new_members: true, revision: 3, members: [
    { user_id: 'a', name: 'Anna', email: null, test_account: false, prepared: true },
    { user_id: 'b', name: 'Probe', email: null, test_account: true, prepared: false },
  ], ...patch,
})
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><NextIntlClientProvider locale="de" messages={{ settings }} timeZone="UTC"><TodayPreparationSettings /></NextIntlClientProvider></QueryClientProvider>)
}
const control = (name: string) => screen.findByRole('switch', { name: `„Heute“ für ${name} vorbereiten` })

describe('TodayPreparationSettings', () => {
  beforeEach(() => { vi.resetAllMocks() })

  it('switches one member and shows the state Core answered', async () => {
    vi.mocked(todayPreparationApi.read).mockResolvedValue(state())
    vi.mocked(todayPreparationApi.update).mockResolvedValue(state({ revision: 4, members: [{ user_id: 'a', name: 'Anna', email: null, test_account: false, prepared: false }] }))
    mount()
    expect(await screen.findByText(`${text.testAccount} · ${text.off}`)).toBeTruthy()
    fireEvent.click(await control('Anna'))
    await waitFor(() => expect(todayPreparationApi.update).toHaveBeenCalledWith({ members: { a: false }, expected_revision: 3 }))
    await waitFor(async () => expect((await control('Anna')).getAttribute('aria-checked')).toBe('false'))
  })
  it('switches the default for new members on its own', async () => {
    vi.mocked(todayPreparationApi.read).mockResolvedValue(state())
    vi.mocked(todayPreparationApi.update).mockResolvedValue(state({ new_members: false }))
    mount()
    fireEvent.click(await screen.findByRole('switch', { name: text.newMembers.switch }))
    await waitFor(() => expect(todayPreparationApi.update).toHaveBeenCalledWith({ new_members: false, expected_revision: 3 }))
  })
  it('is absent for members without the right', async () => {
    vi.mocked(todayPreparationApi.read).mockRejectedValue(new Error('403'))
    const { container } = mount()
    await waitFor(() => expect(container.textContent).toBe(''))
  })
})
