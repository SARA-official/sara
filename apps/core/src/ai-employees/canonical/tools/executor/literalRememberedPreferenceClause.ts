const REMEMBER_COMMAND_PREFIX = 'Merk dir:'

export function literalRememberedPreferenceClause(sourceQuote: string): string | null {
  const leadingWhitespace = sourceQuote.length - sourceQuote.trimStart().length
  if (!sourceQuote.slice(leadingWhitespace).startsWith(REMEMBER_COMMAND_PREFIX)) {
    return sourceQuote
  }
  const clause = sourceQuote
    .slice(leadingWhitespace + REMEMBER_COMMAND_PREFIX.length)
    .trim()
  return clause || null
}
