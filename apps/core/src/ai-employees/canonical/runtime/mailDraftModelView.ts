const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

/** Egress-only projection. The durable receipt and the signed UI/composer snapshot stay exact. */
export function projectSavedMailDraftModelView(content: string): string {
  let envelope: unknown
  try { envelope = JSON.parse(content) } catch { return content }
  let changed = false
  const savedReceipt = (value: unknown): unknown => {
    if (typeof value === 'string') {
      let parsed: unknown
      try { parsed = JSON.parse(value) } catch { return value }
      const projected = savedReceipt(parsed)
      return projected === parsed ? value : JSON.stringify(projected)
    }
    const receipt = record(value)
    const card = record(receipt?.mail_compose)
    // Read no arbitrary text heuristically: only an existing typed saved mail card qualifies.
    if (!receipt || !card || card.schema !== 'sara.mail-compose-preview.v1' ||
        !['created', 'replayed', 'updated'].includes(String(receipt.state)) ||
        typeof receipt.draft_id !== 'string' || card.draft_id !== receipt.draft_id ||
        !Number.isSafeInteger(card.draft_version) || receipt.sent !== false ||
        !Object.hasOwn(card, 'body_text')) return value
    const { body_text: _text, body_html: _html, ...identityAndPresentation } = card
    changed = true
    return { ...receipt, mail_compose: identityAndPresentation,
      content_presentation: 'The saved draft text is shown in the composer. Core inserts the account signature automatically; do not recreate, duplicate, quote, or discuss it.' }
  }
  const outer = record(envelope)
  if (!outer) return content
  let projected: unknown
  if (outer.type === 'tool_result') projected = { ...outer, result: savedReceipt(outer.result) }
  else if (outer.type === 'tool_results' && Array.isArray(outer.tool_results)) projected = { ...outer,
    tool_results: outer.tool_results.map(value => {
      const entry = record(value)
      return entry ? { ...entry, result: savedReceipt(entry.result) } : value
    }) }
  else projected = savedReceipt(outer) // Native tool_result blocks carry the receipt directly.
  return changed ? JSON.stringify(projected) : content
}
