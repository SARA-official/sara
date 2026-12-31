import { createHash } from 'node:crypto'
import { parseOwnerPromptSections } from '../../ai-employees/canonical/sources/shared/promptFrame'

type OwnerPromptSpan = {
  scope: string
  profile_id: string
  prompt_id: string
  version: number
  offset: number
  included_bytes: number
  total_bytes: number
  included_md5: string
  raw_md5: string | null
}

export interface OwnerTextExpectation {
  schema: 'sara.owner-text-expectation.v1'
  family: string
  expected: boolean
  pin_source: { kind: string; ref: string | null }
  selected_profile_id: string | null
  prefix_bytes: number
  prefix_sha256: string
  parse_status: 'valid' | 'unavailable' | 'not_applicable'
  pin_normalization?: 'proactive_trim_end'
  texts: OwnerPromptSpan[]
}

const hash = (algorithm: 'md5' | 'sha256', value: Uint8Array) =>
  createHash(algorithm).update(value).digest('hex')

/** Owner prose is opaque: advance by the renderer's exact UTF-8 length, never by a heading in it. */
function ownerPromptSpans(prefix: string): OwnerPromptSpan[] | null {
  if (!prefix) return []
  const sections = parseOwnerPromptSections(prefix)
  if (!sections) return null
  const bytes = Buffer.from(prefix, 'utf8')
  return sections.map(section => {
    const raw = bytes.subarray(section.offset_bytes, section.offset_bytes + section.included_bytes)
    return { scope: section.scope, profile_id: section.profile_id, prompt_id: section.prompt_id,
      version: section.version, offset: section.offset_bytes, included_bytes: section.included_bytes,
      total_bytes: section.total_bytes, included_md5: hash('md5', raw),
      raw_md5: section.included_bytes === section.total_bytes ? hash('md5', raw) : null }
  })
}

/** Match the stable B carrier's existing trimEnd boundary; never change a model-facing string. */
export function normalizeOwnerTextPin(prefix: string, normalization?: 'proactive_trim_end'): string {
  return normalization === 'proactive_trim_end' ? prefix.trimEnd() : prefix
}

/** Hashes/offsets only: the expectation carries no raw owner text into runtime or usage metadata. */
export function createOwnerTextExpectation(input: {
  sourceType: string
  ownerPrefix: string
  expected: boolean
  pinSource: { kind: string; ref: string | null }
  selectedProfileId?: string | null
  proactiveSnapshot?: { persona_prefix?: string } | null
}): OwnerTextExpectation {
  const ownProactivePrompt = Boolean(input.proactiveSnapshot && input.proactiveSnapshot.persona_prefix === undefined)
  const normalization = ownProactivePrompt ? 'proactive_trim_end' as const : undefined
  const prefix = input.proactiveSnapshot?.persona_prefix ?? normalizeOwnerTextPin(input.ownerPrefix, normalization)
  const spans = ownProactivePrompt ? [] : ownerPromptSpans(prefix)
  return { schema: 'sara.owner-text-expectation.v1', family: `canonical_agent.${input.sourceType}`,
    expected: ownProactivePrompt ? false : input.expected, pin_source: input.pinSource,
    selected_profile_id: input.selectedProfileId ?? null,
    prefix_bytes: Buffer.byteLength(prefix), prefix_sha256: hash('sha256', Buffer.from(prefix)),
    ...(normalization ? { pin_normalization: normalization } : {}),
    parse_status: ownProactivePrompt ? 'not_applicable' : spans ? 'valid' : 'unavailable', texts: spans ?? [] }
}

/** The dispatcher supplies only actual serialized system carriers, never user/tool/image content. */
export function measureOwnerTextProvenance(
  expectation: OwnerTextExpectation, systemCarriers: readonly string[], workload: string,
): Record<string, unknown> {
  const system = Buffer.from(normalizeOwnerTextPin(systemCarriers[0] ?? '', expectation.pin_normalization), 'utf8')
  const actualPrefix = system.subarray(0, expectation.prefix_bytes)
  const actualHash = systemCarriers.length ? hash('sha256', actualPrefix) : null
  const prefixMatches = system.length >= expectation.prefix_bytes && actualHash === expectation.prefix_sha256
  const texts = expectation.texts.map(text => {
    const delivered = system.subarray(text.offset, text.offset + text.included_bytes)
    const includedMd5 = delivered.length === text.included_bytes ? hash('md5', delivered) : null
    return { scope: text.scope, profile_id: text.profile_id, prompt_id: text.prompt_id, version: text.version,
      expected_raw_md5: text.raw_md5, expected_raw_bytes: text.total_bytes,
      actual_raw_md5: text.included_bytes === text.total_bytes ? includedMd5 : null,
      actual_raw_bytes: delivered.length, expected_included_md5: text.included_md5,
      actual_included_md5: includedMd5, included_bytes: text.included_bytes,
      complete: text.included_bytes === text.total_bytes,
      matches: prefixMatches && includedMd5 === text.included_md5 }
  })
  return { schema: 'sara.owner-text-provenance.v1', family: expectation.family, workload,
    expected: expectation.expected,
    present: expectation.parse_status === 'valid' && expectation.texts.length > 0 && prefixMatches &&
      texts.every(text => text.matches && text.complete && text.expected_raw_bytes > 0),
    expected_prefix_sha256: expectation.expected ? expectation.prefix_sha256 : null,
    actual_prefix_sha256: expectation.expected ? actualHash : null,
    pin_source: expectation.pin_source, profile_id: expectation.selected_profile_id,
    measurement_status: expectation.parse_status, measurement_stage: 'serialized_system_fields', texts }
}

/** Pure projection of the same system fragments the dispatcher used for physical serialization. */
export function serializedOwnerTextProvenance(input: {
  expectation: unknown
  request: Record<string, unknown>
  rawMessages?: readonly string[]
  systemJson?: string
  workload: string
}): Record<string, unknown> | null {
  try {
    const value = input.expectation as Partial<OwnerTextExpectation> | null
    if (!value || value.schema !== 'sara.owner-text-expectation.v1' ||
        typeof value.expected !== 'boolean' || typeof value.family !== 'string' ||
        !Number.isSafeInteger(value.prefix_bytes) || (value.prefix_bytes ?? -1) < 0 ||
        typeof value.prefix_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.prefix_sha256) ||
        !Array.isArray(value.texts) ||
        !['valid', 'unavailable', 'not_applicable'].includes(String(value.parse_status)) ||
        (value.pin_normalization !== undefined && value.pin_normalization !== 'proactive_trim_end') ||
        (value.parse_status === 'not_applicable' && (value.expected !== false || value.pin_normalization !== 'proactive_trim_end' || value.texts.length !== 0))) return null
    if (value.texts.some(span => !span || typeof span !== 'object' ||
        !['tenant_default', 'selected_profile'].includes(span.scope) ||
        typeof span.profile_id !== 'string' || typeof span.prompt_id !== 'string' ||
        ![span.version, span.offset, span.included_bytes, span.total_bytes].every(n => Number.isSafeInteger(n) && n >= 0) ||
        span.included_bytes > span.total_bytes || span.offset + span.included_bytes > value.prefix_bytes! ||
        typeof span.included_md5 !== 'string' || !/^[a-f0-9]{32}$/.test(span.included_md5) ||
        (span.raw_md5 !== null && (typeof span.raw_md5 !== 'string' || !/^[a-f0-9]{32}$/.test(span.raw_md5))))) return null
    const text = (content: unknown): string | null => {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return null
      const parts = content.filter(part => part && typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' && typeof (part as { text?: unknown }).text === 'string')
      return parts.length ? parts.map(part => (part as { text: string }).text).join('') : null
    }
    const carriers: string[] = []
    const systemKey = input.request.system !== undefined ? 'system'
      : input.request.instructions !== undefined ? 'instructions' : null
    if (systemKey) {
      const content = text(input.systemJson !== undefined ? JSON.parse(input.systemJson) : input.request[systemKey])
      if (content !== null) carriers.push(content)
    } else {
      const messages = Array.isArray(input.request.messages) ? input.request.messages
        : Array.isArray(input.request.input) ? input.request.input : null
      if (!messages) return null
      for (const [index, message] of messages.entries()) {
        if (!message || typeof message !== 'object' || !['system', 'developer'].includes(String(message.role))) continue
        // Other roles may contain large image/source bytes; do not parse or inspect them.
        const actual = input.rawMessages?.[index] !== undefined ? JSON.parse(input.rawMessages[index]!) : message
        if (!actual || typeof actual !== 'object' || !['system', 'developer'].includes(String(actual.role))) continue
        const content = text(actual.content)
        if (content !== null) carriers.push(content)
      }
    }
    return measureOwnerTextProvenance(value as OwnerTextExpectation, carriers, input.workload)
  } catch {
    // Diagnostic failure never blocks egress or falsely claims that owner text was absent.
    return null
  }
}
