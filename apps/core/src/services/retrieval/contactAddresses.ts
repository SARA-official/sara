/** Leaf address parsing shared by canonical contact and legacy tool reads. No services or I/O. */
export function normalizeContactEmailAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized.length < 3 || normalized.length > 320) return null
  const at = normalized.indexOf('@')
  if (at <= 0 || at !== normalized.lastIndexOf('@') || at === normalized.length - 1) return null
  if (/\s/.test(normalized)) return null
  return normalized
}


export function extractContactAddresses(contacts: unknown): string[] {
  const record = (contacts && typeof contacts === 'object' && !Array.isArray(contacts) ? contacts : {}) as Record<string, unknown>
  const collected: string[] = []

  const push = (value: unknown): void => {
    const normalized = normalizeContactEmailAddress(value)
    if (normalized) collected.push(normalized)
  }

  const readEntry = (entry: unknown): void => {
    if (typeof entry === 'string') {
      push(entry)
      return
    }
    const entryRecord = (entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}) as Record<string, unknown>
    for (const key of ['value', 'email', 'address', 'raw']) {
      if (typeof entryRecord[key] === 'string') {
        push(entryRecord[key])
        return
      }
    }
  }

  readEntry(record.email)
  if (Array.isArray(record.email)) record.email.forEach(readEntry)
  if (Array.isArray(record.emails)) record.emails.forEach(readEntry)

  return [...new Set(collected)]
}

