import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CHAT_TOOL_DISPLAY_KEY_BY_NAME, DISPLAY_KEYS } from '@sara/contracts'
import { describeChatToolActivity } from '../../../services/ChatRuntimeToolDisplay'
import { shouldInjectExpectedResultUpdatedAt, shouldInjectExpectedTaskUpdatedAt } from '../runtime/occ'
import { isMutatingTool } from '../runtime/loopToolSupport'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { artifactCreateSchema, compileProviderSafeJsonSchema, exposedToolSchemas } from './schemas'

const uuidA = '11111111-1111-4111-8111-111111111111'
const CHART = { type: 'chart', title: 'Chart', vega_lite_spec: { mark: 'bar' } }

/**
 * The catalogue the backend addresses. The two locale files are read rather than trusted: a tool
 * whose display key has no copy renders its own key name to the user, and no type catches that.
 */
const CHAT_CATALOGUE = join(__dirname, '../../../../../../apps/web/messages')

function toolCopy(locale: 'en' | 'de', displayKey: string): unknown {
  const catalogue = JSON.parse(
    readFileSync(join(CHAT_CATALOGUE, locale, 'chat.json'), 'utf8')
  ) as Record<string, unknown>
  /* The key is fully qualified against the `chat` namespace, which is the file itself. */
  const path = displayKey.replace(/^chat\./, '').split('.')
  return path.reduce<unknown>(
    (node, segment) =>
      node && typeof node === 'object' && !Array.isArray(node)
        ? (node as Record<string, unknown>)[segment]
        : undefined,
    catalogue
  )
}

describe('artifact_create model schema', () => {
  it('accepts a chart whose typed source is the Vega-Lite specification object', () => {
    const parsed = artifactCreateSchema.safeParse({
      type: 'chart',
      title: 'Pipeline value by month',
      summary: 'Monthly pipeline value as a bar chart.',
      vega_lite_spec: { mark: 'bar', encoding: {} },
      outputs: ['svg', 'png'],
    })

    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({ type: 'chart', vega_lite_spec: { mark: 'bar' } })
  })

  it('accepts a diagram whose typed source is Mermaid text', () => {
    const parsed = artifactCreateSchema.safeParse({
      type: 'diagram',
      title: 'Order flow',
      mermaid: 'flowchart TD; A-->B;',
    })

    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({ type: 'diagram', mermaid: 'flowchart TD; A-->B;' })
  })

  it.each([
    ['document', 'document.v1'],
    ['presentation', 'presentation.v1'],
    ['page', 'page.v1'],
  ] as const)('registers %s with its own %s specification object', (type, schemaName) => {
    const parsed = artifactCreateSchema.safeParse({
      type,
      title: `One ${type}`,
      schema: schemaName,
      spec: { blocks: [] },
    })

    expect(parsed.success).toBe(true)
    expect(parsed.data).toMatchObject({ type, schema: schemaName })
  })

  it('refuses a typed source that belongs to a different type', () => {
    expect(artifactCreateSchema.safeParse({ type: 'chart', title: 'T', mermaid: 'x' }).success).toBe(
      false
    )
    expect(
      artifactCreateSchema.safeParse({ type: 'diagram', title: 'T', vega_lite_spec: { mark: 'bar' } })
        .success
    ).toBe(false)
    expect(
      artifactCreateSchema.safeParse({
        type: 'document',
        title: 'T',
        schema: 'presentation.v1',
        spec: {},
      }).success
    ).toBe(false)
    expect(
      artifactCreateSchema.safeParse({ type: 'page', title: 'T', schema: 'page.v1' }).success
    ).toBe(false)
  })

  it('refuses an untyped content bucket and a source that is not the declared shape', () => {
    expect(
      artifactCreateSchema.safeParse({
        type: 'chart',
        title: 'Chart',
        content: 'a bar chart about pipeline value',
      }).success
    ).toBe(false)
    expect(artifactCreateSchema.safeParse({ ...CHART, vega_lite_spec: 'spec' }).success).toBe(false)
    expect(
      artifactCreateSchema.safeParse({ type: 'chart', title: 'Chart' }).success
    ).toBe(false)
  })

  it.each([
    { tenant_id: uuidA },
    { owner_user_id: uuidA },
    { agent_session_run_id: uuidA },
    { idempotency_key: 'caller-chosen' },
  ])('keeps identity out of the payload: %s is refused', (spoofedField) => {
    // ppw-103 §3 — the model has no mandate over tenant, owner, causality, or idempotency, and
    // `.strict()` is what turns a copied one into a visible correction instead of an override.
    expect(
      artifactCreateSchema.safeParse({ ...CHART, ...spoofedField }).success,
      JSON.stringify(spoofedField)
    ).toBe(false)
  })

  it('bounds the request to the closed format vocabulary and the DDL title length', () => {
    expect(artifactCreateSchema.safeParse({ ...CHART, outputs: ['gif'] }).success).toBe(false)
    expect(artifactCreateSchema.safeParse({ ...CHART, outputs: [] }).success).toBe(false)
    expect(artifactCreateSchema.safeParse({ ...CHART, title: 'C'.repeat(501) }).success).toBe(false)
    expect(artifactCreateSchema.safeParse({ ...CHART, type: 'slide' }).success).toBe(false)
    expect(artifactCreateSchema.safeParse({ title: 'Chart', vega_lite_spec: {} }).success).toBe(false)
  })

  it('compiles to a provider manifest that still names every branch member', () => {
    // The union is flattened into one object by `mergeUnionSchemas`; this is the guard that keeps
    // the flattening honest. With the typed members nested under one shared `source` key the first
    const compiled = compileProviderSafeJsonSchema(artifactCreateSchema)
    const properties = compiled.properties as Record<string, unknown>
    const typeProperty = properties.type as Record<string, unknown>

    expect(Object.keys(properties).sort()).toEqual(
      ['mermaid', 'outputs', 'schema', 'spec', 'summary', 'title', 'type', 'vega_lite_spec'].sort()
    )
    expect(typeProperty.type).toBe('string')
    expect((typeProperty.enum as string[]).sort()).toEqual(
      ['chart', 'diagram', 'document', 'page', 'presentation'].sort()
    )
    expect(compiled.required).toEqual(expect.arrayContaining(['type', 'title']))
    expect(compiled.additionalProperties).toBe(false)
  })
})

describe('artifact_create registration', () => {
  it('exposes one canonical native write to Chat and Task, never an alias', () => {
    const entry = getCanonicalAgentToolRegistryEntry('artifact_create')

    expect(entry.scopes).toEqual(['chat', 'task'])
    expect(exposedToolSchemas.artifact_create).toBe(artifactCreateSchema)
    // One authoritative route: the direct handler. An intent entry would flip `handlerKind` to
    // `coreengine_intent` and re-open the double-writer path ppw-101 source map §11.1 rejects.
    expect(entry.coreEngineIntent).toBeUndefined()
    expect(entry.handlerKind).toBe('canonical_agent_native')
    expect(entry.aliases).toEqual([])
    expect(entry.metadata.side_effects).toBe(true)
  })

  it('carries no OCC field but is still counted as a mutation', () => {
    // The artifact revision is immutable (ppw-102 identity §2): there is no row version to anchor,
    // so no `expected_*` timestamp may be injected — and the write is still a side effect, named
    // explicitly in `MUTATING_TOOL_PREFIXES` rather than caught by a prefix.
    expect(shouldInjectExpectedTaskUpdatedAt('artifact_create')).toBe(false)
    expect(shouldInjectExpectedResultUpdatedAt('artifact_create')).toBe(false)
    expect(isMutatingTool('artifact_create')).toBe(true)
  })

  it('names the write for the timeline and carries the copy in both locales', () => {
    const displayKey = CHAT_TOOL_DISPLAY_KEY_BY_NAME.artifact_create

    expect(displayKey).toBe('chat.tools.artifactCreate')
    expect(DISPLAY_KEYS).toContain(displayKey)
    expect(describeChatToolActivity('artifact_create')).toEqual({
      label: 'Creating artifact',
      detail: null,
      progressKey: null,
      displayKey,
    })
    expect(typeof toolCopy('en', displayKey)).toBe('string')
    expect(typeof toolCopy('de', displayKey)).toBe('string')
  })
})

