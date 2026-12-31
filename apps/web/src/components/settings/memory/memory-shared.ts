import type { MemoryObjectType } from '@/lib/api/memory-inspection'

/** Human labels for the inspectable subject types; English, like the sibling settings pages. */
export const MEMORY_OBJECT_TYPE_LABELS: Record<MemoryObjectType, string> = {
  user: 'You',
  tenant: 'SARA',
  contact: 'Contacts',
  company: 'Companies',
  initiative: 'Initiatives',
  chat_thread: 'Chat threads',
  email_thread: 'Email threads',
}

export function memoryObjectTypeLabel(objectType: MemoryObjectType): string {
  return MEMORY_OBJECT_TYPE_LABELS[objectType]
}

/** Display memory timestamps in the owner's Vienna time zone (legacy export name retained). */
export function formatUtcMinute(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('de-AT', {
    timeZone: 'Europe/Vienna',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

/** Text rendering keeps stored values readable without exposing JSON serialization. */
export function formatMemoryValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? 'Ja' : 'Nein'
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return value.map(formatMemoryValue).join(' · ')
  const record = value as Record<string, unknown>
  if ('value' in record && typeof record.type === 'string') return formatMemoryValue(record.value)
  if ('fields' in record && typeof record.fields === 'object' && record.fields !== null) {
    return formatMemoryValue(record.fields)
  }
  const labels: Record<string, string> = {
    quote: 'Aussage', note: 'Notiz', reason: 'Anlass', preference: 'Vorliebe',
    summary: 'Zusammenfassung', text: 'Text', start: 'Beginn', end: 'Ende',
    source_start: 'Quellbeginn', source_end: 'Quellende', dimension: 'Bereich',
  }
  return Object.entries(record).map(([key, item]) =>
    `${labels[key] ?? key.replaceAll('_', ' ')}: ${formatMemoryValue(item)}`
  ).join(' · ')
}

/** Compact preview; AtomicUnitRow keeps the complete readable value in its expansion. */
export function formatCompactValue(value: unknown, maxLength = 160): string {
  const fields = typeof value === 'object' && value !== null && 'fields' in value
    ? (value as { fields?: Record<string, unknown> }).fields : undefined
  const primary = fields?.quote ?? fields?.note ?? fields?.preference
  const text = primary === undefined ? formatMemoryValue(value) : formatMemoryValue(primary)
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}
