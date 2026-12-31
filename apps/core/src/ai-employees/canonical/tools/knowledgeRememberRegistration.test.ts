import { describe, expect, it } from 'vitest'
import { fromNativeToolDefinitions } from '../../../ai-runtime/messages/messageConversion'
import { toolSchemaCompiler } from '../../../ai-runtime/tools'
import { fixedChatToolSchemas, withPrivateReadNotes } from '../runtime/toolSchemaProjection'
import { CHAT_MEMORY_PASS_MAIN_INSTRUCTION } from '../sources/chat/prompt'
import { descriptionMap } from './metadata'
import { canonicalAgentToolExecutionSchemas, canonicalAgentToolSchemas } from './schemas'
import { REMEMBER_SENTENCE_INSTRUCTION } from './metadata'

function rememberProviderWire() {
  const compiled = toolSchemaCompiler.compileForDeepSeekChat(
    fromNativeToolDefinitions(withPrivateReadNotes(fixedChatToolSchemas()), 'canonical_agent')
  ) as Array<{ function: { name: string; description: string; parameters: Record<string, any> } }>
  return compiled.find(tool => tool.function.name === 'knowledge_remember')!.function
}

describe('knowledge remember registration and compatibility', () => {
  it('offers the self-contained statement and source hints on the compiled provider wire', () => {
    const { description, parameters } = rememberProviderWire()
    expect(description).toContain('using about for a named third party')
    expect(parameters.properties.statement).toMatchObject({ description: REMEMBER_SENTENCE_INSTRUCTION, maxLength: 2048 })
    expect(parameters.required).toEqual(['statement'])
    expect(parameters.properties.about.description).toContain('including an unfamiliar or alphanumeric proper name')
    expect(parameters.properties.about.description).toContain('even if the contact is unknown or ambiguous')
    expect(parameters.properties).toHaveProperty('preference')
    expect(parameters.properties).toHaveProperty('category')
    expect(parameters.properties).toHaveProperty('label_key')
    expect(parameters.properties.category.description).toContain('constraint')
    expect(parameters.properties.category.description).toContain('decision')
    expect(parameters.properties.label_key.description).toContain('chat.stable_constraint')
    expect(parameters.properties.label_key.description).toContain('chat.confirmed_decision')
    expect(parameters.properties).not.toHaveProperty('kind')
    expect(parameters.properties).not.toHaveProperty('source_start')
  })

  it.each([
    ['source_fact', 'chat.source_fact', 'Die Testfirma hat 15 Mitarbeiter.'],
    ['constraint', 'chat.stable_constraint', 'Wir arbeiten nie sonntags.'],
    ['decision', 'chat.confirmed_decision', 'Das Testprojekt heißt PROJEKT741.'],
  ])('accepts the matching classification pair %s/%s for a quoted owner statement', (category, label_key, statement) => {
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({
      statement, quote: statement, category, label_key,
    }).success).toBe(true)
  })

  it.each([
    ['mismatched pair', { statement: 'Wir arbeiten nie sonntags.', quote: 'Wir arbeiten nie sonntags.',
      category: 'constraint', label_key: 'chat.source_fact' }],
    ['rule classification with a source_fact category', { statement: 'Wir arbeiten nie sonntags.', quote: 'Wir arbeiten nie sonntags.',
      category: 'source_fact', label_key: 'chat.stable_constraint' }],
  ])('rejects %s', (_label, payload) => {
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse(payload).success).toBe(false)
  })

  it('requires category and label_key for a quoted statement without preference and rejects them with preference', () => {
    const quote = 'Wir arbeiten nie sonntags.'
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ statement: quote, quote }).success).toBe(false)
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ statement: quote, quote,
      category: 'constraint' }).success).toBe(false)
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ statement: quote, quote,
      label_key: 'chat.stable_constraint' }).success).toBe(false)
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ statement: quote, quote,
      preference: 'scheduling', category: 'constraint', label_key: 'chat.stable_constraint' }).success).toBe(false)
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ statement: quote, quote,
      preference: 'scheduling' }).success).toBe(true)
  })

  it('refuses a rule or decision classification without an owner quote', () => {
    for (const [category, label_key] of [['constraint', 'chat.stable_constraint'], ['decision', 'chat.confirmed_decision']] as const) {
      expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({
        statement: 'Wir arbeiten nie sonntags.', category, label_key,
      }).success).toBe(false)
    }
  })

  it.each([
    [{ summary: 'A complete statement.', source_quote: 'A quote.', kind: 'fact', assertion_id: 'a1',
      category: 'source_fact', label_key: 'chat.source_fact' },
      { statement: 'A complete statement.', quote: 'A quote.', category: 'source_fact', label_key: 'chat.source_fact' }],
    [{ summary: 'Wir arbeiten nie sonntags.', source_quote: 'Wir arbeiten nie sonntags.', kind: 'fact', assertion_id: 'a1',
      category: 'constraint', label_key: 'chat.stable_constraint' },
      { statement: 'Wir arbeiten nie sonntags.', quote: 'Wir arbeiten nie sonntags.',
        category: 'constraint', label_key: 'chat.stable_constraint' }],
    [{ source_quote: 'A preference.', dimension: 'communication', kind: 'preference', weekly_priority: false },
      { statement: 'A preference.', quote: 'A preference.', preference: 'communication', weekly_priority: false }],
    [{ kind: 'working_note', note: 'A working method.', reason: 'Seen in this run.' },
      { statement: 'A working method.' }],
  ])('normalizes old catalogs only at execution', (input, normalized) => {
    expect(canonicalAgentToolSchemas.knowledge_remember.safeParse(input).success).toBe(false)
    expect(canonicalAgentToolExecutionSchemas.knowledge_remember!.parse(input)).toEqual(normalized)
  })

  it.each(['Herr ZQ7e7e74d6cd T0201', 'ZQ7e7e74d6cd T0201'])(
    'keeps the model-authored source name %s instead of an invented contact ID', name => {
      const quote = `${name} mag Golf.`
      const payload = { statement: quote, quote, about: { kind: 'contact', name },
        category: 'source_fact', label_key: 'chat.source_fact' }
      expect(canonicalAgentToolSchemas.knowledge_remember.parse(payload)).toMatchObject({ about: { kind: 'contact', name } })
      expect(canonicalAgentToolSchemas.knowledge_remember.safeParse({ ...payload, about: { kind: 'contact', name, id: 'guessed' } }).success).toBe(false)
    })
})

describe('durable rule and decision memory contract', () => {
  it('routes explicit durable rules, agreements and decisions through knowledge_remember with the matching pair', () => {
    const description = descriptionMap.knowledge_remember
    expect(description).toContain('An explicit durable rule, agreement or decision of the owner always goes through this tool with the owner')
    expect(description).toContain('the matching pair')
    expect(description).toContain('never answer it with chat_message_create alone')
    expect(description).toContain('category=constraint and label_key=chat.stable_constraint')
    expect(description).toContain('category=decision and label_key=chat.confirmed_decision')
    expect(description).toContain('source_fact and label_key=chat.source_fact')
  })

  it('forbids a remembered/saved claim before the verified write receipt on the reply and remember contracts', () => {
    const description = descriptionMap.knowledge_remember
    for (const text of [description, descriptionMap.chat_message_create, CHAT_MEMORY_PASS_MAIN_INSTRUCTION]) {
      expect(text).toMatch(/canonical_receipt/)
    }
    expect(description).toContain('never claim in its content/details')
    expect(description).toContain("'gemerkt'")
    expect(description).toContain("'gespeichert'")
    expect(description).toContain("'notiert'")
    expect(description).toContain("'remembered'")
    expect(description).toContain("'saved'")
    expect(descriptionMap.chat_message_create).toContain('Never state in content/details that a memory write or remembering succeeded')
    expect(descriptionMap.chat_message_create).toContain('only the server-appended canonical_receipt (or its failure) reports the result')
    expect(descriptionMap.chat_message_create).toContain('An explicit durable rule, agreement or decision still needs its knowledge_remember call in the same batch')
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain('An explicit durable rule, agreement or decision of the owner always requires a knowledge_remember call')
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain('never state in the visible reply')
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain("'gemerkt'")
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain("'gespeichert'")
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain("'notiert'")
    expect(CHAT_MEMORY_PASS_MAIN_INSTRUCTION).toContain('chat_message_create alone does not save it')
  })
})
