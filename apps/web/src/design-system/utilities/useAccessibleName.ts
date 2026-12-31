export type AccessibleNameResolver = (key: string) => string | null | undefined

export interface UseAccessibleNameOptions {
  label?: string | null
  ariaLabel?: string | null
  translationKey?: string | null
  resolvedTranslation?: string | null
  resolveTranslation?: AccessibleNameResolver
  context?: string
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized || undefined
}

/**
 * Resolves an accessible name without coupling the design system to a message catalogue.
 * Callers may pass an already-resolved translation or inject their namespace resolver.
 */
export function useAccessibleName({
  label,
  ariaLabel,
  translationKey,
  resolvedTranslation,
  resolveTranslation,
  context = 'icon-only control',
}: UseAccessibleNameOptions): string | undefined {
  const explicitName = nonEmpty(label) ?? nonEmpty(ariaLabel)
  if (explicitName) return explicitName

  const translatedName =
    nonEmpty(resolvedTranslation) ??
    (translationKey && resolveTranslation
      ? nonEmpty(resolveTranslation(translationKey))
      : undefined)
  if (translatedName) return translatedName

  if (process.env.NODE_ENV !== 'production') {
    console.warn(`[useAccessibleName] Missing accessible name for ${context}.`)
  }
  return undefined
}
