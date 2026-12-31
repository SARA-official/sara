/**
 * A queued knowledge write runs after the chat reply was committed. Its canonical receipt must
 * remain visible to the owner instead of existing only in agent_session_step.result_json. This
 * projection carries only the server-authored receipt or the fixed write outcome/error text, never
 * model reasoning or source bodies, into the existing chat.progress stream.
 */
export interface ChatMemoryReceiptProgress {
  label: string
  detail: string
  phase: 'completed' | 'errored'
  status: 'complete' | 'error'
  error?: string
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function chatMemoryReceiptProgress(result: string, failed: boolean): ChatMemoryReceiptProgress | null {
  let parsed: unknown
  try { parsed = JSON.parse(result) } catch { parsed = null }
  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : null
  const receipt = text(body?.canonical_receipt)
  if (!failed && receipt) {
    return { label: receipt, detail: receipt, phase: 'completed', status: 'complete' }
  }
  const entries = Array.isArray(body?.entries) ? body.entries : []
  for (const value of entries) {
    const entry = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : null
    if (!entry || !['rejected', 'unconfirmed'].includes(String(entry.action))) continue
    const reason = text(entry.message) ?? text(entry.error_code)
    if (reason) return { label: 'Saving failed', detail: reason, phase: 'errored', status: 'error', error: reason }
  }
  if (failed) {
    const reason = text(body?.message) ?? text(body?.error_code) ?? 'Saving failed'
    return { label: 'Saving failed', detail: reason, phase: 'errored', status: 'error', error: reason }
  }
  return null
}
