/**
 * Shared next-intl contract and locale-aware format adapters for the Semantic Memory settings
 * surface. Mirrors the inbound-email architecture: pure helpers take an injected translator or
 * formatter subset so mapping logic stays testable without a provider tree.
 */

export const SETTINGS_SEMANTIC_MEMORY_NAMESPACE = 'settings.semanticMemory' as const

export type SemanticMemoryMessageValues = Record<string, string | number | Date>

/** The subset of the next-intl translator consumed by pure semantic mapping helpers. */
export interface SemanticMemoryTranslator {
  (key: string, values?: SemanticMemoryMessageValues): string
  has(key: string): boolean
}

/** The subset of the active-locale next-intl formatter consumed by pure format helpers. */
export interface SemanticMemoryFormatter {
  dateTime(value: Date, options?: Intl.DateTimeFormatOptions): string
}

/** Timestamps only on this surface (C6-1): there is deliberately no count formatter here. */
export function formatDateTime(
  formatter: SemanticMemoryFormatter,
  value: string | null
): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return formatter.dateTime(date, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * A label for a raw runtime code, falling back to the raw code itself. An unknown code is
 * rendered verbatim rather than hidden — thin-but-confident rendering is the failure mode this
 * guards against.
 */
export function labelOrRawCode(t: SemanticMemoryTranslator, key: string, rawCode: string): string {
  return t.has(key) ? t(key) : rawCode
}

/** The human name of a source family, or the raw family constant for one this build predates. */
export function sourceFamilyLabel(t: SemanticMemoryTranslator, family: string): string {
  return labelOrRawCode(t, `sourceFamily.${family}`, family)
}

/** The label for an aggregate limitation code, or the raw code for an unknown one. */
export function limitationLabel(t: SemanticMemoryTranslator, code: string): string {
  return labelOrRawCode(t, `limitation.code.${code}`, code)
}
