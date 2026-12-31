import { describe, expect, it } from 'vitest'
import { loadVariantBFixture, loadVariantBModule } from './variantBTestSupport'

const fixture = loadVariantBFixture('variant-b-on-demand-security-20261220.json')
const visibleRefs = new Set<string>(fixture.expected.visibleRefs)
const withheldObjects = fixture.objects.filter((entry: { ref: string }) => !visibleRefs.has(entry.ref))

function readySnapshot(overrides: Record<string, unknown> = {}) {
  return {
    state: 'ready',
    revision: fixture.revision,
    digest: fixture.digest,
    objects: fixture.objects,
    sourceLoads: 1,
    embeddingCalls: 0,
    ...overrides,
  }
}

describe('Variant B on-demand tool read (RED on f7d)', () => {
  it('loads Rules/Agreements/Knowledge with provenance and full cursor access while applying every barrier', async () => {
    const module = await loadVariantBModule('onDemandRead')
    expect(typeof module.executeVariantBOnDemandRead).toBe('function')
    const read = module.executeVariantBOnDemandRead

    const snapshot = readySnapshot()
    const responses: unknown[] = []
    const refs: string[] = []
    let cursor: string | null | undefined
    let pages = 0
    let last: any

    do {
      const result = await read({
        principal: fixture.principal,
        request: {
          kind: 'all',
          question: 'Welche Regel und welche Vereinbarung gelten fuer das Bild?',
          limit: 2,
          ...(cursor ? { cursor } : {}),
        },
        snapshot,
      })
      responses.push(result)
      expect(result.status).toBe('ready')
      expect(result.page.total).toBe(fixture.expected.admitted)
      expect(typeof result.page.order).toBe('string')
      expect(result.page.order.length).toBeGreaterThan(0)

      // Coverage is explicit, never a silent drop.
      expect(result.coverage.examined).toBe(fixture.expected.examined)
      expect(result.coverage.admitted).toBe(fixture.expected.admitted)
      expect(result.coverage.withheld).toBe(fixture.expected.withheld)
      for (const [reason, count] of Object.entries<number>(fixture.expected.withheldByReason)) {
        expect(result.coverage.byReason[reason]).toBe(count)
      }

      for (const record of result.records) {
        expect(record.provenance).toMatchObject({
          sourceType: expect.any(String),
          sourceRef: expect.any(String),
          observedAt: expect.any(String),
        })
        expect(record.revision).toBe(fixture.revision)
      }
      if (result.epoch) expect(result.epoch.revision).toBe(fixture.revision)

      refs.push(...result.records.map((record: { ref: string }) => record.ref))
      last = result
      cursor = result.page.hasMore ? result.page.cursor : null
      if (result.page.hasMore) expect(cursor).toEqual(expect.any(String))
      pages += 1
      if (pages > 10) throw new Error('cursor walk did not terminate')
    } while (last.page.hasMore)

    expect(pages).toBe(2)
    expect(refs).toEqual(fixture.expected.visibleRefs)
    expect(new Set(refs).size).toBe(refs.length)
    expect(last.page.cursor == null).toBe(true)

    // Every withheld record stays out of every byte of every response, including its body.
    const serialized = JSON.stringify(responses)
    for (const entry of withheldObjects) {
      expect(refs).not.toContain(entry.ref)
      expect(serialized).not.toContain(entry.body)
    }
  })

  it('treats an empty display as not-absence and keeps the withheld population visible', async () => {
    const module = await loadVariantBModule('onDemandRead')
    const read = module.executeVariantBOnDemandRead

    const empty = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'Gibt es dazu Eintraege?', limit: 10 },
      snapshot: readySnapshot({ objects: [] }),
    })
    expect(empty.status).toBe('ready')
    expect(empty.records).toEqual([])
    expect(empty.coverage.absenceClaimAllowed).toBe(false)
    expect(String(empty.absenceWarning ?? JSON.stringify(empty))).toMatch(
      /does not establish absence|keine Abwesenheit|nicht als Abwesenheit/i,
    )

    const onlyWithheld = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'Gibt es dazu Eintraege?', limit: 10 },
      snapshot: readySnapshot({ objects: withheldObjects }),
    })
    expect(onlyWithheld.status).toBe('ready')
    expect(onlyWithheld.records).toEqual([])
    expect(onlyWithheld.coverage.withheld).toBe(fixture.expected.withheld)
    expect(onlyWithheld.coverage.byReason).toMatchObject(fixture.expected.withheldByReason)
    expect(onlyWithheld.coverage.absenceClaimAllowed).toBe(false)
    expect(String(onlyWithheld.absenceWarning ?? JSON.stringify(onlyWithheld))).toMatch(
      /does not establish absence|keine Abwesenheit|nicht als Abwesenheit/i,
    )
  })

  it('reports preparing/stale/evicted/outage explicitly and never turns an error into an empty hit', async () => {
    const module = await loadVariantBModule('onDemandRead')
    const read = module.executeVariantBOnDemandRead
    const request = { kind: 'all', question: 'Welche Regel gilt?', limit: 2 }

    const preparing = await read({
      principal: fixture.principal,
      request,
      snapshot: { state: 'preparing', retry: { afterMs: 25, cursor: 'prep-cursor' } },
    })
    expect(preparing.status).toBe('preparing')
    expect(preparing.records).toEqual([])
    expect(preparing.retry).toMatchObject({ afterMs: expect.any(Number), cursor: 'prep-cursor' })
    expect(preparing.retry.afterMs).toBeGreaterThan(0)
    expect(preparing.coverage.absenceClaimAllowed).toBe(false)

    const stale = await read({
      principal: fixture.principal,
      request,
      snapshot: {
        state: 'stale',
        revision: 'rev-41',
        error: { code: 'VARIANT_B_STALE', message: 'snapshot source revision advanced', visible: true },
      },
    })
    expect(stale.status).toBe('stale')
    expect(stale.records).toEqual([])
    expect(stale.error).toMatchObject({ visible: true, code: expect.any(String) })
    expect(stale.coverage.absenceClaimAllowed).toBe(false)

    const evicted = await read({
      principal: fixture.principal,
      request,
      snapshot: {
        state: 'evicted',
        error: { code: 'VARIANT_B_EVICTED', message: 'snapshot was evicted', visible: true },
      },
    })
    expect(evicted.status).toBe('evicted')
    expect(evicted.records).toEqual([])
    expect(evicted.error).toMatchObject({ visible: true, code: expect.any(String) })

    const outage = await read({
      principal: fixture.principal,
      request,
      snapshot: {
        state: 'outage',
        retry: { afterMs: 50, cursor: 'outage-cursor' },
        error: { code: 'VARIANT_B_OUTAGE', message: 'prewarm store unavailable', visible: true },
      },
    })
    expect(outage.status).toBe('outage')
    expect(outage.records).toEqual([])
    expect(outage.error).toMatchObject({ visible: true, code: expect.any(String) })
    expect(outage.coverage.absenceClaimAllowed).toBe(false)
  })

  it('does not silently fall back when semantic embedding is unavailable', async () => {
    const module = await loadVariantBModule('onDemandRead')
    const read = module.executeVariantBOnDemandRead

    const result = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'semantische Suche', limit: 5, mode: 'semantic' },
      snapshot: readySnapshot({
        embedding: {
          status: 'unavailable',
          error: { code: 'VARIANT_B_EMBEDDING_UNAVAILABLE', message: 'embedding provider failed', visible: true },
        },
      }),
    })
    expect(result.status).not.toBe('ready')
    expect(['error', 'outage']).toContain(result.status)
    expect(result.records).toEqual([])
    expect(result.error).toMatchObject({ visible: true })
    expect(JSON.stringify(result.error)).toMatch(/EMBEDDING|SEMANTIC/i)
    expect(result.coverage.absenceClaimAllowed).toBe(false)
  })

  it('rejects cross-revision requests and cursors instead of serving them as a ready page', async () => {
    const module = await loadVariantBModule('onDemandRead')
    const read = module.executeVariantBOnDemandRead

    const wrongRevision = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'Welche Regel gilt?', limit: 2, expectedRevision: 'rev-41' },
      snapshot: readySnapshot(),
    })
    expect(['stale', 'error']).toContain(wrongRevision.status)
    expect(wrongRevision.records).toEqual([])
    expect(wrongRevision.error).toMatchObject({ visible: true })
    expect(JSON.stringify(wrongRevision.error)).toMatch(/REVISION|STALE/i)

    const first = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'Welche Regel gilt?', limit: 2 },
      snapshot: readySnapshot(),
    })
    expect(first.status).toBe('ready')
    expect(first.page.hasMore).toBe(true)
    expect(first.page.cursor).toEqual(expect.any(String))

    const acrossRevision = await read({
      principal: fixture.principal,
      request: { kind: 'all', question: 'Welche Regel gilt?', limit: 2, cursor: first.page.cursor },
      snapshot: readySnapshot({ revision: 'rev-43', digest: 'digest-43' }),
    })
    expect(['stale', 'error']).toContain(acrossRevision.status)
    expect(acrossRevision.records).toEqual([])
    expect(acrossRevision.error).toMatchObject({ visible: true })
    expect(JSON.stringify(acrossRevision.error)).toMatch(/REVISION|STALE|CURSOR/i)
  })
})
