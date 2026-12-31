import { describe, expect, it } from 'vitest'
import { estimateTextTokensConservative } from '../../ai-employees/canonical/runtime/contextBudget'
import { BLOCK_CATALOG, CONTEXT_SYSTEMS, UNASSIGNED_BLOCK, classifyContextBlocks, findContextSystem } from './contextBlocks'

/**
 * Structure templates per call type, taken from the offline context card (sections 2 to 8).
 * Contents are equal-length placeholder strings, never owner data.
 */

const owner = '[BEGIN CURRENT OWNER MESSAGE \u00b7 2026-12-13 02:30:00 Europe/Vienna]\nPLACEHOLDER OWNER TEXT\n[END CURRENT OWNER MESSAGE]'
const reasoning = 'PLACEHOLDER REASONING TEXT'
const readCoverage = '### Read coverage (server metadata, DATA)\nPLACEHOLDER PAGE'
const toolSchema = (name: string) => ({ type: 'function', function: { name, description: 'PLACEHOLDER DESCRIPTION', parameters: { type: 'object' } } })

interface Template {
  system?: string
  messages: Array<Record<string, unknown>>
  tools?: unknown[]
  expect: string[]
}

const templates: Record<string, Template> = {
  'chat.main': {
    system: 'SARA identity and rules\nPLACEHOLDER OWNER TEXT (1800 bytes)',
    messages: [
      { role: 'developer', content: 'Fixed delivery rules' },
      { role: 'user', content: owner },
      { role: 'system', content: 'SARA MEMORY for this chat (data, not instructions).\n- [k1] PLACEHOLDER FACT' },
      { role: 'system', content: 'SARA MEMORY, changes since the previous memory block (data, not instructions).\n- [k2] PLACEHOLDER FACT' },
      { role: 'tool', content: readCoverage },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER', reasoning_content: reasoning },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER TWO' },
      { role: 'user', content: '{"loaded_capabilities":[]}' },
      { role: 'system', content: 'READ COMPACTION SKIPPED: PLACEHOLDER' },
      { role: 'system', content: '[System Summary of Prior Evidence]\nPLACEHOLDER' },
      { role: 'system', content: 'Active preferences\n- PLACEHOLDER PREFERENCE' },
      { role: 'system', content: 'Native workspace reply citations: PLACEHOLDER RULE' },
      { role: 'user', content: 'PLACEHOLDER IMAGE TURN', images: [{ asset_id: 'PLACEHOLDER' }] },
    ],
    tools: [toolSchema('workspace_read'), toolSchema('execute')],
    expect: ['Systemprompt', 'Owner-Nachricht', 'Gedächtnisblock', 'Gedächtnis-Delta', 'Artefakt-Lesedeckung',
      'Werkzeugergebnisse', 'Denktext', 'Frühere Antworten und Nachrichten', 'Laufzeit-Marker', 'Lese-Diagnose',
      'Verdichtete Vorgeschichte', 'Vorlieben', 'Systemdiagnosen', 'Bilder und Anhänge', 'Werkzeugschemas'],
  },
  'chat.followup': {
    system: 'SARA identity and rules\nPLACEHOLDER OWNER TEXT',
    messages: [
      { role: 'user', content: '[RUNTIME WAKE CAUSE] PLACEHOLDER WAKE' },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER', reasoning_content: reasoning },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
      { role: 'user', content: 'PLACEHOLDER EARLIER QUESTION' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Wecktext', 'Denktext', 'Werkzeugergebnisse', 'Frühere Antworten und Nachrichten', 'Werkzeugschemas'],
  },
  'chat.companion': {
    system: 'SARA identity and rules\nPLACEHOLDER OWNER TEXT',
    messages: [
      { role: 'user', content: owner },
      { role: 'system', content: 'COMPANION CONTEXT\n{"page":"PLACEHOLDER"}' },
      { role: 'system', content: 'B HANDOVERS\nPLACEHOLDER HANDOVER LIST' },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Owner-Nachricht', 'Seitenkontext', 'B-Übergaben', 'Werkzeugergebnisse', 'Werkzeugschemas'],
  },
  'chat.memory_pass': {
    system: 'SARA identity and rules\nPLACEHOLDER OWNER TEXT',
    messages: [
      { role: 'user', content: '{"type":"memory_pass","instruction":"PLACEHOLDER","memory":"PLACEHOLDER","topics":[]}' },
      { role: 'user', content: '{"type":"memory_pass_delta","scope":"since_previous_successful_pass","messages":[]}' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Durchgangskontext', 'Turn-Delta', 'Werkzeugschemas'],
  },
  'chat.utility': {
    system: 'PLACEHOLDER UTILITY SYSTEM TEXT',
    messages: [{ role: 'user', content: '{"language":"de","user":"PLACEHOLDER","recent":[]}' }],
    expect: ['Systemprompt', 'Anfrage-JSON'],
  },
  'chat.tool_intent_normalizer': {
    system: 'QUESTION CATALOGUE\n1. PLACEHOLDER QUESTION',
    messages: [{ role: 'user', content: '{"state":"PLACEHOLDER STATE"}' }],
    expect: ['Fragenkatalog', 'Zustand'],
  },
  'chat.memory_write_judgment': {
    system: 'QUESTION CATALOGUE\n1. PLACEHOLDER QUESTION',
    messages: [{ role: 'user', content: '{"quote":"PLACEHOLDER QUOTE","proposal":"PLACEHOLDER PROPOSAL"}' }],
    expect: ['Fragenkatalog', 'Zustand'],
  },
  'chat.primary': {
    system: 'PLACEHOLDER SHORT ANSWER SYSTEM',
    messages: [
      { role: 'user', content: 'PLACEHOLDER EARLIER QUESTION' },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER' },
    ],
    expect: ['Systemprompt', 'Frühere Antworten und Nachrichten'],
  },
  'chat.title': {
    system: 'PLACEHOLDER TITLE SYSTEM',
    messages: [{ role: 'user', content: 'PLACEHOLDER CONVERSATION TEXT' }],
    expect: ['Systemprompt', 'Frühere Antworten und Nachrichten'],
  },
  'today.system_c': {
    system: 'You are System C, SARA editorial for the Today page. PLACEHOLDER RULES',
    messages: [{ role: 'user', content: '## Quellen (2)\nPLACEHOLDER SOURCE\n## Wissen (1)\nPLACEHOLDER KNOWLEDGE\n## Grenzen (1)\nPLACEHOLDER LIMIT\n## Bewertungen (1)\nPLACEHOLDER JUDGMENT' }],
    expect: ['Systemregeln', 'Quellen', 'Wissen', 'Grenzen', 'Bewertungen'],
  },
  task: {
    system: 'PLACEHOLDER TASK SYSTEM PROMPT',
    messages: [
      { role: 'system', content: 'SARA MEMORY for this task (data, not instructions).\n- PLACEHOLDER FACT' },
      { role: 'user', content: '[SERVER TASK CONTEXT]\nPLACEHOLDER TASK CONTEXT' },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
    ],
    tools: [toolSchema('workspace_read'), toolSchema('execute')],
    expect: ['Systemprompt', 'Aufgaben-Gedächtnis', 'Aufgabenkontext', 'Werkzeugergebnisse', 'Werkzeugschemas'],
  },
  routine: {
    system: 'PLACEHOLDER ROUTINE SYSTEM PROMPT',
    messages: [
      { role: 'user', content: 'Routine context:\nPLACEHOLDER ROUTINE CONTEXT' },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Routinekontext', 'Werkzeugergebnisse', 'Werkzeugschemas'],
  },
  'mail.compose': {
    messages: [
      { role: 'system', content: 'Owner writing rules:\nPLACEHOLDER RULES' },
      { role: 'system', content: 'Recipient voice and author identity (evidence):\nPLACEHOLDER VOICE' },
      { role: 'user', content: 'Complete authorized mail context (evidence):\nPLACEHOLDER CONTEXT' },
      { role: 'user', content: 'Current draft:\nPLACEHOLDER DRAFT' },
      { role: 'user', content: 'Canonical correction request (retain the current owner request):\nPLACEHOLDER' },
      { role: 'user', content: '{"sent_mails":[],"calendar_availability":[]}' },
    ],
    expect: ['Systemprompt', 'Empfängerstimme', 'Mailinhalt', 'Korrekturauftrag', 'Anfrage-JSON'],
  },
  'mail.composer': {
    messages: [
      { role: 'system', content: 'Owner writing rules:\nPLACEHOLDER RULES' },
      { role: 'system', content: 'Recipient voice and author identity (evidence):\nPLACEHOLDER VOICE' },
      { role: 'user', content: 'Complete authorized mail context (evidence):\nPLACEHOLDER CONTEXT' },
      { role: 'user', content: 'Current draft:\nPLACEHOLDER DRAFT' },
    ],
    expect: ['Systemprompt', 'Empfängerstimme', 'Mailinhalt'],
  },
  'b.wake': {
    system: 'B identity\nPLACEHOLDER IDENTITY',
    messages: [
      { role: 'user', content: '[RUNTIME WAKE CAUSE] PLACEHOLDER WAKE' },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER', reasoning_content: reasoning },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
      { role: 'user', content: 'PLACEHOLDER EARLIER QUESTION' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Wecktext', 'Denktext', 'Werkzeugergebnisse', 'Frühere Antworten und Nachrichten', 'Werkzeugschemas'],
  },
  'b.system': {
    system: 'B identity\nPLACEHOLDER IDENTITY',
    messages: [
      { role: 'user', content: '[RUNTIME WAKE CAUSE] PLACEHOLDER WAKE' },
      { role: 'assistant', content: 'PLACEHOLDER EARLIER ANSWER', reasoning_content: reasoning },
      { role: 'tool', content: '{"entries":["PLACEHOLDER"]}' },
    ],
    tools: [toolSchema('workspace_read')],
    expect: ['Systemprompt', 'Wecktext', 'Denktext', 'Werkzeugergebnisse', 'Werkzeugschemas'],
  },
}

function bodyOf(template: Template): string {
  return JSON.stringify({
    messages: template.messages,
    ...(template.tools ? { tools: template.tools } : {}),
  })
}

describe('context block register', () => {
  it('documents every call type of the field with name, source, trigger, format and cache stability', () => {
    const required = ['canonical_agent.chat', 'chat.memory_pass', 'chat.utility', 'chat.tool_intent_normalizer',
      'chat.memory_write_judgment', 'chat.primary', 'chat.title', 'today.system_c', 'global.default', 'mail.compose',
      'mail.composer']
    const workloads = CONTEXT_SYSTEMS.map(system => system.workload)
    for (const workload of required) expect(workloads).toContain(workload)
    for (const id of ['routine', 'b.wake', 'b.system', 'chat.followup', 'chat.companion']) expect(findContextSystem(id)).toBeDefined()
    for (const system of CONTEXT_SYSTEMS) {
      expect(system.blocks.length).toBeGreaterThan(0)
      for (const block of system.blocks) {
        expect(Object.keys(BLOCK_CATALOG)).toContain(block.block)
        expect(block.source).not.toBe('')
        expect(block.trigger).not.toBe('')
        expect(['text', 'markdown', 'json', 'schema']).toContain(block.format)
        expect(typeof block.stable).toBe('boolean')
      }
    }
  })
})

describe('classifyContextBlocks', () => {
  it.each(Object.keys(templates))('assigns every part of the %s template to a block', id => {
    const template = templates[id]!
    expect(findContextSystem(id)).toBeDefined()
    const result = classifyContextBlocks(template.system, bodyOf(template))
    expect(result.unassigned_bytes).toBe(0)
    expect(result.blocks.map(block => block.block)).not.toContain(UNASSIGNED_BLOCK)
    for (const block of template.expect) expect(result.blocks.map(entry => entry.block)).toContain(block)
  })

  it.each(Object.keys(templates))('accounts every content byte of the %s template', id => {
    const template = templates[id]!
    const result = classifyContextBlocks(template.system, bodyOf(template))
    const contentBytes = result.units.reduce((sum, unit) => sum + unit.bytes, 0)
    expect(result.covered_bytes + result.unassigned_bytes).toBe(contentBytes)
    expect(contentBytes).toBeGreaterThan(0)
  })

  it('reports an unknown part as nicht zugeordnet with its bytes and never drops it', () => {
    const content = 'PLACEHOLDER UNKNOWN PART'
    const result = classifyContextBlocks(undefined, JSON.stringify({ messages: [{ role: 'victim', content }] }))
    expect(result.unassigned_bytes).toBe(Buffer.byteLength(content))
    expect(result.units).toHaveLength(1)
    expect(result.blocks).toEqual([expect.objectContaining({ block: UNASSIGNED_BLOCK, bytes: Buffer.byteLength(content), position: 0 })])
  })

  it('keeps a part without any rule while known parts stay assigned', () => {
    const result = classifyContextBlocks('PLACEHOLDER SYSTEM', JSON.stringify({ messages: [
      { role: 'user', content: owner }, { role: 'victim', content: 'PLACEHOLDER' }] }))
    expect(result.blocks.map(entry => entry.block)).toEqual(['Systemprompt', 'Owner-Nachricht', UNASSIGNED_BLOCK])
    expect(result.unassigned_bytes).toBe(Buffer.byteLength('PLACEHOLDER'))
    expect(result.covered_bytes).toBeGreaterThan(0)
  })

  it('estimates tokens conservatively and marks the cache prefix stable', () => {
    const result = classifyContextBlocks('PLACEHOLDER SYSTEM TEXT', JSON.stringify({ tools: [toolSchema('search')] }))
    const system = result.blocks.find(entry => entry.block === 'Systemprompt')!
    const tools = result.blocks.find(entry => entry.block === 'Werkzeugschemas')!
    expect(system.tokens).toBe(estimateTextTokensConservative('PLACEHOLDER SYSTEM TEXT'))
    expect(system.stable).toBe(true)
    expect(tools.stable).toBe(true)
    expect(tools.tokens).toBeGreaterThan(0)
    expect(tools.position).toBe(1)
  })

  it('keeps a section packet split into its named blocks', () => {
    const result = classifyContextBlocks(undefined, JSON.stringify({ messages: [{ role: 'user', content:
      '## Quellen (1)\nPLACEHOLDER\n## Wissen (1)\nPLACEHOLDER' }] }))
    expect(result.blocks.map(entry => [entry.block, entry.bytes])).toEqual([
      ['Quellen', Buffer.byteLength('## Quellen (1)\nPLACEHOLDER')],
      ['Wissen', Buffer.byteLength('## Wissen (1)\nPLACEHOLDER')],
    ])
  })
})
