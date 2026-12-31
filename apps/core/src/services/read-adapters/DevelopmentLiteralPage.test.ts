import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  developmentLiteralBasisRevision, developmentLiteralPageClaims, developmentLiteralPageWindow,
  openDevelopmentLiteralPageCursor, readDevelopmentLiteralPage, sealDevelopmentLiteralPageCursor,
  type DevelopmentLiteralOrderBasis,
} from './DevelopmentLiteralPage'

const originalJwt = process.env.JWT_SECRET
beforeAll(() => { process.env.JWT_SECRET = 'synthetic-development-literal-page-test-key-32' })
afterAll(() => { if (originalJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalJwt })

const refs = Array.from({ length: 10 }, (_, index) => `atomic_unit:00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)

function basis(): DevelopmentLiteralOrderBasis {
  return { orderedRefs: refs, total: refs.length, examined: 36_260, omitted: 36_250, revision: 'rev-1' }
}

async function walk(offset = 0, size = 3, reject = new Set<string>()) {
  const pages = []
  const delivered: string[] = []
  const rejected: string[] = []
  let next: { offset: number } | null = { offset }
  while (next) {
    const page = await readDevelopmentLiteralPage({
      basis: basis(), offset: next.offset, size,
      admit: async wanted => ({
        records: wanted.filter(ref => !reject.has(ref)).map(ref => ({ ref })),
        rejected: wanted.filter(ref => reject.has(ref)),
      }),
    })
    pages.push(page)
    delivered.push(...page.records.map(record => record.ref))
    rejected.push(...page.rejected)
    next = page.next
  }
  return { pages, delivered, rejected }
}

describe('DevelopmentLiteralPage', () => {
  it('pages the complete order sequentially when every candidate is admitted', async () => {
    const { pages, delivered, rejected } = await walk()
    expect(pages.map(page => page.records.length)).toEqual([3, 3, 3, 1])
    expect(pages.map(page => page.next)).toEqual([{ offset: 3 }, { offset: 6 }, { offset: 9 }, null])
    expect(pages.map(page => page.remaining)).toEqual([7, 4, 1, 0])
    expect(delivered).toEqual(refs)
    expect(rejected).toEqual([])
  })

  it('fills a page past admission rejections without skipping or duplicating candidates', async () => {
    const rejectedRefs = new Set([refs[1]!, refs[5]!])
    const { pages, delivered, rejected } = await walk(0, 3, rejectedRefs)
    expect(pages.map(page => page.records.map(record => record.ref))).toEqual([
      [refs[0], refs[2], refs[3]],
      [refs[4], refs[6], refs[7]],
      [refs[8], refs[9]],
    ])
    expect(pages[0]!.rejected).toEqual([refs[1]])
    expect(pages[1]!.rejected).toEqual([refs[5]])
    expect(delivered).toEqual(refs.filter(ref => !rejectedRefs.has(ref)))
    expect(rejected).toEqual([refs[1], refs[5]])
    expect(new Set(delivered).size).toBe(delivered.length)
  })

  it('keeps the candidate cursor explicit when the last window is exhausted', async () => {
    const page = await readDevelopmentLiteralPage({
      basis: basis(), offset: 9, size: 5,
      admit: async wanted => ({ records: wanted.map(ref => ({ ref })), rejected: [] }),
    })
    expect(page.records.map(record => record.ref)).toEqual([refs[9]])
    expect(page.next).toBeNull()
    expect(page.remaining).toBe(0)
  })

  it('refuses silent loss from admission and invalid positions', async () => {
    await expect(readDevelopmentLiteralPage({
      basis: basis(), offset: 0, size: 2,
      admit: async wanted => ({ records: [], rejected: [] }),
    })).rejects.toThrow('DEVELOPMENT_LITERAL_ADMISSION_INCOMPLETE')
    expect(() => developmentLiteralPageWindow(basis(), -1, 3)).toThrow('DEVELOPMENT_LITERAL_PAGE_OFFSET_INVALID')
    expect(() => developmentLiteralPageWindow(basis(), 0, 0)).toThrow('DEVELOPMENT_LITERAL_PAGE_SIZE_INVALID')
    expect(() => developmentLiteralPageWindow(basis(), 11, 3)).toThrow('DEVELOPMENT_LITERAL_PAGE_OFFSET_INVALID')
    await expect(readDevelopmentLiteralPage({
      basis: { ...basis(), total: 9 }, offset: 0, size: 2,
      admit: async () => ({ records: [], rejected: [] }),
    })).rejects.toThrow('DEVELOPMENT_LITERAL_TOTAL_MISMATCH')
  })

  it('seals a signed cursor over the snapshot revision and observable offset', () => {
    const claims = developmentLiteralPageClaims({
      scope: { tenantId: 'tenant', actorId: 'actor' },
      binding: ['Harness Wissen', 'dev', 'active'],
    })
    const token = sealDevelopmentLiteralPageCursor(claims, { revision: 'rev-1', offset: 3, now: 1_000 })
    expect(openDevelopmentLiteralPageCursor(claims, { token, revision: 'rev-1', now: 1_001 })).toEqual({ offset: 3 })
    expect(() => openDevelopmentLiteralPageCursor(
      developmentLiteralPageClaims({ scope: { tenantId: 'tenant', actorId: 'actor' }, binding: ['other'] }),
      { token, revision: 'rev-1', now: 1_001 },
    )).toThrow()
    expect(() => openDevelopmentLiteralPageCursor(claims, { token, revision: 'rev-2', now: 1_001 })).toThrow()
    expect(() => openDevelopmentLiteralPageCursor(
      developmentLiteralPageClaims({ scope: { tenantId: 'tenant', actorId: 'actor' }, binding: ['Harness Wissen', 'dev', 'active'] }),
      { token, revision: 'rev-1', now: 1_001 + 61 * 60_000 },
    )).toThrow()
  })

  it('hashes order, heads and admission accounting into the snapshot revision', () => {
    const input = { query: 'Harness', sourceState: 'active', orderedRefs: refs,
      heads: [[refs[0], 'h1']] as const, admissionFailures: { incomplete_assertion: 0 } }
    const digest = developmentLiteralBasisRevision(input)
    expect(digest).toMatch(/^atomic-development-literal-page-v1:[0-9a-f]{64}$/)
    expect(developmentLiteralBasisRevision({ ...input, detail: { ranking: ['a'] } })).not.toBe(digest)
    expect(developmentLiteralBasisRevision({ ...input, detail: { ranking: ['a'] } }))
      .toBe(developmentLiteralBasisRevision({ ...input, detail: { ranking: ['a'] } }))
    expect(developmentLiteralBasisRevision({ ...input, orderedRefs: [...refs].reverse() })).not.toBe(digest)
    expect(developmentLiteralBasisRevision({ ...input, heads: [[refs[0], 'h2']] as const })).not.toBe(digest)
    expect(developmentLiteralBasisRevision({ ...input, admissionFailures: { incomplete_assertion: 1 } })).not.toBe(digest)
  })
})
