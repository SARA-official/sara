import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ idle: false, unavailable: false, missingHeader: false, withdrawn: false, hasMore: true,
  resumed: false }))
const from = '2026-11-16T07:00:00.000Z'
const through = '2026-11-16T08:00:00.000Z'
const ref = (n: number) => `email_message:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const header = (n: number) => ({ subject: `TEST 9.11 mail ${n}`, sender: 'TEST sender',
  received_at: from, sent_at: null, observed_at: from, direction: 'inbound', thread_ref: '' })
const row = (n: number) => ({ id: ref(n).slice(14), header: header(n), source_hash: 'stable', message_revision: from,
  status: 'complete', important: false, urgent: false, needs_decision: false, reason: 'Test assessment', info_sent: false,
  ...(state.idle ? { processing: { auto_generated: true, spam: {}, precheck: null } } : {}) })
vi.mock('./EmailMessageAssessmentRead', async original => ({
  ...await original<typeof import('./EmailMessageAssessmentRead')>(),
  countProactiveArchiveMail: async () => ({ archive_count: 0, archive_from: null, archive_to: null }),
  readProactiveMailAssessments: async () => ({ byRef: new Map([1, 2].filter(n => n !== 1 || !state.missingHeader)
    .map(n => [ref(n), row(n)])), urgentRefs: [], urgentTotal: 0 }),
  readProactiveIdleMail: async () => state.idle ? [row(1), row(2)] : [],
  currentProactiveMailAssessmentSources: async () => new Map((state.withdrawn || state.missingHeader ? [2] : [1, 2]).map(n => [ref(n), row(n)])),
}))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', () => ({ readProcessedMail: async () => [] }))
vi.mock('./TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh() { return { tenantId: 'tenant', tenantRole: 'user', memberships: [{ tenant_id: 'tenant' }] } }
} }))
vi.mock('../ai-employees/canonical/runtime/readWorkingSummary', () => ({
  readSummaryHash: (value: unknown) => JSON.stringify(value),
  snapshotReadSummarySourceBatch: async () => new Map(),
}))
vi.mock('./retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {
  async readMessageEvidenceBacking(input: { messageRef: string }) {
    // Canonical behavior for a mail without stored body text: no evidence backing.
    return input.messageRef === ref(1) ? null : { revision: 'stable', contentHash: 'body', sourceScope: 'owner' }
  }
  async messageDetail() { return { message: header(2) } }
} }))
vi.mock('./read-adapters/ReadAdapterRegistry', () => ({
  createDefaultReadAdapterRegistry: () => ({}),
  readWorkspaceDomain: async (_registry: unknown, input: { readMode: string; recordRef?: string },
    options?: { serverPage?: { resume?: unknown } }) => {
    const resumed = Boolean(options?.serverPage?.resume)
    if (resumed) state.resumed = true
    const hasMore = input.readMode !== 'detail' && !state.idle && !state.unavailable && state.hasMore && !resumed
    return {
      records: input.readMode === 'detail' ? [{ ref: input.recordRef, ...header(2), body_preview: 'Readable test mail.' }]
        : state.idle || state.unavailable || resumed ? [] : [{ ref: ref(1) }, { ref: ref(2) }],
      meta: { read_outcome: state.unavailable ? { status: 'deadline' } : undefined,
        answerability: { answerability: state.unavailable ? 'INSUFFICIENT' : 'AUTHORITATIVE' },
        coverage: { has_more: hasMore, predicate_exhausted: !hasMore },
        continuation: { token: hasMore ? 'next-mail-page' : null },
        server_checkpoint: hasMore ? { position: { at: from, id: ref(1).slice(14) } } : null, limitations: [] },
    }
  },
}))
import { captureProactiveSourceInformation } from './ProactiveDelta'
import { formatProactiveWakeText, proactiveUnavailableSourceNotice } from './ProactiveWakeText'
const capture = () => captureProactiveSourceInformation({} as never, 'tenant', 'user', {
  thread_id: 'thread', session_id: 'session', delta_started_at: from,
  delta_sources: { mail: true, tasks: false, activity: false, knowledge: false, calendar: false, routines: false, decisions: false },
} as never, { deltas: [], activity_cursor: { at: from, id: 'start' }, capture_anchor: null })

beforeEach(() => {
  state.idle = false; state.unavailable = false; state.missingHeader = false; state.withdrawn = false; state.hasMore = true
  state.resumed = false
  vi.useFakeTimers(); vi.setSystemTime(new Date(through))
})
afterEach(() => vi.useRealTimers())

describe('Unreadable mail gaps', () => {
  it.each(['native page', 'idle reading', 'exhausted page'] as const)('keeps %s partial, admits the readable mail and advances the native cursor', async scenario => {
    state.idle = scenario === 'idle reading'; state.hasMore = scenario !== 'exhausted page'
    const result = await capture()
    const delta = result.deltas.find(item => item.source === 'mail')!
    expect(delta).toMatchObject({ status: 'partial', unreadable_count: 1,
      unreadable_refs: [{ source_ref: ref(1), error_code: state.idle ? 'PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE' : 'PROACTIVE_MAIL_SOURCE_WITHDRAWN',
        subject: header(1).subject, sender: header(1).sender }],
      has_more: false, next_cursor: null, open_window_count: 0 })
    expect([...(result.information?.mail ?? []), ...(result.information?.idle_mail ?? [])].map(item => item.source_ref)).toEqual([ref(2)])
    expect(result.source_proofs?.map(item => item.ref)).toEqual([ref(2)])
    expect(result.source_pages?.mail).toMatchObject({ from, through, cursor: null,
      open_windows: [], mail_date_basis: 'ingested_at' })
    expect(state.resumed).toBe(scenario === 'native page')
    expect(proactiveUnavailableSourceNotice(result.deltas)).toBe('')
    const wake = formatProactiveWakeText({ time_zone: 'Europe/Vienna', deltas: result.deltas, information: result.information })
    expect(wake).toContain('1 mails not read:')
    expect(wake).toContain(`Not read: "${header(1).subject}", from "TEST sender"; ${ref(1)};`)
    expect(wake).toContain('the native page cursor still advances')
  })

  it('does not turn a missing authorized header into an observation or disclose invented metadata', async () => {
    state.missingHeader = true
    const result = await capture()
    expect(result.deltas.find(item => item.source === 'mail')).toMatchObject({ status: 'partial', unreadable_count: 1,
      unreadable_refs: [{ source_ref: ref(1), error_code: 'PROACTIVE_MAIL_HEADER_UNAVAILABLE' }] })
    expect(result.information?.mail.map(item => item.source_ref)).toEqual([ref(2)])
  })

  it('removes gap header text when fresh mailbox admission has been withdrawn', async () => {
    state.withdrawn = true
    const result = await capture()
    const delta = result.deltas.find(item => item.source === 'mail')!
    expect(delta.unreadable_refs).toEqual([{ source_ref: ref(1), error_code: 'PROACTIVE_MAIL_SOURCE_WITHDRAWN' }])
    expect(result.information?.mail.map(item => item.source_ref)).toEqual([ref(2)])
  })

  it('keeps a source-wide read failure unavailable without advancing its cursor', async () => {
    state.unavailable = true
    const result = await capture()
    expect(result.deltas.find(item => item.source === 'mail')).toMatchObject({ status: 'unavailable', error_code: 'PROACTIVE_MAIL_READ_UNAVAILABLE' })
    expect(result.source_pages?.mail).toBeUndefined()
    expect(result.information?.mail).toEqual([])
  })
})
