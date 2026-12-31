import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { fromNativeToolDefinitions } from '../../../ai-runtime/messages/messageConversion'
import { toolSchemaCompiler } from '../../../ai-runtime/tools'
import { fixedChatToolSchemas, withPrivateReadNotes } from '../runtime/toolSchemaProjection'
import { canonicalAgentToolSchemas } from './schemas'

const COMPANY_ID = '6603ec63-43ae-4f03-8ac0-84241d7ebf00'

function taskProviderWire() {
  const compiled = toolSchemaCompiler.compileForDeepSeekChat(
    fromNativeToolDefinitions(withPrivateReadNotes(fixedChatToolSchemas()), 'canonical_agent')
  ) as Array<{ type: string; function: { name: string; description: string; parameters: Record<string, any> } }>
  return compiled.find(tool => tool.function.name === 'task_create')!.function
}

describe('1.74 task company instructions on the actual fixed provider wire', () => {
  it('keeps company lookup and exact ID instructions in the delivered first sentence', () => {
    const wire = taskProviderWire()
    expect(wire.description).toContain('ONLY AFTER resolving its named subject or counterparty with workspace_read')
    expect(wire.description).toContain('task title inside quotes is part of the request')
    expect(wire.description).toContain('read both company and contact lists using only the actual entity name')
    expect(wire.description).toContain('pass its exact company_id or contact_id')
    expect(wire.parameters.properties.company_id.description).toContain('short name appears inside the quoted task title')
    expect(wire.parameters.properties.contact_id.description).toContain('check both company and contact lists')
    expect(wire.parameters.properties.company_id.description).toContain('workspace_read')
    expect(wire.parameters.properties.company_id.description).toContain('UUID')
  })

  it('delivers ambiguity handling instead of asking the server to guess from a task title', () => {
    const wire = taskProviderWire()
    expect(wire.description).toContain('if several plausible matches remain, ask which one instead of creating an unlinked task')
    expect(wire.parameters.properties.company_id.description).toContain('ask which one instead of creating an unlinked task')
    expect(wire.parameters.required).not.toContain('company_id')
  })

  it('keeps task framing out of the model-authored name filter, including after an empty lookup', () => {
    const wire = taskProviderWire()
    expect(wire.description).toContain('not the full task title or its surrounding labels, ticket numbers, scheduling times or action words')
    expect(wire.description).toContain('preserve numbers that belong to the entity name')
    expect(wire.description).toContain('recheck that its name filter did not include title framing')
    expect(wire.parameters.properties.company_id.description).toContain('correct any accidental title framing')
    expect(wire.parameters.properties.contact_id.description).toContain('entity name alone')
  })

  it('accepts a model-authored exact company ID for a NORPRO-style task without losing it in compilation', () => {
    const wire = taskProviderWire()
    const payload = { title: 'TEST 1.74 0240 NORPRO nachfassen', company_id: COMPANY_ID }
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(wire.parameters)
    expect(validate(payload)).toBe(true)
    expect(canonicalAgentToolSchemas.task_create.parse(payload)).toMatchObject({ company_id: COMPANY_ID })
    expect(validate({ title: 'Uncontained task' })).toBe(true)
    expect(wire.parameters.properties.company_id.format).toBe('uuid')
    expect(canonicalAgentToolSchemas.task_create.safeParse({ title: payload.title, company_id: 'NORPRO' }).success).toBe(false)
  })
})
