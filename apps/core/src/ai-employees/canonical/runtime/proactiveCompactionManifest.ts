import {
  buildCanonicalAgentContextDeliveryManifest,
  CanonicalAgentContextDeliveryManifestError,
  MAX_CONTEXT_DELIVERY_MANIFEST_ITEMS,
  type CanonicalAgentContextDeliveryManifest,
  type CanonicalAgentContextDeliveryManifestItem,
} from '../../../toolbroker/harness/CanonicalAgentContextBuilder'

export interface ProactiveCompactionReceiptPage {
  blockId: string
  manifest: CanonicalAgentContextDeliveryManifest
}

/** The measured B/Chat checkpoint overflow: page whole rows through the existing receipt chain.
 * No limit changes, omitted rows, source-body copies, or alternative recovery protocol.
 * The caller publishes every page atomically with its compaction checkpoint.
 */
export function pageProactiveCompactionManifest(input: {
  generation: number
  receiptRef: string
  prior: CanonicalAgentContextDeliveryManifest | null
  items: readonly CanonicalAgentContextDeliveryManifestItem[]
  pageId: (index: number) => string
}): { manifest: CanonicalAgentContextDeliveryManifest; pages: ProactiveCompactionReceiptPage[] } {
  // An older receipt is already immutable and readable. Legacy rows without a receipt
  // must be retained here; they cannot be silently treated as already backed.
  const items = [...input.items]
  let priorRef = input.prior?.receipt_ref ?? input.prior?.prior_receipt_ref
  const pages: ProactiveCompactionReceiptPage[] = []
  const build = (rows: readonly CanonicalAgentContextDeliveryManifestItem[], ref: string) =>
    buildCanonicalAgentContextDeliveryManifest({ generation: input.generation, items: rows,
      receipt_ref: ref, ...(priorRef ? { prior_receipt_ref: priorRef } : {}) })
  const capacity = (error: unknown) => error instanceof CanonicalAgentContextDeliveryManifestError &&
    ['CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW', 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW'].includes(error.code)
  const appendPage = (rows: readonly CanonicalAgentContextDeliveryManifestItem[], offset: number, maximum: number) => {
    const blockId = input.pageId(pages.length)
    let count = Math.min(MAX_CONTEXT_DELIVERY_MANIFEST_ITEMS, maximum)
    if (count < 1) throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW')
    for (;;) {
      try {
        const manifest = build(rows.slice(offset, offset + count), `context_delivery_receipt:${blockId}:0`)
        pages.push({ blockId, manifest }); priorRef = manifest.receipt_ref
        return count
      } catch (error) {
        if (!capacity(error) || count === 1) throw error
        count = Math.max(1, Math.floor(count / 2))
      }
    }
  }
  // Unbacked legacy rows get their own retained receipt even when old+current is below
  // the cap. They never inflate the new checkpoint's per-turn accounting again.
  if (input.prior && !input.prior.receipt_ref) {
    let legacyOffset = 0
    while (legacyOffset < input.prior.items.length)
      legacyOffset += appendPage(input.prior.items, legacyOffset, input.prior.items.length - legacyOffset)
  }
  let offset = 0
  for (;;) {
    try { return { manifest: build(items.slice(offset), input.receiptRef), pages } }
    catch (error) { if (!capacity(error)) throw error }
    offset += appendPage(items, offset, items.length - offset - 1)
  }
}
