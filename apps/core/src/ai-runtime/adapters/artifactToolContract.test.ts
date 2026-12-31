import { describe, expect, it } from 'vitest'
import { getCanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import {
  artifactCreateSchema,
  canonicalAgentToolSchemas,
} from '../../ai-employees/canonical/tools/schemas'
import { parseDocumentSpec } from '../../artifacts/render/documentSpec'
import { parsePresentationSpec } from '../../artifacts/render/presentationSpec'
import { fromCanonicalAgentTools } from '../messages/messageConversion'
import { ToolSchemaCompiler } from '../tools/ToolSchemaCompiler'

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}

describe('artifact_create provider-visible source contracts', () => {
  const entry = getCanonicalAgentToolRegistryEntry('artifact_create')
  const tools = fromCanonicalAgentTools([entry.definition])
  const compiler = new ToolSchemaCompiler()
  const descriptors = [
    ['OpenAI Chat', record(record(compiler.compileForOpenAIChat(tools)[0]).function)],
    ['OpenAI Responses', record(compiler.compileForOpenAIResponses(tools)[0])],
    ['DeepSeek Chat', record(record(compiler.compileForDeepSeekChat(tools)[0]).function)],
    ['Anthropic Messages', record(compiler.compileForAnthropicMessages(tools)[0])],
    ['Zai Chat', record(record(compiler.compileForZaiChat(tools)[0]).function)],
  ] as const

  it.each(descriptors)(
    'publishes both closed source shapes and valid examples to %s',
    (_, descriptor) => {
      const description = descriptor.description as string
      expect(description).toContain('flat blocks array')
      expect(description).toContain('never sections or nested content')
      expect(description).toContain('both the outer schema argument and spec.schema')

      // Parse the JSON actually transmitted in the provider descriptor, so guidance and examples
      // cannot pass by merely existing in a helper that the model never receives.
      const documentExample = JSON.parse(
        description
          .split('Valid document call example: ')[1]
          .split(' Valid presentation call example: ')[0]
      )
      const presentationExample = JSON.parse(
        description.split('Valid presentation call example: ')[1]
      )
      expect(artifactCreateSchema.safeParse(documentExample).success).toBe(true)
      expect(artifactCreateSchema.safeParse(presentationExample).success).toBe(true)
      expect(parseDocumentSpec(documentExample.spec).blocks.map((block) => block.block)).toEqual([
        'heading',
        'paragraph',
        'table',
        'list',
        'figure',
      ])
      expect(
        parsePresentationSpec(presentationExample.spec).slides.map((slide) => slide.layout)
      ).toEqual(['title', 'bullets', 'figure', 'split', 'table', 'metrics'])
      const table = parsePresentationSpec(presentationExample.spec).slides.find(
        (slide) => slide.layout === 'table'
      )
      expect(table?.headers).toHaveLength(2)
      expect(table?.rows).toEqual([['Ready', '3']])
      expect(description).toContain('rows (0..8')
      expect(description).toContain('split data across explicit further source slides')
      expect(description).toContain(
        'metrics (1..4 {label:string,value:string} cards in source order'
      )
      expect(description).toContain(
        'Metrics uses literal label/value text, never numeric conversion'
      )
      const metrics = parsePresentationSpec(presentationExample.spec).slides.find(
        (slide) => slide.layout === 'metrics'
      )
      expect(metrics?.metrics).toEqual([
        { label: 'Revenue', value: '1.234,50 €' },
        { label: 'Open issues', value: '0' },
      ])

      const schema = descriptor.parameters ?? descriptor.input_schema
      expect(schema).toEqual(entry.inputSchema)
      // Guidance stays in text; provider schemas keep the existing compiler's supported shape.
      const serializedSchema = JSON.stringify(schema)
      for (const keyword of ['$ref', '$defs', 'anyOf', 'oneOf', 'allOf', 'discriminator']) {
        expect(serializedSchema).not.toContain(`"${keyword}":`)
      }
    }
  )
})

describe('task_result artifact_ref provider-visible handoff', () => {
  const entry = getCanonicalAgentToolRegistryEntry('task_result_create')
  const tools = fromCanonicalAgentTools([entry.definition])
  const compiler = new ToolSchemaCompiler()
  const descriptors = [
    ['OpenAI Chat', record(record(compiler.compileForOpenAIChat(tools)[0]).function)],
    ['OpenAI Responses', record(compiler.compileForOpenAIResponses(tools)[0])],
    ['DeepSeek Chat', record(record(compiler.compileForDeepSeekChat(tools)[0]).function)],
    ['Anthropic Messages', record(compiler.compileForAnthropicMessages(tools)[0])],
    ['Zai Chat', record(record(compiler.compileForZaiChat(tools)[0]).function)],
  ] as const

  it.each(descriptors)('exposes the exact artifact handoff to %s', (_, descriptor) => {
    const description = descriptor.description as string
    const schema = descriptor.parameters ?? descriptor.input_schema
    const properties = record(record(schema).properties)
    const resultType = record(properties.result_type)
    const contentJson = record(properties.content_json)

    expect(description).toContain('task-artifact-ref.v1')
    expect(description).toContain('artifact_create')
    expect(description).toContain('revision_ref')
    expect(description).toContain('required_outputs')
    expect(resultType.enum).toContain('artifact_ref')
    expect(contentJson.description).toContain('exact revision UUID')
    expect(
      canonicalAgentToolSchemas.task_result_create.safeParse({
        task_id: '11111111-1111-4111-8111-111111111111',
        result_type: 'artifact_ref',
        title: 'Provider-visible deliverable',
        content_json: {
          schema: 'task-artifact-ref.v1',
          artifact_ref: 'art_abcdefghjkmnpqrstuvwxy',
          revision_ref: '11111111-1111-4111-8111-111111111111',
          required_outputs: ['png'],
        },
      }).success
    ).toBe(true)

    const serializedSchema = JSON.stringify(schema)
    for (const keyword of ['$ref', '$defs', 'anyOf', 'oneOf', 'allOf', 'discriminator']) {
      expect(serializedSchema).not.toContain(`"${keyword}":`)
    }
  })
})
