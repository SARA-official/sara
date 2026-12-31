import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { CANONICAL_AGENT_CORE_TOOL_NAMES } from './surfaces/resolver'
import { fixedChatToolSchemas } from '../runtime/toolSchemaProjection'
import { calculateCanonicalAgentValue } from './executor/calculatorTools'

const entry = getCanonicalAgentToolRegistryEntry('calculate')!

describe('calculator through the real model and execution contracts', () => {
  it('is immediately available as a side-effect-free classic with full argument fields', () => {
    expect(CANONICAL_AGENT_CORE_TOOL_NAMES).toContain('calculate')
    expect(entry.scopes).toContain('chat')
    expect(entry.metadata.side_effects).toBe(false)
    expect(entry.definition.inputSchema.properties).toHaveProperty('expression')
    expect(entry.definition.inputSchema.properties).toHaveProperty('start')
    expect(entry.definition.inputSchema.properties).toHaveProperty('end')
  })
  it('enforces conditional input requirements both on the native wire and in the handler contract', () => {
    const validate = new Ajv({ strict: false }).compile(entry.inputSchema)
    for (const [payload, valid] of [
      [{ operation: 'arithmetic', expression: '48372.19 * 17.5%' }, true],
      [{ operation: 'arithmetic' }, false],
      [{ operation: 'date_difference', start: '2026-10-24', end: '2026-10-25' }, true],
      [{ operation: 'date_difference', start: '2026-10-24' }, false],
      [{ operation: 'arithmetic', expression: 123 }, false],
    ] as const) {
      expect(validate(payload), JSON.stringify(payload)).toBe(valid)
      expect(entry.schema.safeParse(payload).success, JSON.stringify(payload)).toBe(valid)
    }
    const parsed = entry.schema.parse({ operation: 'arithmetic', expression: '48372.19 * 17.5%' })
    expect(calculateCanonicalAgentValue(parsed as any).rounded).toBe('8465.13')
  })
  it('keeps domain-specific read requirements on the actual compact native workspace schema', () => {
    const workspace = getCanonicalAgentToolRegistryEntry('workspace_read')!
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(workspace.inputSchema)
    for (const [leaf, allowed] of [
      [{ domain: 'company', answer_contract: 'list', read_mode: 'list', name: 'Linz' }, true],
      [{ domain: 'company', answer_contract: 'list', name: 'Linz' }, false],
      [{ domain: 'company', answer_contract: 'list', read_mode: 'by_email', name: 'Linz' }, false],
      [{ domain: 'email', answer_contract: 'fact' }, true],
    ] as const) expect(validate({ reads: [leaf] }), JSON.stringify(leaf)).toBe(allowed)
  })

  it('delivers the calculator in the fixed provider-native list, without schema loading', () => {
    const tool = fixedChatToolSchemas().find(value => value.name === 'calculate')
    expect(tool).toBeDefined()
    expect(tool?.inputSchema).toEqual(entry.inputSchema)
  })
})
