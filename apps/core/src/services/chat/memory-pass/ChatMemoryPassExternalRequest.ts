import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import type { ChatMemoryPassRequestBuild } from './ChatMemoryPassRequestBuilder'

export function externalPassRequestTexts(built: ChatMemoryPassRequestBuild, candidateEnvelope: string) {
  const names = ['source_index', 'known_memory', 'decided_by_owner'] as const
  const blocks = Object.fromEntries(names.map(name => {
    const lines = candidateEnvelope.split('\n').filter(line => line.startsWith(`<${name} `))
    if (lines.length !== 1) throw new Error('EXTERNAL_PASS_REQUEST_BLOCK_MISSING')
    return [name, lines[0]!]
  })) as Record<typeof names[number], string>
  let instruction = built.messages.map(message => {
    const content = typeof message.content === 'string' ? message.content : message.content.map(block => {
      if (block.type !== 'text') throw new Error('EXTERNAL_PASS_REQUEST_NON_TEXT')
      return block.text
    }).join('\n')
    return `[${message.role}]\n${content}`
  }).join('\n\n')
  for (const name of names) {
    const lines = instruction.split('\n')
    const matches = lines.filter(line => line.startsWith(`<${name} `))
    if (matches.length !== 1) throw new Error('EXTERNAL_PASS_REQUEST_BLOCK_MISSING')
    instruction = lines.map(line => line.startsWith(`<${name} `) ? `{{${name}}}` : line).join('\n')
  }
  const texts = [instruction, ...names.map(name => blocks[name])]
  const redacted = texts.map(redactSensitiveText)
  return { instruction: redacted[0]!, source_index: redacted[1]!, known_memory: redacted[2]!,
    decided_by_owner: redacted[3]!, redactions: texts.filter((text, i) => text !== redacted[i]).length }
}
