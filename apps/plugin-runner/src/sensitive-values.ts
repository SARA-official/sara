const fatalUtf8 = new TextDecoder('utf-8', { fatal: true })

const canonicalizeJsonForScan = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeJsonForScan)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, child]) => [key, canonicalizeJsonForScan(child)])
    )
  }
  return value
}

const decodeEmbeddedJsonEscapes = (value: string): string =>
  value.replace(/\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/gu, (escape) => {
    switch (escape[1]) {
      case '"':
      case '\\':
      case '/':
        return escape[1]
      case 'b':
        return '\b'
      case 'f':
        return '\f'
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      case 't':
        return '\t'
      case 'u':
        return String.fromCharCode(Number.parseInt(escape.slice(2), 16))
      default:
        return escape
    }
  })

const decodePercentEscapes = (value: string): string => {
  if (!/%(?:[\da-fA-F]{2})/u.test(value)) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Internal, per-invocation exact-value containment. Never export this from the package root.
 *
 * Accepted residual risk (TD-028): containment is exact-match against the tracked plaintexts, plus
 * JSON-escape, percent-escape, and Unicode-normalization decoding. It does NOT cover transforms:
 * a child that learns a plaintext (for example via a base64 bearer echo from its own origin) can
 * re-encode it (base64, hex, splitting, case changes) and the transformed form will not match.
 * The fence is a containment layer for verbatim leakage, not a general data-flow tracker.
 */
export class SensitiveValueTracker {
  readonly #values = new Set<string>()

  add(values: readonly string[]): void {
    for (const value of values) {
      if (typeof value !== 'string' || value.length === 0) continue
      this.#values.add(value)
      this.#values.add(value.normalize('NFC'))
      this.#values.add(value.normalize('NFD'))
    }
  }

  contains(value: string): boolean {
    const seen = new Set<string>()
    let candidate = value
    let remaining = Buffer.byteLength(value, 'utf8') + 1
    while (!seen.has(candidate) && remaining > 0) {
      seen.add(candidate)
      const normalizedCandidates = [
        candidate,
        candidate.normalize('NFC'),
        candidate.normalize('NFD'),
      ]
      for (const normalized of normalizedCandidates) {
        for (const secret of this.#values) if (normalized.includes(secret)) return true
      }
      const decodedJson = decodeEmbeddedJsonEscapes(candidate)
      const decodedPercent = decodePercentEscapes(candidate)
      const decoded = decodedJson === candidate ? decodedPercent : decodedJson
      if (decoded === candidate) break
      candidate = decoded
      remaining -= 1
    }
    return false
  }

  containsBytes(value: Uint8Array): boolean {
    const bytes = Buffer.from(value)
    for (const secret of this.#values) {
      if (bytes.indexOf(Buffer.from(secret, 'utf8')) !== -1) return true
    }
    // JSON and percent encodings are ASCII. Latin-1 preserves those bytes even when unrelated
    // binary response data makes the complete body invalid UTF-8.
    if (this.contains(bytes.toString('latin1'))) return true
    try {
      return this.contains(fatalUtf8.decode(bytes))
    } catch {
      return false
    }
  }

  containsDecodedJson(value: unknown): boolean {
    const visit = (candidate: unknown): boolean => {
      if (typeof candidate === 'string') return this.contains(candidate)
      if (Array.isArray(candidate)) return candidate.some(visit)
      if (candidate !== null && typeof candidate === 'object') {
        return Object.entries(candidate).some(([key, child]) => this.contains(key) || visit(child))
      }
      return false
    }
    if (visit(value)) return true
    const canonical = JSON.stringify(canonicalizeJsonForScan(value))
    return typeof canonical === 'string' && this.contains(canonical)
  }

  redact(value: string): string {
    if (this.contains(value)) return '[REDACTED]'
    let redacted = value
    for (const secret of [...this.#values].sort((left, right) => right.length - left.length)) {
      redacted = redacted.split(secret).join('[REDACTED]')
    }
    return redacted
  }
}
