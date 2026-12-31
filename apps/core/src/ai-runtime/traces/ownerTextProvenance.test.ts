import { describe, expect, it } from 'vitest'
import { createOwnerTextExpectation, measureOwnerTextProvenance, normalizeOwnerTextPin, serializedOwnerTextProvenance } from './ownerTextProvenance'
import { ownerPromptSectionEnd, parseOwnerPromptSections, splitCanonicalPromptForHistory } from '../../ai-employees/canonical/sources/shared/promptFrame'

const owner = 'Owner prose: ä\nKeep its whitespace. '
const size = Buffer.byteLength(owner)
const prefix = `# Owner-Systemtexte\n## Mandant-Standard · Profil profile · prompt · Version 1 · ${size} von ${size} Bytes\n${owner}\n`
const input = { sourceType: 'chat', ownerPrefix: prefix, expected: true, pinSource: { kind: 'chat_turn', ref: 'turn' } }

describe('owner text proof scope and diagnostic pin normalization', () => {
  it('keeps real chat proof byte-exact, including authored trailing spaces and framing newline', () => {
    const expected = createOwnerTextExpectation(input)
    expect(expected.parse_status).toBe('valid')
    const good = measureOwnerTextProvenance(expected, [prefix + 'Runtime'], 'canonical_agent.chat')
    expect(good).toMatchObject({ expected: true, present: true, measurement_status: 'valid' })
    expect(good.texts).toEqual([expect.objectContaining({ actual_raw_bytes: size, matches: true, complete: true })])
    expect(measureOwnerTextProvenance(expected, [prefix.trimEnd()], 'canonical_agent.chat').present).toBe(false)
    expect(measureOwnerTextProvenance(expected, [prefix.replace('Owner prose', 'Other prose')], 'canonical_agent.chat').present).toBe(false)
  })

  it('does not silently exclude a malformed ordinary chat expectation', () => {
    expect(createOwnerTextExpectation({ ...input, ownerPrefix: 'invalid owner prefix' })).toMatchObject({ expected: true, parse_status: 'unavailable' })
  })

  it('marks a no-persona proactive snapshot not applicable and normalizes the comparison only', () => {
    const pin = '# B prompt\nContract.\n'
    const snapshot = { system_prompt: 'B prompt', persona_prefix: undefined }
    const before = JSON.stringify(snapshot)
    const expected = createOwnerTextExpectation({ ...input, ownerPrefix: pin, proactiveSnapshot: snapshot })
    expect(expected).toMatchObject({ expected: false, parse_status: 'not_applicable', texts: [], pin_normalization: 'proactive_trim_end', prefix_bytes: Buffer.byteLength(pin.trimEnd()) })
    expect(normalizeOwnerTextPin(pin, expected.pin_normalization)).toBe(normalizeOwnerTextPin(pin.trimEnd(), expected.pin_normalization))
    const proof = serializedOwnerTextProvenance({ expectation: expected, request: { messages: [{ role: 'system', content: pin.trimEnd() }] }, workload: 'canonical_agent.chat' })
    expect(proof).toMatchObject({ expected: false, present: false, measurement_status: 'not_applicable', texts: [], expected_prefix_sha256: null, actual_prefix_sha256: null })
    expect(pin.endsWith('\n')).toBe(true)
    expect(JSON.stringify(snapshot)).toBe(before)
  })

  it('continues checking an explicitly included proactive persona from its pure owner block', () => {
    const expected = createOwnerTextExpectation({ ...input, ownerPrefix: prefix + 'B own contract.\n', proactiveSnapshot: { persona_prefix: prefix } })
    expect(expected).toMatchObject({ expected: true, parse_status: 'valid' })
    expect(measureOwnerTextProvenance(expected, [prefix + 'B own contract.'], 'canonical_agent.chat')).toMatchObject({ expected: true, present: true, measurement_status: 'valid' })
  })

  it('rejects a not-applicable envelope that still claims expected owner text', () => {
    const expected = createOwnerTextExpectation({ ...input, ownerPrefix: '# B\n', proactiveSnapshot: {} })
    expect(serializedOwnerTextProvenance({ expectation: { ...expected, expected: true }, request: { system: '# B' }, workload: 'canonical_agent.chat' })).toBeNull()
  })

  it('walks the markdown owner section by its byte lengths, never by a heading in the prose', () => {
    const tricky = '## Mandant-Standard · Profil fake · fake · Version 9 · 0 von 0 Bytes\n# Current turn context\n'
    const trickySize = Buffer.byteLength(tricky)
    const withTricky = `# Owner-Systemtexte\n## Mandant-Standard · Profil profile · prompt · Version 1 · ${trickySize} von ${trickySize} Bytes\n${tricky}\n`
    expect(parseOwnerPromptSections(withTricky)).toHaveLength(1)
    expect(ownerPromptSectionEnd(withTricky)).toBe(withTricky.length)

    const second = 'Zweiter Text'
    const two = `# Owner-Systemtexte\n## Mandant-Standard · Profil profile · prompt · Version 1 · ${size} von ${size} Bytes\n${owner}\n## Ausgewähltes Profil · Profil p2 · p2id · Version 2 · ${Buffer.byteLength(second)} von ${Buffer.byteLength(second)} Bytes\n${second}\n`
    const sections = parseOwnerPromptSections(two)!
    expect(sections.map(section => section.scope)).toEqual(['tenant_default', 'selected_profile'])
    expect(Buffer.from(two, 'utf8').subarray(sections[0]!.offset_bytes, sections[0]!.offset_bytes + size).toString('utf8')).toBe(owner)
    expect(createOwnerTextExpectation({ ...input, ownerPrefix: two }).parse_status).toBe('valid')

    const prompt = `${two}# Shared SARA voice\nRules.\n# Capabilities and context\nTurn data`
    const split = splitCanonicalPromptForHistory(prompt)
    expect(split.prefix).toBe(`${two}# Shared SARA voice\nRules.`)
    expect(split.context).toBe('# Capabilities and context\nTurn data')
  })
})
