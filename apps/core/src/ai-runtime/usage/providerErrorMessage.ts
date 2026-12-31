import { redactSensitiveText } from '../../services/logging/SensitiveLogRedaction'

/** Provider explanations are untrusted text; never retain their surrounding response payload. */
export function providerErrorMessage(payload: unknown): string | null {
  if (Array.isArray(payload)) {
    const messages = payload.map(providerErrorMessage).filter((message): message is string => message !== null)
    return messages.length ? messages.join('\n') : null
  }
  const record = payload
  if (typeof record === 'string') return record.trim() || null
  if (!record || typeof record !== 'object') return null
  const error = (record as Record<string, unknown>).error
  if (typeof error === 'string') return error.trim() || null
  if (!error || typeof error !== 'object') return null
  const message = (error as Record<string, unknown>).message
  return typeof message === 'string' ? message.trim() || null : null
}

/** Applied before leaving the transport and again at the durable outcome boundary; no text is truncated. */
export function redactProviderErrorMessage(message: string | null | undefined, secrets: string[] = []): string | null {
  if (!message?.trim()) return null
  let safe = message
  for (const secret of secrets.filter(Boolean)) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      safe = safe.split(form).join('[redacted]')
    }
  }
  return redactSensitiveText(safe)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[redacted authorization]')
    .replace(/\b(?:authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, '[redacted header]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)\b["'\s:=]+[^"',\s}&)]+/gi, '[redacted secret]')
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{8,}|sk_[\w-]{8,})\b/g, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/([?&][\w.-]+=)[^\s&#"']+/g, '$1[redacted]')
}
