export type ChannelType = 'email' | 'phone' | 'url'

/** Point values are conservative: a phone without verified country context stays literal. */
export function normalizeChannel(type: ChannelType, value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (type === 'email') {
    const normalized = trimmed.toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null
  }
  if (type === 'phone') return trimmed
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      return null
    return parsed.href
  } catch {
    return null
  }
}
