import type { ArtifactType } from './types'
import { projectArtifactSourceJson } from './service'
import { sql, type RawBuilder } from 'kysely'
import { documentSpecSchema } from './render/documentSpec'
import { presentationSpecSchema } from './render/presentationSpec'
import {
  normalizeExtractedText,
  type AssetTextExtractionResult,
  type AssetTextExtractionSegment,
} from '../services/assetTextExtraction'

/** Search literal authored fields, never source-envelope keys, template handles or metadata.
 * This is the same source authority used by the reader, including files not yet backfilled. */
export function artifactSourceTextSearchPredicate(manifest: RawBuilder<unknown>, text: string): RawBuilder<boolean> {
  const authored = sql`CASE WHEN jsonb_typeof(${manifest}->'spec') = 'object'
    THEN ${manifest}->'spec' ELSE ${manifest} END`
  const paths = ['$.title', '$.slides[*].title', '$.slides[*].body', '$.slides[*].bullets[*]',
    '$.slides[*].headers[*]', '$.slides[*].rows[*][*]', '$.slides[*].metrics[*].label',
    '$.slides[*].metrics[*].value', '$.slides[*].notes', '$.slides[*].native.fields.*[*]',
    '$.blocks[*].text', '$.blocks[*].items[*]', '$.blocks[*].columns[*]', '$.blocks[*].rows[*][*]', '$.blocks[*].caption']
  const fields = sql.join(paths.map(path => sql`SELECT value FROM jsonb_path_query(${authored}, ${path}::jsonpath) value`), sql` UNION ALL `)
  return sql<boolean>`EXISTS (SELECT 1 FROM (${fields}) authored_field
    WHERE jsonb_typeof(authored_field.value) IN ('string', 'number')
      AND strpos(lower(authored_field.value #>> '{}'), lower(${text.trim()})) > 0)`
}

/** Authored source text, never a JSON dump of the source envelope or its render metadata. */
export function extractArtifactSourceText(
  artifactType: ArtifactType,
  sourceManifest: unknown,
  title: string
): AssetTextExtractionResult | null {
  if (sourceManifest === null || typeof sourceManifest !== 'object' || Array.isArray(sourceManifest)) return null
  const manifest = projectArtifactSourceJson(sourceManifest as Record<string, unknown>)
  // Use the renderer/reader projection: digest-bound operational coverage is not authored
  // content. Wrapped and historic flat manifests describe the same source.
  const authored = manifest.spec && typeof manifest.spec === 'object' && !Array.isArray(manifest.spec)
    ? { schema: manifest.schema, ...manifest.spec as Record<string, unknown> }
    : manifest
  const segments: AssetTextExtractionSegment[] = []
  let text = ''
  let visualContentUnread = false
  let pageCount: number | null = null
  const append = (value: string, kind: string, pageNumber: number | null = null) => {
    if (!value.length) return
    if (text.length) text += '\n\n'
    const start = text.length
    text += value
    segments.push({ kind, text: value, charStart: start, charEnd: text.length, pageNumber })
  }
  if (artifactType === 'presentation') {
    const parsed = presentationSpecSchema.safeParse(authored)
    if (!parsed.success) return null
    const spec = parsed.data
    append(spec.title ?? title, 'document_title')
    pageCount = spec.slides.length
    spec.slides.forEach((slide, index) => {
      const lines = [`Folie ${index + 1}: ${slide.title}`]
      if (slide.native) {
        // Native placeholder keys are technical shape identifiers. Only their literal authored
        // values are content; use the field order retained by the sealed manifest.
        for (const value of Object.values(slide.native.fields)) {
          lines.push(...(Array.isArray(value) ? value : [value]))
        }
        // Template artwork is not represented by placeholder values.
        visualContentUnread = true
      } else {
        if (slide.body !== undefined) lines.push(slide.body)
        if (slide.bullets) lines.push(...slide.bullets)
        if (slide.headers) lines.push(slide.headers.join('\t'))
        if (slide.rows) lines.push(...slide.rows.map(row => row.join('\t')))
        if (slide.metrics) lines.push(...slide.metrics.map(metric => `${metric.label}: ${metric.value}`))
        if (slide.figure) visualContentUnread = true
      }
      if (slide.notes) lines.push(`Sprechernotizen (Quelltext):\n${slide.notes}`)
      append(lines.join('\n'), 'slide', index + 1)
    })
  } else if (artifactType === 'document') {
    const parsed = documentSpecSchema.safeParse(authored)
    if (!parsed.success) return null
    append(parsed.data.title, 'document_title')
    for (const block of parsed.data.blocks) {
      switch (block.block) {
        case 'heading':
        case 'paragraph':
          append(block.text, block.block)
          break
        case 'list':
          append(block.items.join('\n'), 'list')
          break
        case 'table':
          append([block.columns.join('\t'), ...block.rows.map(row => row.join('\t'))].join('\n'), 'table')
          break
        case 'figure':
          if (block.caption) append(block.caption, 'figure_caption')
          visualContentUnread = true
          break
      }
    }
  } else return null
  if (!text.length) return null
  const normalizedText = normalizeExtractedText(text, Number.POSITIVE_INFINITY)
  const warnings = visualContentUnread
    ? ['Der verfasste Text ist vollständig vorhanden; Text in Abbildungen oder im Folienhintergrund wurde noch nicht ausgelesen.']
    : []
  return {
    text,
    normalizedText,
    // The V1 enum has no generated source. Provenance names the actual source rather than
    // pretending that these bytes came from a PDF/PPTX extractor.
    source: 'unknown',
    status: 'completed',
    qualityState: 'usable',
    charCount: text.length,
    normalizedCharCount: normalizedText.length,
    pageCount,
    confidence: null,
    warnings,
    errors: [],
    metadata: {
      provenance: 'artifact_revision.source_manifest',
      extraction_algorithm: 'artifact_source_text.v1',
      coverage_status: visualContentUnread ? 'partial' : 'complete_for_request',
      coverage_scope: 'authored_source_text',
      authored_text_complete: true,
      visual_content_unread: visualContentUnread,
      output_truncated: false,
      warnings,
    },
    segments,
  }
}
