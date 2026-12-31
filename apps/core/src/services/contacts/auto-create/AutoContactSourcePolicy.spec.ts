import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ snapshot: vi.fn() }))
vi.mock('./ResearchContactSourceBinding', () => ({ readResearchContactSourceSnapshot: state.snapshot }))
import { checkAutoContactExternalSource, type AutoContactExternalSource } from './AutoContactSourcePolicy'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '11111111-1111-4111-8111-111111111111'
const source: AutoContactExternalSource = { kind: 'document', id: '22222222-2222-4222-8222-222222222222',
  sourceRef: 'asset_version:33333333-3333-4333-8333-333333333333',
  sourceVersion: '1', sourceHash: 'a'.repeat(64), evidenceQuote: 'TEST 1.78 1810' }
beforeEach(() => state.snapshot.mockReset())

describe('document admission in the canonical creator transaction', () => {
  it('requires a precise native document reference and server pins before reading', async () => {
    const db = {} as any
    expect((await checkAutoContactExternalSource(db, { tenantId, userId,
      source: { ...source, sourceRef: 'chat_message:33333333-3333-4333-8333-333333333333' } })).allowed).toBe(false)
    expect((await checkAutoContactExternalSource(db, { tenantId, userId,
      source: { ...source, evidenceQuote: undefined } })).allowed).toBe(false)
    expect(state.snapshot).not.toHaveBeenCalled()
  })

  it('uses the same transaction and current native reader for exact quote/version/hash admission', async () => {
    const db = {} as any
    state.snapshot.mockResolvedValue({ sourceVersion: '1', sourceHash: 'a'.repeat(64), fieldPath: ['asset_text', 'text_plain'] })
    expect(await checkAutoContactExternalSource(db, { tenantId, userId, source })).toEqual({ allowed: true })
    expect(state.snapshot).toHaveBeenCalledWith(db, { tenantId, userId,
      sourceRef: source.sourceRef, quote: source.evidenceQuote })
  })

  it.each([null, { sourceVersion: '2', sourceHash: 'a'.repeat(64) },
    { sourceVersion: '1', sourceHash: 'b'.repeat(64) }])('rejects unavailable, changed or newly denied native source %j', async current => {
    state.snapshot.mockResolvedValue(current)
    expect(await checkAutoContactExternalSource({} as any, { tenantId, userId, source }))
      .toEqual({ allowed: false, reason: 'document_source_changed_or_denied' })
  })
})
