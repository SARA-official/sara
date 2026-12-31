// What the model wrote for artifact_create, in the shape its reader checks. No service, no database.
import type { ArtifactCreatePayload } from '../schemas'

const isSourceObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Remove only recognized string aliases. Invalid types/unknown fields still reach strict parsing. */
function takeAuthoredText(source: Record<string, unknown>, fields: readonly string[]): string[] {
  return fields.flatMap(field => {
    if (typeof source[field] !== 'string') return []
    const text = source[field] as string
    delete source[field]
    return [text]
  })
}

function normalizePageSection(section: unknown): unknown {
  if (typeof section === 'string') return { kind: 'text', text: section }
  if (!isSourceObject(section)) return section
  const normalized = { ...section }
  const headings = takeAuthoredText(normalized, ['title', 'heading'])
  const body = takeAuthoredText(normalized, ['text', 'markdown', 'caption'])
  if (normalized.kind === undefined && !Object.hasOwn(normalized, 'artifact_ref') &&
      !Object.hasOwn(normalized, 'revision_ref') && (headings.length || body.length)) normalized.kind = 'text'
  if (headings.length || body.length) {
    // Do not replace an invalid canonical text value with an alias, or discard any authored prose.
    if (Object.hasOwn(normalized, 'text')) return section
    normalized.text = [...headings.map(text => `# ${text}`), ...body].join('\n\n')
  }
  return normalized
}

function normalizeDocumentSection(section: unknown): unknown[] {
  if (typeof section === 'string') return [{ block: 'paragraph', text: section }]
  if (!isSourceObject(section)) return [section]
  const normalized = { ...section }
  // Known document authoring aliases use the same strict canonical parser below. Conflicting
  // aliases and invalid types remain visible to validation rather than replacing authored data.
  if (typeof normalized.kind === 'string' &&
      ['heading', 'paragraph', 'table', 'list', 'figure'].includes(normalized.kind) &&
      (normalized.block === undefined || normalized.block === normalized.kind)) {
    normalized.block = normalized.kind
    delete normalized.kind
  }
  if (normalized.block === 'table' && !Object.hasOwn(normalized, 'columns') &&
      Array.isArray(normalized.headers)) {
    normalized.columns = normalized.headers
    delete normalized.headers
  }
  if (normalized.block === 'list' && !Object.hasOwn(normalized, 'ordered')) {
    normalized.ordered = false
  }
  const headings = takeAuthoredText(normalized, ['title', 'heading'])
  // Figure caption is already canonical; preserve it beside its exact reference pair.
  const additionalText = takeAuthoredText(normalized,
    normalized.block === 'figure' ? ['markdown'] : ['markdown', 'caption'])
  if (normalized.block === 'heading') {
    const text = takeAuthoredText(normalized, ['text'])
    if (Object.hasOwn(normalized, 'text')) return [section]
    return [{ ...normalized,
      ...(Object.hasOwn(normalized, 'level') || (!headings.length && !additionalText.length) ? {} : { level: 2 }),
      text: [...headings, ...text, ...additionalText].join('\n\n') }]
  }
  const prefix = headings.map(text => ({ block: 'heading', level: 2, text }))
  if (normalized.block === undefined || normalized.block === 'paragraph') {
    if (!Object.hasOwn(normalized, 'text') && additionalText.length) normalized.text = additionalText.shift()
    if (Object.keys(normalized).length === 0 && prefix.length) return prefix
    normalized.block = 'paragraph'
  }
  // Keep paragraph text/inline mark offsets unchanged. Prose alongside a structural block becomes
  // adjacent paragraphs rather than changing a table/list/figure or its access/version fields.
  if (normalized.block !== 'paragraph' && typeof normalized.text === 'string') {
    additionalText.unshift(normalized.text)
    delete normalized.text
  }
  return [...prefix, normalized, ...additionalText.map(text => ({ block: 'paragraph', text }))]
}

/**
 * Maps each model-authored branch to the source shape consumed by its governed reader.
 *
 * Charts and diagrams retain their dedicated top-level members; documents and presentations keep
 * the `<type>.v1` tag beside `spec`. A Page is the flat PageSpec because PageService and the private
 * viewer validate and consume the same `page.v1` object.
 */
export function artifactCreateSource(payload: ArtifactCreatePayload): Record<string, unknown> {
  switch (payload.type) {
    case 'chart':
      return payload.chart_data ? { chart_data: payload.chart_data } : { vega_lite_spec: payload.vega_lite_spec }
    case 'diagram':
      return { mermaid: payload.mermaid }
    case 'document': {
      const spec: Record<string, unknown> = { title: payload.title, ...payload.spec }
      if (!Object.hasOwn(spec, 'blocks') && Array.isArray(spec.sections)) {
        spec.blocks = spec.sections.flatMap(normalizeDocumentSection)
        delete spec.sections
      } else if (Array.isArray(spec.blocks)) {
        spec.blocks = spec.blocks.flatMap(normalizeDocumentSection)
      }
      return { schema: payload.schema, spec }
    }
    case 'presentation':
      return { schema: payload.schema, spec: { title: payload.title, ...payload.spec } }
    case 'page':
      return {
        title: payload.title,
        template: 'custom',
        ...payload.spec,
        ...(Array.isArray(payload.spec.sections)
          ? { sections: payload.spec.sections.map(normalizePageSection) } : {}),
        schema: Object.hasOwn(payload.spec, 'schema') ? payload.spec.schema : payload.schema,
      }
  }
}
