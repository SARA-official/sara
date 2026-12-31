import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Toaster, useToast } from '@/design-system'
import { defaultIntegrationAccountsApi } from '@/lib/api/default-integration-accounts'
import { DefaultIntegrationAccounts } from './DefaultIntegrationAccounts'

vi.mock('@/lib/api/default-integration-accounts', () => ({
  defaultIntegrationAccountsApi: { get: vi.fn(), update: vi.fn() },
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) => {
    const messages: Record<string, string> = {
      title: 'Default connected accounts',
      description: 'Choose default accounts and Board.',
      calendarLabel: 'Default calendar account',
      calendarSubtitle: 'Where new calendar events go when you do not name a destination.',
      mailLabel: 'Default mail account',
      mailSubtitle: 'Which connected mailbox receives sent messages.',
      boardLabel: 'Default task Board',
      boardSubtitle: 'Where new tasks go when you do not name a Board.',
      noDefault: 'No default',
      askEachTime: 'Ask each time',
      automaticDefault: 'Automatic: {account}',
      noEligibleAccounts: 'No eligible account',
      placeholder: 'Select an account',
      search: 'Search accounts',
      empty: 'No eligible account found.',
      unavailable: 'The saved default is unavailable.',
      unavailableOption: 'Saved destination unavailable',
      loading: 'Loading default accounts…',
      loadFailed: 'Settings could not be loaded.',
      save: 'Save defaults',
      saving: 'Saving…',
      saved: 'Defaults saved.',
      saveFailed: 'Could not save defaults.',
      saveFailedDetail: 'Default account could not be saved for this workspace.',
      retry: 'Try again',
      invalidResponse: 'The defaults response was incomplete.',
      'providers.google': 'Google Workspace',
      'providers.microsoft': 'Microsoft 365',
    }
    return (messages[key] ?? key).replace('{account}', values?.account ?? '{account}')
  },
}))

const available = {
  schema: 'sara.integration-default-accounts.v1' as const,
  defaults: {
    calendar: { account_id: null, state: 'unset' as const },
    mail: { account_id: null, state: 'unset' as const },
    board: { board_id: null, state: 'unset' as const },
  },
  accounts: {
    calendar: [
      {
        id: 'calendar-1',
        provider: 'google' as const,
        label: 'Work Calendar',
        email: 'me@example.com',
      },
    ],
    mail: [
      { id: 'mail-1', provider: 'microsoft' as const, label: 'Work Mail', email: 'me@example.com' },
    ],
  },
  boards: [
    {
      id: 'board-1',
      name: 'Launch',
      owner_type: 'initiative' as const,
      initiative_name: 'Website launch',
      goal_title: null,
    },
  ],
}

/** The card with the real toast outlet of the shell, so a test sees what the reader sees. */
function renderCard() {
  return render(
    <>
      <DefaultIntegrationAccounts />
      <Toaster />
    </>
  )
}

const card = async () =>
  within(await screen.findByRole('group', { name: 'Default connected accounts' }))

async function expectSavedToast() {
  const [toast] = await screen.findAllByText('Defaults saved.')
  expect(toast).toBeVisible()
}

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

describe('DefaultIntegrationAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(defaultIntegrationAccountsApi.get).mockResolvedValue(available)
    vi.mocked(defaultIntegrationAccountsApi.update).mockResolvedValue({
      ...available,
      defaults: {
        calendar: { account_id: null, state: 'unset' },
        mail: { account_id: 'mail-1', state: 'available' },
        board: { board_id: null, state: 'unset' },
      },
    })
  })

  // The toast store outlives a test: without this, a later test would find the toast of an earlier one.
  afterEach(async () => {
    const { result } = renderHook(() => useToast())
    act(() => result.current.dismiss())
    await waitFor(() => expect(result.current.toasts).toHaveLength(0))
  })

  it('loads eligible account options and saves the chosen mail default as it changes', async () => {
    renderCard()

    expect(
      await screen.findByRole('combobox', { name: /default calendar account/i })
    ).toHaveTextContent('Automatic: me@example.com')
    expect(await screen.findByRole('combobox', { name: /default task board/i })).toHaveTextContent(
      'Ask each time'
    )

    const mailPicker = await screen.findByRole('combobox', { name: /default mail account/i })
    fireEvent.click(mailPicker)
    fireEvent.click(await screen.findByRole('option', { name: /work mail/i }))

    await waitFor(() => {
      expect(defaultIntegrationAccountsApi.update).toHaveBeenCalledWith({
        mail_account_id: 'mail-1',
      })
    })
    await expectSavedToast()
    expect((await card()).queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /save defaults/i })).not.toBeInTheDocument()
  })

  it('saves the selected owner default Board without rewriting account defaults', async () => {
    vi.mocked(defaultIntegrationAccountsApi.update).mockResolvedValue({
      ...available,
      defaults: {
        ...available.defaults,
        board: { board_id: 'board-1', state: 'available' },
      },
    })
    renderCard()

    const boardPicker = await screen.findByRole('combobox', { name: /default task board/i })
    fireEvent.click(boardPicker)
    fireEvent.click(await screen.findByRole('option', { name: /launch/i }))

    await waitFor(() => {
      expect(defaultIntegrationAccountsApi.update).toHaveBeenCalledWith({
        default_board_id: 'board-1',
      })
    })
    await expectSavedToast()
    expect((await card()).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('restores the prior selection and exposes the server error when an automatic save fails', async () => {
    vi.mocked(defaultIntegrationAccountsApi.update).mockRejectedValue(
      new Error('Default account could not be saved for this workspace.')
    )
    renderCard()

    const mailPicker = await screen.findByRole('combobox', { name: /default mail account/i })
    expect(mailPicker).toHaveTextContent('Automatic: me@example.com')
    fireEvent.click(mailPicker)
    fireEvent.click(await screen.findByRole('option', { name: /work mail/i }))

    const failure = await (await card()).findByRole('alert')
    expect(failure).toBeVisible()
    expect(failure).toHaveTextContent('Could not save defaults.')
    expect(failure).toHaveTextContent('Default account could not be saved for this workspace.')
    expect(mailPicker).toHaveTextContent('Automatic: me@example.com')
    expect(screen.queryByText('Defaults saved.')).not.toBeInTheDocument()
  })

  it('saves the same choice again from the error on the card, which then goes away', async () => {
    vi.mocked(defaultIntegrationAccountsApi.update).mockRejectedValueOnce(new Error('Offline.'))
    renderCard()

    const mailPicker = await screen.findByRole('combobox', { name: /default mail account/i })
    fireEvent.click(mailPicker)
    fireEvent.click(await screen.findByRole('option', { name: /work mail/i }))

    const failure = await (await card()).findByRole('alert')
    fireEvent.click(within(failure).getByRole('button', { name: 'Try again' }))

    await expectSavedToast()
    expect(defaultIntegrationAccountsApi.update).toHaveBeenCalledTimes(2)
    expect(defaultIntegrationAccountsApi.update).toHaveBeenLastCalledWith({
      mail_account_id: 'mail-1',
    })
    expect((await card()).queryByRole('alert')).not.toBeInTheDocument()
    expect(mailPicker).toHaveTextContent('Work Mail')
  })

  it('shows an email once with its provider', async () => {
    vi.mocked(defaultIntegrationAccountsApi.get).mockResolvedValue({
      ...available,
      accounts: {
        ...available.accounts,
        mail: [
          {
            id: 'mail-1',
            provider: 'microsoft',
            label: 'me@example.com',
            email: 'me@example.com',
          },
        ],
      },
    })
    renderCard()

    const mailPicker = await screen.findByRole('combobox', { name: /default mail account/i })
    fireEvent.click(mailPicker)
    const option = await screen.findByRole('option', { name: /microsoft 365 · me@example\.com/i })
    expect(option).toHaveTextContent('Microsoft 365 · me@example.com')
    expect(option.textContent?.match(/me@example\.com/g)).toHaveLength(1)
    fireEvent.click(option)
    expect(mailPicker).toHaveTextContent('Microsoft 365 · me@example.com')
    expect(mailPicker.textContent?.match(/me@example\.com/g)).toHaveLength(1)
  })

  it('keeps an unavailable saved destination visible until the user changes it', async () => {
    vi.mocked(defaultIntegrationAccountsApi.get).mockResolvedValue({
      ...available,
      defaults: {
        ...available.defaults,
        calendar: { account_id: 'missing-calendar', state: 'unavailable' },
      },
    })
    renderCard()

    const calendarPicker = await screen.findByRole('combobox', {
      name: /default calendar account/i,
    })
    expect(calendarPicker).toHaveTextContent('Saved destination unavailable')
    fireEvent.click(calendarPicker)
    expect(
      await screen.findByRole('option', { name: 'Saved destination unavailable' })
    ).toBeInTheDocument()
  })
})
