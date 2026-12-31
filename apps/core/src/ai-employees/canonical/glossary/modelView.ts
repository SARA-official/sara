import { GlossaryMappingError, MODEL_GLOSSARY, MODEL_GLOSSARY_FIELDS, resolveGlossaryTerm } from './registry'
import type { GlossaryGroup } from './registry'

/** Translate a typed reference only, never replace substrings in user/source text. */
export function projectModelReference(reference: string): string {
  const separator = reference.indexOf(':')
  if (separator <= 0 || separator === reference.length - 1) throw new GlossaryMappingError('INVALID_METADATA')
  return `${resolveGlossaryTerm('store', reference.slice(0, separator))}:${reference.slice(separator + 1)}`
}

/** Single DB/legacy-metadata -> model vocabulary boundary. Explicitly selected metadata only.
 * Unknown fields fail visibly rather than being silently dropped. Consumers keep source bodies
 * outside this function. It performs no read, write, disclosure check or permission decision.
 */
export function projectModelMetadata(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const output: Record<string, unknown> = Object.create(null)
  for (const [rawField, rawValue] of Object.entries(input)) {
    const resolved = Object.entries(MODEL_GLOSSARY_FIELDS).find(([key, entry]) =>
      key === rawField || entry.aliases.includes(rawField))
    if (!resolved) throw new GlossaryMappingError('UNKNOWN_FIELD')
    const [key, entry] = resolved
    let value = rawValue
    if (entry.value === 'count') {
      if (value === null && key === 'source_total') { /* explicitly unknown, never zero */ }
      else if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new GlossaryMappingError('INVALID_METADATA')
      }
    } else if (entry.value === 'flag') {
      if (typeof value !== 'boolean') throw new GlossaryMappingError('INVALID_METADATA')
    } else if (entry.value === 'reference') {
      if (typeof value !== 'string') throw new GlossaryMappingError('INVALID_METADATA')
      value = projectModelReference(value)
    } else if (entry.value === 'identity' || entry.value === 'time') {
      if (value === null && entry.value === 'time') { /* no inferred source/content date */ }
      else if (typeof value !== 'string' || value.length === 0) throw new GlossaryMappingError('INVALID_METADATA')
    } else {
      if (typeof value !== 'string' || !Object.hasOwn(MODEL_GLOSSARY, entry.value)) {
        throw new GlossaryMappingError('INVALID_METADATA')
      }
      value = resolveGlossaryTerm(entry.value as GlossaryGroup, value)
    }
    if (Object.hasOwn(output, key) && output[key] !== value) throw new GlossaryMappingError('FIELD_CONFLICT')
    output[key] = value
  }
  if (output.absence_proven === true && (output.coverage !== 'complete' || output.has_more !== false)) {
    throw new GlossaryMappingError('INVALID_METADATA')
  }
  return output
}

/** Rename only registered coverage-count aliases; preserve all other metadata and values. */
export function projectCoverageCounts(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const fields = Object.entries(MODEL_GLOSSARY_FIELDS).filter(([, entry]) => entry.value === 'count')
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [
    fields.find(([, entry]) => entry.aliases.includes(key))?.[0] ?? key, value,
  ]))
}
