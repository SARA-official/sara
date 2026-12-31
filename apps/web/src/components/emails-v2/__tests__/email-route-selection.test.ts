import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getEmailMailboxes } from '@/lib/api/email-gate-emails'
import { readEmailRouteSelection, resolveEmailThreadMessage } from '../email-route-selection'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'http://sara.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: async () => ({}) }))
vi.mock('@/lib/api/email-gate-emails', () => ({ getEmailMailboxes: vi.fn() }))

const accountA = '00000000-0000-4000-8000-000000000001'
const accountB = '00000000-0000-4000-8000-000000000002'
const threadId = '00000000-0000-4000-8000-000000000003'
const mailbox = (id: string) => ({ id, provider: 'google', email: 'test@example.com', label: null, status: 'active' })

describe('email route source selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', vi.fn())
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads canonical message/thread/draft selectors while retaining the legacy email alias', () => {
    expect(readEmailRouteSelection('message=canonical&email=legacy&thread=thread&draft=draft')).toEqual({
      messageId: 'canonical', threadId: 'thread', draftId: 'draft',
    })
    expect(readEmailRouteSelection('email=legacy')).toEqual({ messageId: 'legacy', threadId: null, draftId: null })
    expect(readEmailRouteSelection('message=&email=legacy')).toEqual({ messageId: 'legacy', threadId: null, draftId: null })
  })

  it('selects the newest thread message only through the deduplicated admitted mailbox readers', async () => {
    vi.mocked(getEmailMailboxes).mockResolvedValue([mailbox(accountA), mailbox(accountA), mailbox(accountB)])
    vi.mocked(fetch).mockImplementation(async (url) => new Response(JSON.stringify({ items: [{
      id: String(url).includes(accountB) ? 'newest' : 'older',
      effective_at: String(url).includes(accountB) ? '2026-11-12T12:00:00Z' : '2026-11-11T12:00:00Z',
    }] }), { status: 200 }))
    expect(await resolveEmailThreadMessage(threadId, new AbortController().signal)).toBe('newest')
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, options] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).toMatch(new RegExp(`/mailboxes/(${accountA}|${accountB})/threads/${threadId}/messages\\?limit=1$`))
      expect(options).toMatchObject({ cache: 'no-store', signal: expect.any(AbortSignal) })
    }
  })

  it('does not turn a missing thread or failed mailbox read into an unrelated selected message', async () => {
    vi.mocked(getEmailMailboxes).mockResolvedValue([mailbox(accountA)])
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ items: [] }), { status: 200 }))
    await expect(resolveEmailThreadMessage(threadId, new AbortController().signal)).rejects.toThrow('nicht verfügbar')
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 403 }))
    await expect(resolveEmailThreadMessage(threadId, new AbortController().signal)).rejects.toThrow('nicht geladen')
  })

  it('does not start a thread read after its route request was cancelled', async () => {
    vi.mocked(getEmailMailboxes).mockResolvedValue([mailbox(accountA)])
    const controller = new AbortController()
    controller.abort()
    await expect(resolveEmailThreadMessage(threadId, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })
})
