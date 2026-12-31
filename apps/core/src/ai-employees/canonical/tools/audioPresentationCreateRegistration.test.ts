import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeChatToolActivity } from '../../../services/ChatRuntimeToolDisplay'
import { ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT } from '../../../artifacts/render/artifactSourceContract'
import {
  shouldInjectExpectedResultUpdatedAt,
  shouldInjectExpectedTaskUpdatedAt,
} from '../runtime/occ'
import { isMutatingTool } from '../runtime/loopToolSupport'
import { descriptionMap } from './metadata'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import {
  audioPresentationCreateSchema,
  compileProviderSafeJsonSchema,
  exposedToolSchemas,
  presentationCreateSchema,
} from './schemas'

const ASSET = '11111111-1111-4111-8111-111111111111'
const MESSAGES = join(__dirname, '../../../../../../apps/web/messages')
const DISPLAY_KEYS_SOURCE = join(
  __dirname,
  '../../../../../../packages/contracts/src/display-keys.ts'
)

function toolCopy(locale: 'en' | 'de', key: string): unknown {
  const catalogue = JSON.parse(readFileSync(join(MESSAGES, locale, 'chat.json'), 'utf8')) as {
    tools: Record<string, unknown>
  }
  return catalogue.tools[key]
}

describe('audio_presentation_create model schema', () => {
  it('needs only the recording; template, title, language and focus are optional', () => {
    expect(audioPresentationCreateSchema.safeParse({ asset_id: ASSET }).success).toBe(true)
    const full = audioPresentationCreateSchema.safeParse({
      asset_id: ASSET,
      template: 'minutes',
      title: 'Jour fixe KW 41',
      language: 'en',
      focus: 'Decisions and tasks',
    })
    expect(full.success).toBe(true)
    expect(audioPresentationCreateSchema.safeParse({}).success).toBe(false)
    expect(audioPresentationCreateSchema.safeParse({ asset_id: 'recording.mp3' }).success).toBe(
      false
    )
  })

  it.each([
    { tenant_id: ASSET },
    { user_id: ASSET },
    { owner_user_id: ASSET },
    { conversation_id: ASSET },
    { task_id: ASSET },
    { origin: { kind: 'chat' } },
    { outputs: ['pdf'] },
    { job_id: ASSET },
    { source: { kind: 'text', text: 'unexpected extra source' } },
  ])('refuses %j: identity, destination and outputs are not arguments', (spoofed) => {
    expect(audioPresentationCreateSchema.safeParse({ asset_id: ASSET, ...spoofed }).success).toBe(
      false
    )
  })

  it('bounds the text fields to what the job accepts', () => {
    const parse = (extra: Record<string, unknown>) =>
      audioPresentationCreateSchema.safeParse({ asset_id: ASSET, ...extra }).success
    expect(parse({ title: 'T'.repeat(300) })).toBe(true)
    expect(parse({ title: 'T'.repeat(301) })).toBe(false)
    expect(parse({ focus: 'F'.repeat(4001) })).toBe(false)
    expect(parse({ template: '' })).toBe(false)
  })

  it('compiles to one flat provider object', () => {
    const compiled = compileProviderSafeJsonSchema(audioPresentationCreateSchema)
    expect(Object.keys(compiled.properties as Record<string, unknown>).sort()).toEqual(
      ['asset_id', 'focus', 'language', 'requested_content_slide_count', 'template', 'title', 'transcript'].sort()
    )
    expect(compiled.required).toEqual(['asset_id'])
    expect(compiled.additionalProperties).toBe(false)
    const serialized = JSON.stringify(compiled)
    for (const construct of ['"$ref"', '"$defs"', '"anyOf"', '"oneOf"', '"allOf"']) {
      expect(serialized).not.toContain(construct)
    }
  })
})

describe('presentation_create source contract', () => {
  it('accepts the canonical file or complete pasted-text source shape without a kind discriminator', () => {
    expect(presentationCreateSchema.safeParse({ source: { asset_id: ASSET } }).success).toBe(true)
    expect(
      presentationCreateSchema.safeParse({ source: { text: 'Complete source text.' } }).success
    ).toBe(true)
    expect(
      presentationCreateSchema.safeParse({
        source: { text: 'Complete source text.', name: 'Summary of two documents' },
      }).success
    ).toBe(true)
    expect(
      ['', 'Model label.pdf', 'Long'.repeat(51)].every((name) =>
        presentationCreateSchema.safeParse({ source: { asset_id: ASSET, name } }).success
      )
    ).toBe(true)
    expect(
      presentationCreateSchema.safeParse({ source: { kind: 'text', text: 'Source.' } }).success
    ).toBe(false)
    expect(
      presentationCreateSchema.safeParse({ source: { asset_id: ASSET, text: 'Source.' } }).success
    ).toBe(false)
  })
})

describe('audio_presentation_create registration', () => {
  it('exposes one canonical native tool to Chat and Task, never an alias or an intent', () => {
    const entry = getCanonicalAgentToolRegistryEntry('audio_presentation_create')
    expect(entry.scopes).toEqual(['chat', 'task'])
    expect(exposedToolSchemas.audio_presentation_create).toBe(audioPresentationCreateSchema)
    expect(entry.coreEngineIntent).toBeUndefined()
    expect(entry.handlerKind).toBe('canonical_agent_native')
    expect(entry.aliases).toEqual([])
    expect(entry.metadata.side_effects).toBe(true)
  })

  it('is counted as a mutation and carries no OCC field', () => {
    expect(isMutatingTool('audio_presentation_create')).toBe(true)
    expect(shouldInjectExpectedTaskUpdatedAt('audio_presentation_create')).toBe(false)
    expect(shouldInjectExpectedResultUpdatedAt('audio_presentation_create')).toBe(false)
  })

  it('tells the model that it only starts a job', () => {
    const description = descriptionMap.audio_presentation_create
    expect(description).toContain('Starts a background job')
    expect(description).toContain('does NOT return the finished presentation')
    expect(description).toContain('never say it is finished')
    expect(description).toContain('how far is it?')
  })

  it('names the tool on the timeline, with copy in both locales and a display key', () => {
    expect(describeChatToolActivity('audio_presentation_create')).toMatchObject({
      label: 'Starting presentation from recording',
    })
    // Read from the source of this branch: `@sara/contracts` can resolve to another checkout.
    expect(readFileSync(DISPLAY_KEYS_SOURCE, 'utf8')).toContain(
      "audio_presentation_create: 'chat.tools.audioPresentationCreate'"
    )
    expect(typeof toolCopy('en', 'audioPresentationCreate')).toBe('string')
    expect(typeof toolCopy('de', 'audioPresentationCreate')).toBe('string')
  })
})

describe('presentation_create source-aware registration', () => {
  it('exposes one canonical Chat and Task tool with asset_id or complete text source', () => {
    const entry = getCanonicalAgentToolRegistryEntry('presentation_create')
    expect(entry.scopes).toEqual(['chat', 'task'])
    expect(exposedToolSchemas.presentation_create).toBe(presentationCreateSchema)
    expect(entry.coreEngineIntent).toBeUndefined()
    expect(entry.handlerKind).toBe('canonical_agent_native')
    expect(entry.aliases).toEqual([])
    expect(isMutatingTool('presentation_create')).toBe(true)

    expect(
      presentationCreateSchema.safeParse({
        source: { asset_id: ASSET },
      }).success
    ).toBe(true)
    expect(
      presentationCreateSchema.safeParse({
        source: { text: 'Complete pasted source.' },
      }).success
    ).toBe(true)
    expect(presentationCreateSchema.safeParse({ title: 'No source' }).success).toBe(false)
    expect(
      presentationCreateSchema.safeParse({
        source: { text: 'x'.repeat(200_001) },
      }).success
    ).toBe(true)
  })
})

describe('artifact_create presentation contract', () => {
  it('tells the model that a presentation spec may name a template', () => {
    expect(ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT).toContain(
      'template (key of a presentation template'
    )
    expect(ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT).toContain('template_version')
    // The example stays the last element: a contract test parses the description's tail as JSON.
    const tail = ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT.split(
      ' Valid presentation call example: '
    )[1]!
    expect(() => JSON.parse(tail)).not.toThrow()
  })
})
