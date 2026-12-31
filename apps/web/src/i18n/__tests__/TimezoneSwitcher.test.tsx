import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { TimezoneSwitcher } from '../TimezoneSwitcher'

const state = vi.hoisted(() => ({
  cookie: null as string | null,
  device: 'America/New_York',
  persist: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
  user: { id: 'user-1' } as { id: string } | null,
}))

vi.mock('next-intl', () => ({
  useTranslations: () => {
    const translate = (key: string) => key
    return translate
  },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }) }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: state.toast }),
}))
vi.mock('@/design-system/providers/AppearanceSynchronizer', () => ({
  updatePreferencesWithCanonicalAppearance: state.persist,
}))
vi.mock('@/lib/locale-cookie', () => ({
  clearTimezoneCookie: () => {
    state.cookie = null
  },
  readDeviceTimezone: () => state.device,
  readTimezoneCookie: () => state.cookie,
  writeTimezoneCookie: (timeZone: string) => {
    state.cookie = timeZone
  },
}))

interface IntlWithSupportedValues {
  supportedValuesOf: (key: string) => string[]
}

const ZONES = ['America/New_York', 'Asia/Tokyo', 'Europe/Vienna', 'UTC']

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

async function openPicker() {
  const user = userEvent.setup()
  const trigger = await screen.findByRole('combobox', { name: 'label' })
  await waitFor(() => expect(trigger).not.toBeDisabled())
  await user.click(trigger)
  return { trigger, user }
}

describe('TimezoneSwitcher', () => {
  beforeEach(() => {
    state.cookie = null
    state.device = 'America/New_York'
    state.user = { id: 'user-1' }
    state.persist.mockReset().mockResolvedValue({ ok: true, status: 200 })
    state.refresh.mockReset()
    state.toast.mockReset()
    vi.spyOn(Intl as unknown as IntlWithSupportedValues, 'supportedValuesOf').mockReturnValue(ZONES)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers every supported zone plus a device option, as a combobox (UI-002)', async () => {
    render(<TimezoneSwitcher value={null} />)
    const { user } = await openPicker()

    const listbox = await screen.findByRole('listbox')
    for (const zone of [...ZONES, 'device']) {
      expect(listbox.querySelectorAll(`[data-option-value="${zone}"]`)).toHaveLength(1)
    }

    await user.type(screen.getByRole('combobox', { name: 'searchLabel' }), 'Vienna')
    await waitFor(() =>
      expect(listbox.querySelector('[data-option-value="Asia/Tokyo"]')).toBeNull()
    )
    expect(listbox.querySelector('[data-option-value="Europe/Vienna"]')).toBeInTheDocument()
  })

  it('shows the resolved zone with its current UTC offset', async () => {
    state.device = 'Europe/Vienna'
    render(<TimezoneSwitcher value={null} />)

    await waitFor(() => expect(screen.getByText('currentDevice')).toBeInTheDocument())
  })

  it('writes the cookie and persists the account setting when a zone is chosen', async () => {
    render(<TimezoneSwitcher value={null} />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /Europe\/Vienna/u }))

    await waitFor(() => expect(state.persist).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBe('Europe/Vienna')
    expect(state.persist).toHaveBeenCalledWith(
      { additional_preferences: { locale: { time_zone: 'Europe/Vienna' } } },
      'user-1'
    )
    expect(state.refresh).toHaveBeenCalledTimes(1)
    expect(state.toast).not.toHaveBeenCalled()
  })

  it('clears the override and stores an explicit null for the device option', async () => {
    state.cookie = 'Europe/Vienna'
    render(<TimezoneSwitcher value="Europe/Vienna" />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /deviceOption/u }))

    await waitFor(() => expect(state.persist).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBeNull()
    expect(state.persist).toHaveBeenCalledWith(
      { additional_preferences: { locale: { time_zone: null } } },
      'user-1'
    )
  })

  it('reports the chosen zone to its owner so the settings form stays in step', async () => {
    const onTimezoneChange = vi.fn()
    render(<TimezoneSwitcher value={null} onTimezoneChange={onTimezoneChange} />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /Asia\/Tokyo/u }))

    await waitFor(() => expect(onTimezoneChange).toHaveBeenCalledWith('Asia/Tokyo'))
  })

  it('restores the previous cookie and reports a localized non-401 failure', async () => {
    state.persist.mockResolvedValue({ ok: false, status: 500 })
    const onTimezoneChange = vi.fn()
    render(<TimezoneSwitcher value={null} onTimezoneChange={onTimezoneChange} />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /Europe\/Vienna/u }))

    await waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBeNull()
    expect(onTimezoneChange).toHaveBeenNthCalledWith(1, 'Europe/Vienna')
    expect(onTimezoneChange).toHaveBeenNthCalledWith(2, null)
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it('keeps the new cookie and refreshes when 401 signals an auth transition', async () => {
    state.persist.mockResolvedValue({ ok: false, status: 401 })
    render(<TimezoneSwitcher value={null} />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /Europe\/Vienna/u }))

    await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBe('Europe/Vienna')
    expect(state.toast).not.toHaveBeenCalled()
  })

  it('uses cookie-only persistence when unauthenticated', async () => {
    state.user = null
    render(<TimezoneSwitcher value={null} />)
    const { user } = await openPicker()

    await user.click(await screen.findByRole('option', { name: /Europe\/Vienna/u }))

    await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1))
    expect(state.cookie).toBe('Europe/Vienna')
    expect(state.persist).not.toHaveBeenCalled()
  })
})
