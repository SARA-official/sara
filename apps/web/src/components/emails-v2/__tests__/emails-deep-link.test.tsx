import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import EmailsWorkspacePage from '@/app/email-debug/page'
import { getEmailWorkspace, getEmailWorkspaceDetail } from '@/lib/api/email-gate-emails'

const navigation = vi.hoisted(() => ({
  params: new URLSearchParams('mode=feed&timeframe=all&message=mail-target'),
  router: { replace: vi.fn() },
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => navigation.params,
  usePathname: () => '/email-debug',
  useRouter: () => navigation.router,
}))
vi.mock('@/lib/api/email-gate-emails', async (original) => ({
  ...(await original<typeof import('@/lib/api/email-gate-emails')>()),
  getEmailWorkspace: vi.fn(),
  getEmailWorkspaceDetail: vi.fn(),
}))
vi.mock('@/lib/api/sync-health', () => ({ getSyncHealth: vi.fn().mockResolvedValue(null) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const target = {
  id: 'mail-target', subject: 'Synthetic buyer request',
  from_addr: { name: 'Synthetic Sender', email: 'synthetic@example.com' },
  from_email_norm: 'synthetic@example.com',
  received_at: '2026-10-17T12:00:00Z', body_clean_text: 'Synthetic complete email body.',
  body_html: null, attachments: [], reason_chips: [],
  lane_e: { decision_status: 'complete', intent: 'wants_to_buy_from_us', probability: 0.95,
    excerpt_chars: 30, text_source: 'body_clean_text', excerpt_incomplete: false },
  effective_importance: { score: 70, band: 'high', source: 'lane_e' },
}
const workspace = {
  meta: { total: 0, limit: 50, offset: 0, returned: 0, period_label: 'All time' },
  rows: [], metrics: { total_rows: 0, top_hats: [],
    processing: { pending: 0, processing: 0, completed: 0, failed: 0, skipped: 0,
      unknown_state: 0, skipped_without_reason: 0, skip_reasons: [] },
    lane_a: { keep: 0 }, lane_b: { priority: 0 },
    lane_d: { importance_high: 0, urgency_high: 0, takeover_suggested: 0 } },
}

describe('email drawer deep link', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps a delayed detail read alive when the feed arrives and rerenders first', async () => {
    const feed = deferred<any>(), detail = deferred<any>()
    vi.mocked(getEmailWorkspace).mockReturnValue(feed.promise)
    vi.mocked(getEmailWorkspaceDetail).mockReturnValue(detail.promise)
    render(<EmailsWorkspacePage />)
    await waitFor(() => expect(getEmailWorkspaceDetail).toHaveBeenCalledWith(target.id))
    // The independent feed changes sortedRows while detail is still in flight.
    await act(async () => feed.resolve(workspace))
    await act(async () => detail.resolve(target))
    expect(await screen.findByRole('dialog')).toHaveTextContent(target.subject)
    expect(screen.getByRole('dialog')).toHaveTextContent('Synthetic Sender')
    expect(screen.getByRole('dialog')).toHaveTextContent(target.body_clean_text)
    expect(screen.getByRole('dialog')).toHaveTextContent('will von uns kaufen (0,95)')
    expect(screen.getByRole('dialog')).toHaveTextContent('Wichtigkeit: hoch')
    expect(getEmailWorkspaceDetail).toHaveBeenCalledTimes(1)
  })
})
