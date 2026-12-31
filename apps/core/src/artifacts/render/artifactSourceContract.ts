/** Shared authoring guidance for provider tools and canonical validation diagnostics. */
export const DOCUMENT_BLOCK_REQUIRED_FIELDS = {
  heading: 'block, level (1|2|3), text',
  paragraph: 'block, text (optional marks)',
  table: 'block, columns (string[]), rows (string[][]; each row matches columns.length)',
  list: 'block, items (string[]), ordered (boolean)',
  figure: 'block, artifact_ref, revision_ref, format (svg|png; optional caption)',
} as const

export const DOCUMENT_BLOCK_CONTRACT =
  'document.v1: flat blocks array, never sections/nested content; literal "block" discriminator: ' +
  Object.entries(DOCUMENT_BLOCK_REQUIRED_FIELDS)
    .map(([block, fields]) => `${block} {${fields}}`)
    .join('; ') +
  '. No extra block fields. Text/caption:string; heading/paragraph text nonempty; lists nonempty. Optional paragraph marks:{type:bold|italic|code|link,start:integer,end:integer,href?:string}; nonoverlapping in-text ranges, 0 <= start < end; href required only for links, http(s)/mailto only.'

export const PRESENTATION_SLIDE_REQUIRED_FIELDS = {
  title: 'layout, title (body optional; bullets/figure forbidden)',
  bullets: 'layout, title, bullets (nonempty string[]; figure forbidden)',
  figure: 'layout, title, figure {artifact_ref, revision_ref, format} (bullets forbidden)',
  split: 'layout, title and body and/or bullets (figure forbidden)',
  table:
    'layout, title, headers (1..6 nonempty strings, max 120 characters each), rows (0..8 string[] rows; each row matches headers.length; cells max 300 characters, empty allowed; body/bullets/figure forbidden)',
  metrics:
    'layout, title, metrics (1..4 {label:string,value:string} cards in source order; both strings nonempty, max 300 characters each; literal values including units/formatting; no extra card keys; body/bullets/figure/headers/rows forbidden)',
} as const

export const PRESENTATION_SLIDE_CONTRACT =
  'presentation.v1 uses slides in array order with exactly these literal layout values: ' +
  Object.entries(PRESENTATION_SLIDE_REQUIRED_FIELDS)
    .map(([layout, fields]) => `${layout} {${fields}}`)
    .join('; ') +
  '. Titles/body/bullets: nonempty strings (body optional). Every layout accepts optional notes:string(0..12000 characters, empty allowed), retained in source/PPTX speaker notes; absent from normal slide content/PDF; viewing requires explicit notes view. Tables: headers, never document columns; headers/rows forbidden elsewhere; header-only rows:[]. Metrics: literal label/value text, never numeric conversion; forbidden elsewhere. Beyond 8 rows/4 cards or readable fit, split data across explicit further source slides; never slice/drop/autopaginate/shrink. Figures: svg|png. No extra slide fields/invented layouts.'

const exampleFigure = {
  artifact_ref: 'art_aaaaaaaaaaaaaaaaaaaaaa',
  revision_ref: '11111111-1111-4111-8111-111111111111',
  format: 'svg',
}

export const DOCUMENT_CREATE_EXAMPLE = {
  type: 'document',
  title: 'Report',
  schema: 'document.v1',
  spec: {
    schema: 'document.v1',
    title: 'Report',
    blocks: [
      { block: 'heading', level: 1, text: 'Results' },
      { block: 'paragraph', text: 'Ready.' },
      { block: 'table', columns: ['Status'], rows: [['Ready']] },
      { block: 'list', items: ['Review'], ordered: false },
      { block: 'figure', ...exampleFigure, caption: 'Results chart' },
    ],
  },
}

export const PRESENTATION_CREATE_EXAMPLE = {
  type: 'presentation',
  title: 'Results',
  schema: 'presentation.v1',
  spec: {
    schema: 'presentation.v1',
    title: 'Results',
    slides: [
      {
        layout: 'title',
        title: 'Results',
        body: 'Overview',
        notes: 'Introduce the results.\nPause for questions.',
      },
      { layout: 'bullets', title: 'Status', bullets: ['Ready'] },
      { layout: 'figure', title: 'Chart', figure: exampleFigure },
      { layout: 'split', title: 'Next', body: 'Today', bullets: ['Review'] },
      {
        layout: 'table',
        title: 'Results data',
        headers: ['Status', 'Count'],
        rows: [['Ready', '3']],
      },
      {
        layout: 'metrics',
        title: 'Key figures',
        metrics: [
          { label: 'Revenue', value: '1.234,50 €' },
          { label: 'Open issues', value: '0' },
        ],
      },
    ],
  },
}

/**
 * The document/presentation authoring contract as ONE builder, so a caller that has measured the
 * template a deck will be gated against can hand the model those numbers inside the same contract
 * instead of beside it.
 *
 * `capacity` is the paragraph `presentationFitRepair.capacityInstruction` produces — the very text
 * the "Audio → Präsentation" outline request already carries — measured on the resolved template.
 * Omitting it (or passing `null`) returns exactly the text this module has always exported, byte
 * for byte: `ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT` below IS that call, and the static tool
 * description assembled from it in `ai-employees/canonical/tools/metadata.ts` is unchanged.
 *
 * The capacity paragraph sits directly after `PRESENTATION_SLIDE_CONTRACT`, because it qualifies
 * that contract's own "split data across explicit further source slides" rule with the numbers that
 * say when a split is required, and before the call examples so the examples stay last.
 */
export function buildArtifactDocumentPresentationContract(capacity?: string | null, includeExamples = true): string {
  return [
    'Document/presentation: outer schema=spec.schema, same version.',
    'A document spec requires schema:"document.v1", title:string, blocks:array. Optional fields: locale (default de), template (default report), template_version (positive integer, default 1), margins {top_mm,right_mm,bottom_mm,left_mm} (integers 5..100, default 16). No other spec fields.',
    DOCUMENT_BLOCK_CONTRACT,
    'A presentation spec requires schema:"presentation.v1" and slides (1..60). Optional fields: title; template (key of a presentation template of the workspace, for example business, minutes or pitch; default business) and template_version (positive integer, only together with template; default the template\'s current version). Set template only when the person names one. No other spec fields.',
    PRESENTATION_SLIDE_CONTRACT,
    ...(capacity ? [capacity] : []),
    'Figures reference an existing artifact_ref (art_ public id) and exact revision_ref (UUID), never latest. Replace the example figure references with a returned artifact/revision pair.',
    ...(includeExamples ? [
      `Valid document call example: ${JSON.stringify(DOCUMENT_CREATE_EXAMPLE)}`,
      `Valid presentation call example: ${JSON.stringify(PRESENTATION_CREATE_EXAMPLE)}`,
    ] : []),
  ].join(' ')
}

export const ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT = buildArtifactDocumentPresentationContract()
