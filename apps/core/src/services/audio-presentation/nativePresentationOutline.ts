import type { PresentationSlide, PresentationSpec } from '../../artifacts/render/presentationSpec'
import { PRESENTATION_MAX_BODY_CHARS } from '../../artifacts/render/presentationSpec'
import {
  validateNativePptxDeck, splitNativePptxOverflow,
  type NativePresentationCatalogue, type NativePresentationSlide,
} from '../../artifacts/templates/nativePptxCatalogue'
import type { OutlineModelAnswer, OutlineModelPort } from './audioPresentationOutline'

export function compactNativeCatalogue(catalogue: NativePresentationCatalogue): string {
  return JSON.stringify(catalogue.layouts.filter((layout) => layout.enabled).map((layout) => ({
    id: layout.id, name: layout.name, kind: layout.kind, purpose: layout.purpose,
    fields: layout.fields.filter((field) => !field.off_slide).map((field) => ({
      field: field.field, type: field.type, kind: field.kind, font_pt: field.font_pt,
      chars_per_line: field.chars_per_line, max_lines: field.max_lines,
      max_chars: field.max_chars, numbered: field.numbered, bulleted: field.bulleted,
      line_height_pt: field.line_height_pt, para_space_before_pt: field.para_space_before_pt,
      usable_height_pt: field.usable_height_pt,
    })),
  })))
}

export function nativeOutlineSystem(count?: number): string {
  return [
    'Build a presentation using ONLY enabled layouts and the real fields in <layout_catalogue>. Select layouts by their id, fields by field key. Never invent a field, shape, image, table or layout. Layout/field IDs identify placeholders and never belong in visible text.',
    'Return ONE JSON object {"title":"...","slides":[{"layout":"catalogue layout id","fields":{"0":"heading","13":["paragraph","paragraph"]},"notes":"speaker notes","sources":["S1"],"covers":["D1"]}],"condensed_content":[]}. Text fields hold strings; list fields hold arrays of plain strings. Populate every on-slide catalogue field. Use source references and extracted fact IDs only in sources/covers. Put methodological remarks and omissions in speaker notes or condensed_content, never on slides.',
    'Write compact JSON without indentation, Markdown fences or commentary so the complete object fits in the provider response. Speaker notes retain distinct supporting details; do not repeat on-slide text or copy source quotations or source IDs into notes. Verified source quotations are added automatically from sources. Do not omit facts to save output tokens; disclose every wording reduction or omission in condensed_content.',
    'Keep factual names, figures, dates, owners, qualifiers and all source topics. Never invent facts or addresses. Speaker notes on every slide. Use a cover layout only as the first slide when available. Do not add section/divider/picture layouts absent from the catalogue.',
    'Capacity is mandatory: title/body text must fit chars_per_line, max_lines and usable_height_pt at the template font size. No shrinking or clipping. Use the most suitable full-width or column layout. Keep each title intact; never split a heading phrase across slides. For a longer title choose an enabled layout whose title placeholder fits it completely. When body content cannot fit, split it into consecutive continuation slides preserving all content. Every continuation repeats the full title and carries only the remaining body text or bullets. Never copy an already presented body paragraph or bullet onto another slide.',
    count === undefined ? 'Choose as many content slides as necessary for full source coverage; a cover is excluded from the content-slide count.'
      : `The user requested ${count} content slides plus an opening cover. The cover is excluded. If capacity forces more slides, preserve content with continuations and disclose the count deviation.`,
  ].join('\n')
}

/** Mirrors exist solely for the existing grounding/count contracts; native writer reads fields. */
export function mirrorNativeSlide(catalogue: NativePresentationCatalogue, raw: Record<string, any>): PresentationSlide {
  const native = raw.native ?? { layout: raw.layout, fields: raw.fields }
  const layout = catalogue.layouts.find((entry) => entry.id === native.layout && entry.enabled)
  if (!layout) throw new Error(`Unknown native layout ${String(native.layout)}`)
  const fields = native.fields as Record<string, string | string[]>
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Native slide fields must be an object.')
  for (const value of Object.values(fields)) {
    if (typeof value !== 'string' && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) throw new Error('Native fields must hold plain text or arrays of plain text.')
  }
  const titleField = layout.fields.find((field) => field.type === 'title' || field.type === 'ctrTitle')
  const value = titleField ? fields[titleField.field] : undefined
  const title = (Array.isArray(value) ? value.join(' ') : value) || raw.title || layout.name
  const body = Object.entries(fields).filter(([key]) => key !== titleField?.field).flatMap(([, entry]) => Array.isArray(entry) ? entry : [entry]).join('\n')
  return { layout: layout.kind === 'cover' ? 'title' : 'split', title,
    body: body || title, notes: typeof raw.notes === 'string' && raw.notes.trim() ? raw.notes : title,
    native: { layout: layout.id, fields,
      ...(raw.continuation_title_overflow === true ? { continuation_title_overflow: true as const } : {}) },
  }
}

interface NativeBulletOccurrence { slide: number; field: string; item: number; text: string }
export interface NativeBulletDuplicate { first: NativeBulletOccurrence; repeated: NativeBulletOccurrence }

/** Catalogue list styles include inherited bullets; generated paragraphs need no buChar of their own. */
export function nativeBulletDuplicates(catalogue: NativePresentationCatalogue, spec: PresentationSpec): NativeBulletDuplicate[] {
  const seen = new Map<string, NativeBulletOccurrence>()
  const duplicates: NativeBulletDuplicate[] = []
  spec.slides.forEach((slide, index) => {
    const layout = catalogue.layouts.find((entry) => entry.id === slide.native?.layout && entry.enabled)
    if (!layout || !slide.native) return
    for (const field of layout.fields) {
      if (field.type === 'title' || field.type === 'ctrTitle'
        || !(field.kind === 'list' || field.bulleted || field.numbered)) continue
      const value = slide.native.fields[field.field]
      const paragraphs = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
      paragraphs.forEach((text, item) => {
        const key = text.trim()
        if (!key) return
        const occurrence = { slide: index + 1, field: field.field, item, text }
        const first = seen.get(key)
        if (first) duplicates.push({ first, repeated: occurrence })
        else seen.set(key, occurrence)
      })
    }
  })
  return duplicates
}

export function nativeBulletDuplicateProblem(duplicate: NativeBulletDuplicate): string {
  const { first, repeated } = duplicate
  return `slides.${repeated.slide - 1}.native.fields.${repeated.field}.${repeated.item}: exact visible bullet ${JSON.stringify(repeated.text)} repeats slide ${first.slide}, field ${first.field}, item ${first.item + 1}. Present this statement once; preserve every distinct contextual fact, qualifier and cited source. Declare any relocation or wording reduction in condensed_content.`
}

/** Relocate only exact repeated source text; ambiguity, empty fields and full notes remain visible failures. */
export function relocateNativeDuplicateBullets(input: {
  catalogue: NativePresentationCatalogue; spec: PresentationSpec; sources: readonly (readonly string[])[];
}): { spec: PresentationSpec; relocated: NativeBulletDuplicate[]; remaining: NativeBulletDuplicate[] } {
  const slides = [...input.spec.slides]
  const relocated: NativeBulletDuplicate[] = []
  // Remove from the end of each field so earlier item indices stay stable.
  const duplicates = nativeBulletDuplicates(input.catalogue, input.spec).sort((a, b) =>
    b.repeated.slide - a.repeated.slide || b.repeated.field.localeCompare(a.repeated.field)
      || b.repeated.item - a.repeated.item)
  for (const duplicate of duplicates) {
    const { first, repeated } = duplicate
    const sources = input.sources[repeated.slide - 1] ?? []
    if (!(input.sources[first.slide - 1] ?? []).some((id) => sources.includes(id))) continue
    const original = slides[repeated.slide - 1]!
    const value = original.native!.fields[repeated.field]
    if (!Array.isArray(value) || value.length <= 1) continue
    // Copy original source content only; diagnostic/relocation wording belongs in the result.
    const notes = [original.notes, original.title, repeated.text].filter(Boolean).join('\n\n')
    if (notes.length > PRESENTATION_MAX_BODY_CHARS) continue
    const fields = { ...original.native!.fields,
      [repeated.field]: value.filter((_, item) => item !== repeated.item) }
    slides[repeated.slide - 1] = { ...original,
      ...mirrorNativeSlide(input.catalogue, { native: { ...original.native!, fields }, notes,
        continuation_title_overflow: original.native!.continuation_title_overflow }) }
    relocated.push(duplicate)
  }
  const spec = { ...input.spec, slides }
  return { spec, relocated, remaining: nativeBulletDuplicates(input.catalogue, spec) }
}

export function normaliseNativeModelAnswer(catalogue: NativePresentationCatalogue, answer: OutlineModelAnswer, splitOverflow = true): OutlineModelAnswer {
  const text = answer.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const parsed = JSON.parse(text) as Record<string, any>
  // Model metadata cannot authorize overflow. The deterministic splitter recomputes the flag.
  const slide = (raw: Record<string, any>) => ({ ...mirrorNativeSlide(catalogue, {
    ...raw, continuation_title_overflow: undefined,
  }), sources: raw.sources, covers: raw.covers })
  if (Array.isArray(parsed.slides)) parsed.slides = parsed.slides.flatMap((raw: Record<string, any>) => {
    const mirrored = slide(raw)
    if (!splitOverflow || (mirrored.title.length <= 300 && (mirrored.body?.length ?? 0) <= 12_000)) return [mirrored]
    // The generic source-schema bounds must not excerpt native content before capacity fitting.
    const split = splitNativePptxOverflow(catalogue, { title: parsed.title ?? mirrored.title, slides: [nativeSlide(mirrored)] })
    return split.slides.map((part) => ({ ...mirrorNativeSlide(catalogue, part), sources: raw.sources, covers: raw.covers }))
  })
  else if (parsed.slide) parsed.slide = slide(parsed.slide)
  else if (parsed.layout || parsed.native) return { ...answer, text: JSON.stringify(slide(parsed)) }
  return { ...answer, text: JSON.stringify(parsed) }
}

function nativeSlide(slide: PresentationSlide): NativePresentationSlide {
  if (!slide.native) throw new Error('Native slide payload is missing.')
  return { ...slide.native, notes: slide.notes ?? slide.title }
}

/** The same field measurement used by validation and the balanced continuation splitter. */
export function measureNativePresentation(spec: PresentationSpec, catalogue: NativePresentationCatalogue) {
  const report = validateNativePptxDeck(catalogue, {
    title: spec.title ?? spec.slides[0]!.title, slides: spec.slides.map(nativeSlide),
  })
  return {
    overflowing: [...new Set(report.violations.map((entry) => entry.slide))],
    slides: report.slides.map((slide) => ({
      slide: slide.slide,
      fields: slide.fields.map((field) => {
        const definition = catalogue.layouts.find((layout) => layout.id === slide.layout)!
          .fields.find((entry) => entry.field === field.field)!
        const value = spec.slides[slide.slide - 1]!.native!.fields[field.field]
        // Match the canonical measurer: arrays are paragraphs; count Unicode code points,
        // including text whitespace, without inventing separator characters between entries.
        const paragraphs = Array.isArray(value) ? value : value === undefined ? [] : [value]
        const currentChars = paragraphs.reduce((sum, text) => sum + Array.from(text).length, 0)
        const immutable = definition.type === 'title' || definition.type === 'ctrTitle'
        const targetChars = Math.floor(definition.max_chars * .9)
        const cut = (limit: number) => currentChars > 0
          ? Math.max(0, Math.ceil((currentChars - limit) * 100 / currentChars)) : 0
        return { ...field,
          current_chars: currentChars, current_lines: field.lines, current_paragraphs: paragraphs.length,
          max_chars: definition.max_chars, font_pt: definition.font_pt,
          line_height_pt: definition.line_height_pt,
          para_space_before_pt: definition.para_space_before_pt,
          para_space_after_pt: definition.para_space_after_pt,
          immutable,
          // Title geometry is informational: the shortening contract keeps titles unchanged.
          shorten_target: immutable ? null : {
            max_chars: targetChars,
            max_lines: field.max_lines > 0 ? Math.max(1, Math.floor(field.max_lines * .9)) : 0,
            line_target_90_percent_feasible: field.max_lines >= 2,
            max_used_height_pt: field.usable_height_pt * .9,
            required_char_cut_percent: cut(targetChars),
            char_cut_percent_to_capacity: cut(definition.max_chars),
          },
        }
      }),
    })),
  }
}
/**
 * Overflow is continued by code only: the deterministic, lossless package-capacity split
 * (balanced across the continuation slides, template font sizes unchanged). The former model
 * repair rounds could only re-split the body (their answer had to preserve every character), so
 * the model no longer decides where a slide is continued. `ask` stays in the signature for callers.
 */
export async function fitNativePresentation(input: {
  spec: PresentationSpec; catalogue: NativePresentationCatalogue;
  ask: OutlineModelPort['complete']; throwIfStopped?: () => void;
}): Promise<{ spec: PresentationSpec; overflowing: number[]; title_overflow: number[]; continuation_slides: number; model_repair_attempted: boolean }> {
  const { catalogue } = input
  let slides = [...input.spec.slides]
  const report = () => validateNativePptxDeck(catalogue, { title: input.spec.title ?? slides[0]!.title, slides: slides.map(nativeSlide) })
  const first = report()
  input.throwIfStopped?.()
  const beforeContinuation = slides.length
  slides = slides.flatMap((slide) => {
    const split = splitNativePptxOverflow(catalogue, { title: slide.title, slides: [nativeSlide(slide)] })
    return split.slides.map((part) => ({ ...slide, ...mirrorNativeSlide(catalogue, part), notes: slide.notes ?? part.notes }))
  })
  const final = report()
  if (!final.valid) throw new Error(`Native template capacity could not preserve all content: ${final.violations.map((entry) => entry.message).join('; ')}`)
  const { output_capability: _legacyCapability, ...spec } = input.spec
  return { spec: { ...spec, slides },
    overflowing: [...new Set(first.violations.map((entry) => entry.slide))],
    title_overflow: [...new Set(final.violations.filter((entry) => entry.code === 'continuation_title_overflow').map((entry) => entry.slide))],
    continuation_slides: slides.length - beforeContinuation, model_repair_attempted: false }
}
