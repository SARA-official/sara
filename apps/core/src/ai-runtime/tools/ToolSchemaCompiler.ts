import type { SaraToolDefinition } from './canonicalTool'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return isRecord(schema) ? schema : { type: 'object', properties: {} }
}

function schemaProperties(schema: Record<string, unknown>): Record<string, unknown> {
  return isRecord(schema.properties) ? schema.properties : {}
}

function requiredFields(schema: Record<string, unknown>): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : []
}

function describeShape(schema: Record<string, unknown>): string {
  const properties = schemaProperties(schema)
  const required = new Set(requiredFields(schema))
  return [...new Set([...Object.keys(properties), ...required])].map((name) => {
    const property = properties[name]
    const field = isRecord(property) && Object.hasOwn(property, 'const')
      ? `${name}=${JSON.stringify(property.const)}`
      : name
    return required.has(name) ? field : `${field} (optional)`
  }).join(', ')
}

function compileAnthropicTool(tool: SaraToolDefinition) {
  const schema = cleanSchema(tool.input_schema)
  const { anyOf, oneOf, allOf, ...root } = schema
  if (![anyOf, oneOf, allOf].some(Array.isArray)) {
    return { name: tool.name, description: tool.description, input_schema: schema }
  }

  // The provider requires a flat object at the root. The executor still validates
  // against the original schema, including the branch-specific constraints.
  const branches = [anyOf, oneOf, allOf].flatMap((group) =>
    Array.isArray(group) ? group.filter(isRecord) : []
  )
  const propertyChoices = new Map<string, Map<string, unknown>>()
  for (const branch of branches) {
    for (const [name, property] of Object.entries(schemaProperties(branch))) {
      const choices = propertyChoices.get(name) ?? new Map<string, unknown>()
      choices.set(JSON.stringify(property), property)
      propertyChoices.set(name, choices)
    }
  }
  const properties = { ...schemaProperties(root), ...Object.fromEntries(
    [...propertyChoices].map(([name, choices]) => {
      const alternatives = [...choices.values()]
      return [name, alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives }]
    })
  ) }
  const commonRequired = requiredFields(branches[0] ?? {}).filter((key) =>
    branches.every((branch) => requiredFields(branch).includes(key))
  )
  const required = [...new Set([...requiredFields(root), ...commonRequired])]
  const variants = branches.map((branch) => {
    if (isRecord(branch.if) && isRecord(branch.then)) {
      return `when ${describeShape(branch.if)}, supply ${describeShape(branch.then)}`
    }
    return describeShape(branch) || '(no fields)'
  })

  return {
    name: tool.name,
    description: `${tool.description}\nInput variants: ${variants.join('; ')}.`,
    input_schema: { ...root, type: 'object', properties, required, additionalProperties: false },
  }
}

export class ToolSchemaCompiler {
  // A server-owned invocation binding to the conversation's already-compiled wire block.
  // Weak keys retain nothing after the existing adapter invocation releases its definitions.
  private readonly frozen = new WeakMap<SaraToolDefinition[], unknown[]>()

  bindFrozenTools(tools: SaraToolDefinition[], serialized: string): void {
    const compiled: unknown = JSON.parse(serialized)
    if (!Array.isArray(compiled)) throw new Error('CHAT_FROZEN_TOOLS_INVALID')
    this.frozen.set(tools, compiled)
  }

  private frozenTools(tools: SaraToolDefinition[], format: 'chat' | 'responses' | 'anthropic'): unknown[] | undefined {
    const frozen = this.frozen.get(tools)
    if (!frozen) return
    const compatible = frozen.every((tool: any) => format === 'chat'
      ? tool?.type === 'function' && typeof tool.function?.name === 'string'
      : format === 'responses' ? tool?.type === 'function' && typeof tool.name === 'string' && !tool.function
        : typeof tool?.name === 'string' && tool.input_schema && !tool.function)
    if (!compatible) throw new Error('CHAT_FROZEN_TOOLS_PROTOCOL_INCOMPATIBLE')
    return frozen
  }

  compileForOpenAIChat(tools: SaraToolDefinition[]): unknown[] {
    const frozen = this.frozenTools(tools, 'chat')
    if (frozen) return frozen
    return tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: cleanSchema(tool.input_schema),
      },
    }))
  }

  compileForOpenAIResponses(tools: SaraToolDefinition[]): unknown[] {
    const frozen = this.frozenTools(tools, 'responses')
    if (frozen) return frozen
    return tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: cleanSchema(tool.input_schema),
    }))
  }

  compileForDeepSeekChat(tools: SaraToolDefinition[]): unknown[] {
    return this.compileForOpenAIChat(tools)
  }

  compileForAnthropicMessages(tools: SaraToolDefinition[]): unknown[] {
    const frozen = this.frozenTools(tools, 'anthropic')
    if (frozen) return frozen
    return tools.map(compileAnthropicTool)
  }

  compileForZaiChat(tools: SaraToolDefinition[]): unknown[] {
    return this.compileForOpenAIChat(tools)
  }
}

export const toolSchemaCompiler = new ToolSchemaCompiler()
