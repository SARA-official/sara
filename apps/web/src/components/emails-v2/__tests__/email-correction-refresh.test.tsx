import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EmailRouteV2Shell } from '../EmailRouteV2Shell'
import { getEmailWorkspace, getEmailWorkspaceDetail } from '@/lib/api/email-gate-emails'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

vi.mock('next-intl', () => ({
  useLocale: () => 'de-AT',
  useTranslations: () => (key: string) => key,
}))
vi.mock('@/lib/api/email-gate-emails', async (original) => ({
  ...(await original<typeof import('@/lib/api/email-gate-emails')>()),
  getEmailWorkspace: vi.fn(),
  getEmailWorkspaceDetail: vi.fn(),
}))
vi.mock('../EmailClassificationFeedback', () => ({
  EmailClassificationFeedback: ({ mail, onChanged }: any) => (
    <button
      data-testid={`correction-${mail.effective_importance.band}`}
      onClick={() =>
        void onChanged({
          ...mail,
          effective_importance: { band: 'low', source: 'user_correction' },
        })
      }
    >
      Korrigieren: {mail.effective_importance.band}
    </button>
  ),
}))
const mail = {
  id: 'mail-test',
  message_kind: 'received',
  subject: 'Synthetische Testmail',
  from_addr: { email: 'test@example.com' },
  received_at: '2026-10-22T12:00:00Z',
  body_clean_text: 'Testinhalt',
  attachments: [],
  effective_importance: { band: 'high', source: 'lane_d' },
}
const workspace = (count: number, rows = [mail]) => ({
  meta: { total: rows.length, period_label: 'All time' },
  rows,
  metrics: {
    total_rows: rows.length,
    top_hats: [],
    lane_d: { importance_high: count, urgency_high: 0, takeover_suggested: 0 },
  },
})

describe('email correction refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.history.replaceState(null, '', '/emails-v2?timeframe=all')
  })
  it('commits the corrected detail and authoritative counts together after refreshing the active list', async () => {
    let finish!: (value: any) => void
    vi.mocked(getEmailWorkspace)
      .mockResolvedValueOnce(workspace(2) as any)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    vi.mocked(getEmailWorkspaceDetail).mockResolvedValue(mail as any)
    render(<EmailRouteV2Shell />)
    // The correction UI sits behind the SARA card's "change" link.
    fireEvent.click(await screen.findByRole('button', { name: 'change' }))
    await screen.findAllByTestId('correction-high')
    expect(screen.getByRole('button', { name: /chipImportant\s*2/ })).toBeInTheDocument()
    fireEvent.click(screen.getAllByTestId('correction-high')[0])
    await waitFor(() => expect(getEmailWorkspace).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId('correction-low')).not.toBeInTheDocument()
    expect(vi.mocked(getEmailWorkspace).mock.calls[1][0]).toEqual(
      vi.mocked(getEmailWorkspace).mock.calls[0][0]
    )
    await act(async () =>
      finish(
        workspace(1, [
          { ...mail, effective_importance: { band: 'low', source: 'user_correction' } },
        ])
      )
    )
    expect(screen.getByRole('button', { name: /chipImportant\s*1/ })).toBeInTheDocument()
    expect(screen.getAllByTestId('correction-low').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /chipImportant\s*2/ })).not.toBeInTheDocument()
  })
})
