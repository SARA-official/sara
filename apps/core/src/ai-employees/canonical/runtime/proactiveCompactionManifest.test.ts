import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
import { pageProactiveCompactionManifest } from './proactiveCompactionManifest'
import { buildCanonicalAgentContextDeliveryManifest, parseCanonicalAgentContextDeliveryManifest,
  renderCanonicalAgentContextDeliveryPage, type CanonicalAgentContextDeliveryManifestItem } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'

const root = '11111111-1111-4111-8111-111111111111'
const pageId = (index: number) => `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`
const items = (count: number, prefix = 'source'): CanonicalAgentContextDeliveryManifestItem[] =>
  Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, generation: 3,
    layer: 'source_population', delivery: 'partial', refs: [`chat_message:${prefix}-${index}`],
    reason_code: 'COMPACTED_TO_SUMMARY', recovery: { kind: 'unavailable', code: 'REOPEN_DESCRIPTOR_UNAVAILABLE' } }))

describe('10.57 B compaction receipt overflow', () => {
  it('continues past 2048 current rows with every row reachable through existing receipt pages', () => {
    const rows = items(4500)
    const result = pageProactiveCompactionManifest({ generation: 3, receiptRef: `context_delivery_receipt:${root}:0`,
      prior: null, items: rows, pageId })
    const stored = new Map([...result.pages.map(page => [page.manifest.receipt_ref!, page.manifest] as const),
      [result.manifest.receipt_ref!, result.manifest] as const])
    const found: string[] = []
    let next: string | null = result.manifest.receipt_ref!
    while (next) {
      const match = /^(context_delivery_receipt:[^:]+):([0-9]+)(?::([0-9]+))?$/.exec(next)!
      const manifest = stored.get(`${match[1]}:0`)!
      expect(parseCanonicalAgentContextDeliveryManifest(manifest)).not.toBeNull()
      expect(manifest.items.length).toBeLessThanOrEqual(2048)
      const page = renderCanonicalAgentContextDeliveryPage(manifest, Number(match[2]), Number(match[3] ?? 0))
      const line = page.receipt.split('\n').find(line => line.startsWith('withheld_rows='))!
      found.push(...JSON.parse(line.slice('withheld_rows='.length)).map((row: { id: string }) => row.id))
      next = page.next_record_ref
    }
    expect(new Set(found).size).toBe(rows.length)
    expect(found.slice().sort()).toEqual(rows.map(row => row.id).sort())
  })

  it('keeps 512,000 UTF-8 bytes intact and pages the very next byte without losing a row', () => {
    const rows = items(20).map((row, i) => ({ ...row,
      refs: Array.from({ length: 100 }, (_, j) => `${i}:${j}:ä`),
    }))
    const receiptRef = `context_delivery_receipt:${root}:0`
    const build = () => buildCanonicalAgentContextDeliveryManifest({ generation: 3, items: rows, receipt_ref: receiptRef })
    let remaining = 512_000 - Buffer.byteLength(JSON.stringify(build()), 'utf8')
    for (const row of rows) {
      row.refs = row.refs.map(ref => {
        const padding = Math.min(290, remaining)
        remaining -= padding
        return ref + 'x'.repeat(padding)
      })
    }
    expect(Buffer.byteLength(JSON.stringify(build()), 'utf8')).toBe(512_000)
    rows.at(-1)!.refs[0] += '!'
    expect(build).toThrow('CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW')
    const result = pageProactiveCompactionManifest({ generation: 3, receiptRef, prior: null, items: rows, pageId })
    expect(result.pages.length).toBeGreaterThan(0)
    expect([...result.pages.flatMap(page => page.manifest.items), ...result.manifest.items]).toEqual(rows)
    expect(result.manifest.prior_receipt_ref).toBe(result.pages.at(-1)!.manifest.receipt_ref)
  })

  it('links an immutable prior receipt, and retains unbacked legacy prior rows instead of dropping them', () => {
    const old = items(1900, 'prior')
    const prior = buildCanonicalAgentContextDeliveryManifest({ generation: 2, items: old,
      receipt_ref: 'context_delivery_receipt:33333333-3333-4333-8333-333333333333:0' })
    const current = items(300, 'current')
    const linked = pageProactiveCompactionManifest({ generation: 3, receiptRef: `context_delivery_receipt:${root}:0`, prior, items: current, pageId })
    expect(linked.manifest.prior_receipt_ref).toBe(prior.receipt_ref)
    expect(linked.manifest.items).toEqual(current)
    const legacy = pageProactiveCompactionManifest({ generation: 3, receiptRef: `context_delivery_receipt:${root}:0`,
      prior: { ...prior, receipt_ref: undefined }, items: current, pageId })
    expect([...legacy.pages.flatMap(page => page.manifest.items), ...legacy.manifest.items]).toEqual([...old, ...current])
  })

  it('does not turn malformed row metadata into a capacity retry', () => {
    const row = { ...items(1)[0]!, refs: Array.from({ length: 101 }, (_, index) => `ref:${index}`) }
    expect(() => pageProactiveCompactionManifest({ generation: 3, receiptRef: `context_delivery_receipt:${root}:0`,
      prior: null, items: [row], pageId })).toThrow('CONTEXT_DELIVERY_REF_OVERFLOW')
  })
  it('pages generation-two legacy rows separately even when old plus current is below the cap', () => {
    const old = items(933, 'legacy'), current = items(130, 'current')
    const prior = buildCanonicalAgentContextDeliveryManifest({ generation: 2, items: old })
    const result = pageProactiveCompactionManifest({ generation: 3,
      receiptRef: `context_delivery_receipt:${root}:0`, prior, items: current, pageId })
    expect(result.manifest.items).toEqual(current)
    expect(result.manifest.source_item_count).toBe(130)
    expect(result.pages).toHaveLength(1)
    expect(result.pages[0].manifest.items).toEqual(old)
    expect(result.manifest.prior_receipt_ref).toBe(result.pages[0].manifest.receipt_ref)
  })
})
