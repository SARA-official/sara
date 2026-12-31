/**
 * What the chat shows for a `web_browse` result (sara.web.browse@1).
 *
 * The tool persists a screenshot or PDF as a tenant asset and hands the model an asset ref. Until
 * this projection the conversation only ever printed that id, so the model concluded — correctly —
 * that nothing was visible. The chat read model now derives one preview card per visual capture
 * from the durable step result of the run that produced the reply. Nothing new is written: past
 * replies gain their cards from the step rows they already have, and the bytes are still read
 * through the ordinary authorized asset routes.
 */

export const CHAT_WEB_CAPTURE_TOOL_KEY = 'web_browse'

/** Stated to the model in the tool result, so it describes the chat as it actually renders. */
export const WEB_BROWSE_CHAT_DISPLAY_NOTICE =
  'The screenshot and PDF assets listed in `assets` are shown to the user automatically as preview cards directly below your reply in this chat (image preview, page title, source URL, capture time; a click opens the full-size view and the file in Files). Refer to the preview below your reply. Never say that you cannot display the screenshot, and do not ask the user to look the asset id up. The capture JSON asset is stored for provenance and is not shown as a card.'

export interface ChatWebCapture {
  kind: 'screenshot' | 'pdf'
  asset_id: string
  asset_version_id: string | null
  mime: string
  size_bytes: number | null
  /** Page title as the browser reported it. Third-party content, rendered as text only. */
  title: string | null
  requested_url: string | null
  final_url: string | null
  fetched_at: string | null
}

const ASSET_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_CAPTURES_PER_RESULT = 8

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

function httpUrl(value: unknown): string | null {
  const candidate = text(value, 2_048)
  if (!candidate) return null
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

/** One string field out of a truncated JSON prefix. Only used when the whole result did not fit. */
function prefixField(prefix: string, field: string): unknown {
  const match = new RegExp(`"${field}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(prefix)
  return match ? parseJson(match[1]!) : null
}

/**
 * A result that exceeded the step budget survives only as `truncation.preview`, a prefix of the
 * original JSON. The asset refs are recovered from that prefix when the array made it in complete.
 */
function recordFromTruncatedPrefix(prefix: string): Record<string, unknown> | null {
  const start = prefix.search(/"assets"\s*:\s*\[/)
  if (start < 0) return null
  const open = prefix.indexOf('[', start)
  const close = prefix.indexOf(']', open)
  if (close < 0) return null
  const assets = parseJson(prefix.slice(open, close + 1))
  if (!Array.isArray(assets)) return null
  return {
    status: 'ok',
    assets,
    title: prefixField(prefix, 'title'),
    requested_url: prefixField(prefix, 'requested_url'),
    final_url: prefixField(prefix, 'final_url'),
    fetched_at: prefixField(prefix, 'fetched_at'),
  }
}

/**
 * The visual captures of one `web_browse` tool result, or none.
 *
 * Accepts the result as the step row stores it (a JSON string) or already parsed. Only screenshot
 * and PDF assets with a well-formed asset id become cards; the capture JSON is provenance, not a
 * picture. Failed calls, foreign shapes and malformed entries yield nothing rather than a guess.
 */
export function extractChatWebCaptures(toolResult: unknown): ChatWebCapture[] {
  const parsed = typeof toolResult === 'string' ? parseJson(toolResult) : toolResult
  let record = asRecord(parsed)
  if (!record) return []
  if (!Array.isArray(record.assets)) {
    const preview = asRecord(record.truncation)?.preview
    record = typeof preview === 'string' ? recordFromTruncatedPrefix(preview) : null
    if (!record) return []
  }
  if (record.status !== 'ok' || !Array.isArray(record.assets)) return []

  const title = text(record.title, 240)
  const requestedUrl = httpUrl(record.requested_url)
  const finalUrl = httpUrl(record.final_url)
  const fetchedAtRaw = text(record.fetched_at, 64)
  const fetchedAt = fetchedAtRaw && Number.isFinite(Date.parse(fetchedAtRaw)) ? fetchedAtRaw : null

  const captures: ChatWebCapture[] = []
  const seen = new Set<string>()
  for (const value of record.assets) {
    const asset = asRecord(value)
    if (!asset) continue
    const kind = asset.kind === 'screenshot' || asset.kind === 'pdf' ? asset.kind : null
    const assetId = text(asset.asset_id, 64)
    if (!kind || !assetId || !ASSET_UUID.test(assetId) || seen.has(assetId)) continue
    seen.add(assetId)
    const versionId = text(asset.asset_version_id, 64)
    captures.push({
      kind,
      asset_id: assetId,
      asset_version_id: versionId && ASSET_UUID.test(versionId) ? versionId : null,
      mime: kind === 'pdf' ? 'application/pdf' : 'image/png',
      size_bytes:
        typeof asset.size_bytes === 'number' && Number.isFinite(asset.size_bytes)
          ? Math.max(0, Math.trunc(asset.size_bytes))
          : null,
      title,
      requested_url: requestedUrl,
      final_url: finalUrl,
      fetched_at: fetchedAt,
    })
    if (captures.length >= MAX_CAPTURES_PER_RESULT) break
  }
  return captures
}
