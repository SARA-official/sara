import { withSupportingEmailReadBudget, currentSupportingEmailReadBudgetMs } from '../../config/workspaceReadBudget'
import { getEmailMessageSearchStatementTimeoutMs } from '../../config/searchTimeouts'
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
vi.mock('../../ai-employees/canonical/promptContext', () => ({ loadCanonicalPromptPreferences: vi.fn() }))
import { buildReadAdapterResult, publishReadAdapterPartial } from './ReadAdapter'
import { readWorkspaceDomain, type ReadAdapterRegistry } from './ReadAdapterRegistry'
import { withFilledPages } from './knowledgeFirstPage'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'

const request = {
  domain: 'email' as const, tenantId: 'tenant', userId: 'owner',
  answerContract: 'verify' as const, readMode: 'list' as const,
  participants: [{ email: 'owner+test912@example.test', role: 'any' as const }], count: 12,
}
function emptyResult() {
  return buildReadAdapterResult<Record<string, unknown>>({
    records: [], sourceRefs: [], examinedCount: 0, hasMore: false,
    predicateExhausted: true, negativeClaimsAllowed: true,
    authority: { entity: 'email', source_of_truth: 'email', tenant_scoped: true, read_path: 'canonical_domain_service' },
    queryShape: 'email.participant_thread_recency', answerContract: 'verify', limitations: [],
  })
}
function registry(result: ReturnType<typeof emptyResult>) {
  return { email: { entity: 'email', read: vi.fn(async () => result) } } as unknown as ReadAdapterRegistry
}

describe('mail participant search through the canonical registry', () => {
  it('serves a fully exhausted empty recipient population to the compose reader', async () => {
    const result = emptyResult()
    expect(result.meta.answerability.reason_code).toBe('predicate_exhausted_scan')
    const adapters = registry(result)
    const actual = await readWorkspaceDomain(adapters, request)
    expect(actual.records).toEqual([])
    expect(actual.meta.coverage).toMatchObject({ complete_for_request: true, has_more: false,
      predicate_exhausted: true, negative_claims_allowed: true, examined_count: 0 })
    expect(adapters.email.read).toHaveBeenCalledTimes(1)
    expect(adapters.email.read).toHaveBeenCalledWith(request, undefined)
  })

  it('keeps a completed empty imported text predicate local without granting provider-wide absence', async () => {
    const result = emptyResult()
    result.meta.query_shape = 'email.text_search'
    result.meta.coverage.negative_claims_allowed = false
    result.meta.predicate_facts = { requested: { topic_terms: ['Schallmoser'] }, executed: {
      question_role: 'literal_word_predicate',
      text_search: { examined_count: 0, matched_count: 0, import_window: [] },
    }, unserved_fields: [] }
    const actual = await readWorkspaceDomain(registry(result), request)
    expect(actual.meta.coverage).toMatchObject({ complete_for_request: true, predicate_exhausted: true,
      negative_claims_allowed: false, has_more: false })
    expect(actual.records).toEqual([])
    result.meta.coverage.predicate_exhausted = false
    await expect(readWorkspaceDomain(registry(result), request)).rejects.toThrow('EMAIL_FILTER_ZERO_EXAMINED')
  })

  it.each(['complete_for_request', 'predicate_exhausted', 'negative_claims_allowed'] as const)(
    'still refuses zero examined when %s is absent', async field => {
      const result = emptyResult()
      result.meta.coverage[field] = false
      await expect(readWorkspaceDomain(registry(result), request)).rejects.toThrow('EMAIL_FILTER_ZERO_EXAMINED')
    })

  it('answers a finished search without a match as a result, not as a failed read', async () => {
    const result = emptyResult()
    result.meta.query_shape = 'email.ranked_search'
    result.meta.coverage.negative_claims_allowed = false
    result.meta.answerability = { ...result.meta.answerability, answerability: 'INSUFFICIENT', reason_code: 'empty_without_negative_claim',
      directive: 'Do not state that the list is empty.', resolution: null }
    result.meta.predicate_facts = { requested: {}, executed: { participants: [] }, unserved_fields: [] }
    const asked = { ...request, participants: [{ email: 'ada@example.invalid', role: 'any' as const }], dateRange: { from: '2026-11-01T00:00:00+01:00', to: '2026-12-25T09:30:00+01:00' } }
    const zero = '0 mails with ada@example.invalid from 2026-11-01T00:00:00+01:00 to 2026-12-25T09:30:00+01:00. The whole period was searched in the imported mail, so this is a result and no failed read. Mail that was never imported stays unknown.'
    const actual = await readWorkspaceDomain(registry(result), asked)
    expect(actual.records).toEqual([])
    expect(actual.meta.limitations[0]).toBe(zero)
    expect(actual.meta.answerability.directive).toBe(zero)
    expect(actual.meta.coverage.negative_claims_allowed).toBe(false)
    // A mailbox that never synced takes away the proof of absence, not the result.
    result.meta.coverage.predicate_exhausted = false
    result.meta.answerability.resolution = { input_kind: 'email', method: 'email', outcome: 'unambiguous', matched_person_count: 0, address_count: 1, alternatives_count: 0 }
    expect((await readWorkspaceDomain(registry(result), asked)).meta.limitations[0]).toBe(zero)
    const contact = { ...asked, participants: [{ person_ref: 'person:00000000-0000-4000-8000-000000000001', role: 'sender' as const }] }
    expect((await readWorkspaceDomain(registry(result), contact)).meta.limitations[0]).toMatch(/^0 mails from the chosen contact from /)
    result.meta.answerability.resolution!.address_count = 0
    expect((await readWorkspaceDomain(registry(result), contact)).meta.limitations[0]).toContain('No address is stored for this contact')
    // The last page of a list whose rest is gone holds nothing, but the pages before it held matches.
    result.meta.coverage.shown_before = 2
    expect((await readWorkspaceDomain(registry(result), asked)).meta.limitations.join()).not.toContain('0 mails')
    delete result.meta.coverage.shown_before
    // An address that belongs to nobody known, a page left over or an index that is missing is no such answer.
    result.meta.answerability.resolution = { input_kind: 'name', method: 'name', outcome: 'unresolved', matched_person_count: 0, address_count: 0, alternatives_count: 0 }
    await expect(readWorkspaceDomain(registry(result), asked)).rejects.toThrow('EMAIL_FILTER_ZERO_EXAMINED')
    result.meta.answerability.resolution = null
    result.meta.predicate_facts.unserved_fields = ['topic_relevance']
    await expect(readWorkspaceDomain(registry(result), asked)).rejects.toThrow('EMAIL_FILTER_ZERO_EXAMINED')
  })

  it('still refuses an empty page with unread matching context', async () => {
    const result = emptyResult()
    result.meta.coverage.has_more = true
    await expect(readWorkspaceDomain(registry(result), request)).rejects.toThrow('EMAIL_FILTER_ZERO_EXAMINED')
  })

  it('keeps a zero-examined deadline visible instead of treating it as empty context', async () => {
    const result = emptyResult()
    result.meta.coverage.complete_for_request = false
    result.meta.coverage.negative_claims_allowed = false
    result.meta.coverage.predicate_exhausted = false
    result.meta.read_outcome = { status: 'timed_out', retryable: true, required_next_domain: 'email' }
    const actual = await readWorkspaceDomain(registry(result), request)
    expect(actual.meta.read_outcome?.status).toBe('timed_out')
    expect(actual.meta.answerability.reason_code).toBe('email_filter_deadline_exceeded')
    expect(actual.meta.coverage.complete_for_request).toBe(false)
  })
})

describe('mail deadline without a blind retry', () => {
  it.each([false, true])('makes exactly one attempt and returns the checkpoint with its continuation (checkpoint=%s)', async checkpoint => {
    vi.useFakeTimers()
    try {
      const partial = emptyResult()
      partial.records = checkpoint ? [{ ref: 'email_message:authorized' }] : []
      partial.meta.continuation = { supported: true, token: checkpoint ? 'authorized-cursor' : null }
      partial.meta.coverage.examined_count = partial.records.length
      const adapters = registry(partial)
      vi.mocked(adapters.email.read).mockImplementation(async input => {
        if (checkpoint) publishReadAdapterPartial(input.signal, partial)
        return new Promise((_, reject) => input.signal!.addEventListener('abort', () => reject(input.signal!.reason)))
      })
      const serverPage = { kind: 'durable_source_page' as const }
      const timings: Record<string, number> = {}
      const pending = withStepTimings(timings, () => readWorkspaceDomain(adapters, request, { timeoutMs: 10, serverPage }))
      await vi.advanceTimersByTimeAsync(10)
      const actual = await pending
      expect(adapters.email.read).toHaveBeenCalledTimes(1)
      expect(adapters.email.read).toHaveBeenCalledWith({ ...request, signal: expect.any(AbortSignal) }, serverPage)
      expect(actual.records).toEqual(partial.records)
      expect(actual.meta.continuation).toEqual(checkpoint ? partial.meta.continuation : { supported: false, token: null })
      expect(actual.meta.coverage).toMatchObject({ complete_for_request: false, negative_claims_allowed: false, predicate_exhausted: false })
      expect(actual.meta.read_outcome).toMatchObject({ status: 'deadline', retryable: true })
      expect(timings).toMatchObject({ 'email_read.attempt_count': 1, 'email_read.attempt_1_deadline': 1 })
      expect(timings['email_read.attempt_1_ms']).toBeGreaterThanOrEqual(0)
      expect(timings).not.toHaveProperty(['email_read.attempt_2_ms'])
    } finally { vi.useRealTimers() }
  })

  it('does not retry a successful read or a denied read', async () => {
    const adapters = registry(emptyResult())
    await readWorkspaceDomain(adapters, request, { timeoutMs: 100 })
    expect(adapters.email.read).toHaveBeenCalledTimes(1)
    vi.mocked(adapters.email.read).mockRejectedValueOnce(new Error('MAILBOX_ACCESS_DENIED'))
    await expect(readWorkspaceDomain(adapters, request, { timeoutMs: 100 })).rejects.toThrow('MAILBOX_ACCESS_DENIED')
    expect(adapters.email.read).toHaveBeenCalledTimes(2)
  })

  it('lets owner cancellation win over the deadline', async () => {
    vi.useFakeTimers()
    try {
      const adapters = registry(emptyResult())
      vi.mocked(adapters.email.read).mockImplementation(async input => {
        return new Promise((_, reject) => input.signal!.addEventListener('abort', () => reject(input.signal!.reason)))
      })
      const controller = new AbortController()
      const canceled = readWorkspaceDomain(adapters, { ...request, signal: controller.signal }, { timeoutMs: 10 })
      const cancellation = expect(canceled).rejects.toThrow('owner canceled')
      await vi.advanceTimersByTimeAsync(1)
      controller.abort(new Error('owner canceled'))
      await cancellation
      expect(adapters.email.read).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })
})

describe('document deadline without a blind retry', () => {
  const documentRequest = { domain: 'document' as const, tenantId: 'tenant', userId: 'owner',
    answerContract: 'list' as const, readMode: 'enumeration' as const, count: 12 }
  it.each([false, true])('returns the first deadline and its authorized checkpoint only (checkpoint=%s)', async checkpoint => {
    vi.useFakeTimers()
    try {
      const partial = emptyResult()
      partial.records = checkpoint ? [{ ref: 'asset:authorized', copies: { count: 3 } }] : []
      partial.meta.source_refs = checkpoint ? ['asset:authorized'] : []
      partial.meta.continuation = { supported: true, token: checkpoint ? 'authorized-cursor' : null }
      partial.meta.coverage.examined_count = partial.records.length
      const read = vi.fn(async (input: { signal?: AbortSignal }) => {
        if (checkpoint) publishReadAdapterPartial(input.signal, partial)
        return new Promise<never>((_, reject) => input.signal!.addEventListener('abort', () => reject(input.signal!.reason)))
      })
      const adapters = { document: { entity: 'document', read } } as unknown as ReadAdapterRegistry
      const pending = readWorkspaceDomain(adapters, documentRequest, { timeoutMs: 10 })
      await vi.advanceTimersByTimeAsync(20)
      const result = await pending
      expect(read).toHaveBeenCalledTimes(1)
      expect(result.records).toEqual(partial.records)
      expect(result.meta.source_refs).toEqual(partial.meta.source_refs)
      expect(result.meta.continuation).toEqual(checkpoint ? partial.meta.continuation : { supported: false, token: null })
      expect(result.meta.coverage).toMatchObject({ complete_for_request: false, negative_claims_allowed: false, predicate_exhausted: false })
      expect(result.meta.read_outcome).toMatchObject({ status: 'deadline', retryable: false })
      expect(result.meta.answerability.directive).toContain('nicht erneut automatisch')
      expect(result.meta.limitations.join('\n')).not.toContain('unchanged retry is allowed')
      expect(result.meta.limitations.join('\n')).not.toContain('zwei Leseversuchen')
    } finally { vi.useRealTimers() }
  })

  it('keeps successful pages, denials and owner cancellation unchanged', async () => {
    const page = emptyResult()
    const read = vi.fn(async () => page)
    const adapters = { document: { entity: 'document', read } } as unknown as ReadAdapterRegistry
    expect(await readWorkspaceDomain(adapters, documentRequest, { timeoutMs: 100 })).toBe(page)
    read.mockRejectedValueOnce(new Error('ASSET_ACCESS_DENIED'))
    await expect(readWorkspaceDomain(adapters, documentRequest, { timeoutMs: 100 })).rejects.toThrow('ASSET_ACCESS_DENIED')
    const controller = new AbortController(); controller.abort(new Error('owner canceled'))
    await expect(readWorkspaceDomain(adapters, { ...documentRequest, signal: controller.signal }, { timeoutMs: 100 })).rejects.toThrow('owner canceled')
    expect(read).toHaveBeenCalledTimes(2)
  })
})


it.each(['email', 'document'] as const)('names the real waiting time when a direct %s read hangs', async domain => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  try {
    const adapters = registry(emptyResult())
    const hanging = { entity: domain, read: vi.fn(() => new Promise(() => {})) }
    let result: Awaited<ReturnType<typeof readWorkspaceDomain>> | undefined
    void withFilledPages(() => readWorkspaceDomain({ ...adapters, [domain]: hanging } as never,
      { ...request, domain } as never, { timeoutMs: 15_000 })).then(value => { result = value })
    await vi.advanceTimersByTimeAsync(80_000)
    expect(result?.meta.read_outcome?.status).toBe('deadline')
    expect(result?.meta.read_outcome?.timeout_ms).toBeGreaterThanOrEqual(60_000)
    expect(result?.meta.limitations.join(' ')).not.toMatch(/ 15 s/)
  } finally { vi.useRealTimers() }
})

it('honors one owner-configured supporting read budget without a lower SQL cutoff or hidden second attempt', async () => {
  vi.useFakeTimers()
  try {
    const adapters = registry(emptyResult())
    vi.mocked(adapters.email.read).mockImplementation(() => new Promise(() => {}))
    let finished = false
    const pending = withSupportingEmailReadBudget(60_000, async () => {
      expect(getEmailMessageSearchStatementTimeoutMs({})).toBe(60_000)
      return readWorkspaceDomain(adapters, request, { timeoutMs: 15_000 })
    }).then(result => { finished = true; return result })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(finished).toBe(false)
    await vi.advanceTimersByTimeAsync(45_000)
    const result = await pending
    expect(result.meta.read_outcome).toMatchObject({ status: 'deadline', timeout_ms: 60_000, retryable: false })
    expect(adapters.email.read).toHaveBeenCalledTimes(1)
    expect(currentSupportingEmailReadBudgetMs()).toBeUndefined()
    expect(getEmailMessageSearchStatementTimeoutMs({})).toBe(25_000)
  } finally { vi.useRealTimers() }
})
