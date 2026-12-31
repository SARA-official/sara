import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  CalendarOwnerSettingsError,
  calendarAPI,
  type CalendarDefinition,
} from '@/lib/api/calendar'
import { toast } from '@/lib/toast'
import { CalendarSettingsForm } from './CalendarSettingsPage'

vi.mock('next-intl', () => {
  const translate = (key: string, values?: Record<string, string | number>) => {
    const labels: Record<string, string> = {
      title: 'Calendars',
      description: 'Choose calendars',
      empty: 'No calendars',
      loading: 'Loading',
      enabled: `Use ${values?.name ?? ''}`,
      name: 'Name',
      weight: 'Priority',
      calendarDescription: 'Description',
      'weights.1': 'Low',
      'weights.2': 'Normal',
      'weights.3': 'High',
      weightFor: `Priority for ${values?.name ?? ''}`,
      eventCount: `${values?.count} events`,
      countUnavailable: 'Count unavailable',
      loadFailed: 'Load failed',
      saveFailed: 'Save failed',
      conflict: 'Changed elsewhere',
      reload: 'Reload',
      retry: 'Retry',
      reloadRequired: 'Reload first',
      manage: 'Manage calendars',
    }
    return labels[key] ?? key
  }
  return { useTranslations: () => translate }
})
vi.mock('@/lib/toast', () => ({ toast: vi.fn() }))

const createCalendars = (): CalendarDefinition[] => [
  ...Array.from({ length: 16 }, (_, index) => ({
    id: `google-${index}`,
    provider: 'google' as const,
    provider_calendar_id: `g-${index}`,
    name: `Google calendar ${index}`,
    provider_name: `Google calendar ${index}`,
    account_label: 'Google',
    account_email: 'sara.test_user@gmail.com',
    color: '#4285f4',
    foreground_color: null,
    is_default: index === 0,
    is_primary: index === 0,
    writable: true,
    visible_by_default: true,
    enabled: true,
    display_name: `Google calendar ${index}`,
    description: '',
    weight: 2 as const,
    settings_version: `2026-11-10T10:00:00.${String(index).padStart(6, '0')}Z`,
    event_count_30d: index,
  })),
  ...Array.from({ length: 3 }, (_, index) => ({
    id: `microsoft-${index}`,
    provider: 'microsoft' as const,
    provider_calendar_id: `m-${index}`,
    name: `Microsoft calendar ${index}`,
    provider_name: `Microsoft calendar ${index}`,
    account_label: 'Microsoft',
    account_email: '1sara.test_user@outlook.com',
    color: '#0078d4',
    foreground_color: null,
    is_default: false,
    is_primary: false,
    writable: true,
    visible_by_default: true,
    enabled: true,
    display_name: `Microsoft calendar ${index}`,
    description: '',
    weight: 2 as const,
    settings_version: `2026-11-10T11:00:00.${String(index).padStart(6, '0')}Z`,
    event_count_30d: 0,
  })),
  ...Array.from({ length: 2 }, (_, index) => ({
    id: `sara-${index}`,
    provider: 'sara' as const,
    provider_calendar_id: `s-${index}`,
    name: `SARA calendar ${index}`,
    provider_name: `SARA calendar ${index}`,
    account_label: 'SARA',
    account_email: null,
    color: '#8b5cf6',
    foreground_color: null,
    is_default: false,
    is_primary: false,
    writable: true,
    visible_by_default: true,
    enabled: true,
    display_name: `SARA calendar ${index}`,
    description: '',
    weight: 2 as const,
    settings_version: `2026-11-10T12:00:00.${String(index).padStart(6, '0')}Z`,
    event_count_30d: 0,
  })),
]

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <CalendarSettingsForm />
    </QueryClientProvider>
  )
}

const calendars: CalendarDefinition[] = createCalendars()
beforeEach(() => {
  calendars.splice(0, calendars.length, ...createCalendars())
  vi.spyOn(calendarAPI, 'listCalendars').mockImplementation(async () => calendars)
  vi.spyOn(calendarAPI, 'updateCalendarOwnerSettings').mockImplementation(
    async (id, version, patch) => {
      const row = calendars.find((calendar) => calendar.id === id)!
      if (row.settings_version !== version) throw new CalendarOwnerSettingsError(409)
      Object.assign(row, patch)
      const micros = Number(version.slice(20, 26)) + 1
      row.settings_version = `${version.slice(0, 20)}${String(micros).padStart(6, '0')}Z`
      return {
        settings: {
          enabled: row.enabled!,
          display_name: row.display_name!,
          description: row.description!,
          weight: row.weight!,
        },
        settings_version: row.settings_version,
        changed: true,
      }
    }
  )
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('calendar settings fixtures', () => {
  it('renders all 21 calendars in their three account groups', async () => {
    const { container } = mount()
    expect(await screen.findByText('Google calendar 0')).toBeInTheDocument()
    await waitFor(() => expect(container.querySelectorAll('[data-calendar-id]')).toHaveLength(21))
    expect(screen.getByText('Google')).toBeInTheDocument()
    expect(screen.getByText('Microsoft')).toBeInTheDocument()
    expect(screen.getByText('SARA')).toBeInTheDocument()
  })

  it('persists all four fields for three calendars and reads the saved values after remount', async () => {
    const first = mount()
    await screen.findByText('Google calendar 0')
    const edit = (id: string, weight: 'Low' | 'Normal' | 'High', suffix: string) => {
      const row = first.container.querySelector(`[data-calendar-id="${id}"]`)!
      fireEvent.click(row.querySelector('[role="switch"]')!)
      fireEvent.change(row.querySelector('input')!, { target: { value: `Renamed ${suffix}` } })
      fireEvent.click(within(row).getByRole('radio', { name: weight }))
      fireEvent.change(row.querySelector('textarea')!, {
        target: { value: `Description ${suffix}` },
      })
    }
    edit('google-0', 'High', 'one')
    edit('microsoft-0', 'Low', 'two')
    edit('sara-0', 'High', 'three')
    await waitFor(() => expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledTimes(3), {
      timeout: 5000,
    })
    await waitFor(
      () =>
        expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledWith(
          'google-0',
          expect.any(String),
          {
            enabled: false,
            display_name: 'Renamed one',
            description: 'Description one',
            weight: 3,
          },
          expect.any(AbortSignal)
        ),
      { timeout: 5000 }
    )
    first.unmount()
    const second = mount()
    await screen.findByDisplayValue('Renamed one')
    expect(screen.getByDisplayValue('Description one')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Renamed two')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Description two')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Renamed three')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Description three')).toBeInTheDocument()
    expect(
      second.container.querySelector('[data-calendar-id="google-0"] [role="switch"]')
    ).toHaveAttribute('data-state', 'unchecked')
    expect(
      second.container.querySelector(
        '[data-calendar-id="google-0"] [role="radio"][aria-checked="true"]'
      )
    ).toHaveAccessibleName('High')
    expect(
      second.container.querySelector(
        '[data-calendar-id="microsoft-0"] [role="radio"][aria-checked="true"]'
      )
    ).toHaveAccessibleName('Low')
    expect(
      second.container.querySelector('[data-calendar-id="microsoft-0"] [role="switch"]')
    ).toHaveAttribute('data-state', 'unchecked')
    expect(
      second.container.querySelector('[data-calendar-id="sara-0"] [role="switch"]')
    ).toHaveAttribute('data-state', 'unchecked')
    expect(
      second.container.querySelector(
        '[data-calendar-id="sara-0"] [role="radio"][aria-checked="true"]'
      )
    ).toHaveAccessibleName('High')
  })

  it('serializes a second edit made while the first patch is in flight', async () => {
    let resolveFirst!: (value: {
      settings: { enabled: boolean; display_name: string; description: string; weight: 1 | 2 | 3 }
      settings_version: string
      changed: boolean
    }) => void
    let resolveSecond!: (value: {
      settings: { enabled: boolean; display_name: string; description: string; weight: 1 | 2 | 3 }
      settings_version: string
      changed: boolean
    }) => void
    const deferred = (assign: (resolve: typeof resolveFirst) => void) =>
      new Promise<Awaited<ReturnType<typeof calendarAPI.updateCalendarOwnerSettings>>>((resolve) =>
        assign(resolve)
      )
    vi.spyOn(calendarAPI, 'updateCalendarOwnerSettings')
      .mockImplementationOnce(() =>
        deferred((resolve) => {
          resolveFirst = resolve
        })
      )
      .mockImplementationOnce(() =>
        deferred((resolve) => {
          resolveSecond = resolve
        })
      )
    const { container } = mount()
    await screen.findByText('Google calendar 0')
    const row = container.querySelector('[data-calendar-id="google-0"]')!
    const name = row.querySelector('input')!
    fireEvent.change(name, { target: { value: 'First draft' } })
    await waitFor(() => expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    })
    fireEvent.change(name, { target: { value: 'Later draft' } })

    await act(async () =>
      resolveFirst({
        settings: { enabled: true, display_name: 'First draft', description: '', weight: 2 },
        settings_version: '2026-11-10T10:00:00.000001Z',
        changed: true,
      })
    )
    expect(row.querySelector('input')).toHaveValue('Later draft')
    await waitFor(() => expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledTimes(2), {
      timeout: 5000,
    })
    expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenLastCalledWith(
      'google-0',
      '2026-11-10T10:00:00.000001Z',
      { display_name: 'Later draft' },
      expect.any(AbortSignal)
    )
    await act(async () =>
      resolveSecond({
        settings: { enabled: true, display_name: 'Later draft', description: '', weight: 2 },
        settings_version: '2026-11-10T10:00:00.000002Z',
        changed: true,
      })
    )
    expect(row.querySelector('input')).toHaveValue('Later draft')
  })

  it('shows no calendars or retry action after access is denied', async () => {
    vi.spyOn(calendarAPI, 'listCalendars').mockRejectedValue(new CalendarOwnerSettingsError(403))
    const { container } = mount()
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
    )
    expect(container.querySelectorAll('[data-calendar-id]')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('keeps the edited value visible and stops automatic writes after a version conflict', async () => {
    vi.spyOn(calendarAPI, 'updateCalendarOwnerSettings').mockRejectedValue(
      new CalendarOwnerSettingsError(409)
    )
    const { container } = mount()
    await screen.findByText('Google calendar 0')
    const row = container.querySelector('[data-calendar-id="google-0"]')!
    const name = row.querySelector('input')!
    fireEvent.change(name, { target: { value: 'Keep my draft' } })
    await waitFor(() => expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    })
    await waitFor(() => expect(row.querySelector('input')).toHaveValue('Keep my draft'))
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(calendarAPI.updateCalendarOwnerSettings).toHaveBeenCalledTimes(1)
  })
})
