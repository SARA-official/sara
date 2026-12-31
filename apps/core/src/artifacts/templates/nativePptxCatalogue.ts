/** Catalogue/capacity derived from real OOXML layouts, not template-specific coordinates. */
import { z } from 'zod'
import { openTemplatePackage } from './templateZip'
import {
  nativePlaceholder, nativeRelationships, nativeTarget, parseNativeXml, readNativePart,
  xmlAttr, xmlChild, xmlChildren, xmlFind, xmlName, xmlPath, xmlRoot,
  type NativeXmlNode,
} from './nativePptxXml'

const finite = z.number().finite()
export const nativePresentationPlaceholderSchema = z.object({
  idx: z.number().int().nonnegative(), type: z.string(), name: z.string(),
  x: finite, y: finite, cx: finite, cy: finite,
})
export const nativePresentationArtworkSchema = z.object({
  name: z.string(), source: z.string(), x: finite, y: finite, cx: finite, cy: finite,
})
export const nativePresentationFieldSchema = z.object({
  field: z.string().regex(/^\d+$/), idx: z.number().int().nonnegative(), type: z.string(),
  placeholder_name: z.string(), kind: z.enum(['text', 'list']),
  x: finite, y: finite, cx: finite, cy: finite, off_slide: z.boolean(),
  font_pt: finite.positive(), font_from: z.string(), font_family: z.string().nullable(),
  line_height_pt: finite.positive(), para_space_before_pt: finite.nonnegative(),
  para_space_after_pt: finite.nonnegative(), usable_width_pt: finite.nonnegative(),
  usable_height_pt: finite.nonnegative(), chars_per_line: z.number().int().nonnegative(),
  max_lines: z.number().int().nonnegative(), max_chars: z.number().int().nonnegative(),
  bulleted: z.boolean(), numbered: z.boolean(), anchor: z.string(), autofit: z.string().nullable(),
  overlaps_master_artwork: z.array(z.string()), height_clipped_to_artwork: z.boolean(),
  width_clipped_to_artwork: z.boolean(), unsupported: z.array(z.string()),
})
export const nativePresentationLayoutSchema = z.object({
  id: z.string(), index: z.number().int().nonnegative(), name: z.string(), name_in_template: z.string(),
  kind: z.string(), purpose: z.string().max(2000), enabled: z.boolean(), master_path: z.string(),
  fields: z.array(nativePresentationFieldSchema), other_placeholders: z.array(nativePresentationPlaceholderSchema),
  artwork: z.array(nativePresentationArtworkSchema),
})
export const nativePresentationCatalogueSchema = z.object({
  schema: z.literal('native-pptx-catalogue.v1'), slide_size_emu: z.tuple([finite.positive(), finite.positive()]),
  layouts: z.array(nativePresentationLayoutSchema),
  excluded_layouts: z.array(z.object({ id: z.string(), index: z.number().int().nonnegative(), name: z.string(), reason: z.string(), placeholders: z.array(nativePresentationPlaceholderSchema) })),
  formula: z.object({ chars_per_line: z.string(), max_lines: z.string(), list_fields: z.string(), assumption: z.string() }),
}).superRefine((catalogue, context) => {
  const ids = new Set<string>()
  catalogue.layouts.forEach((layout, index) => {
    if (ids.has(layout.id)) context.addIssue({ code: 'custom', path: ['layouts', index, 'id'], message: 'Duplicate native layout ID.' })
    ids.add(layout.id)
    const fields = new Set<string>()
    layout.fields.forEach((field, fieldIndex) => {
      if (fields.has(field.field) || field.field !== String(field.idx)) context.addIssue({ code: 'custom', path: ['layouts', index, 'fields', fieldIndex], message: 'Native fields must uniquely identify their placeholder index.' })
      fields.add(field.field)
    })
  })
})
export type NativePresentationCatalogue = z.infer<typeof nativePresentationCatalogueSchema>
export type NativePresentationLayout = z.infer<typeof nativePresentationLayoutSchema>
export type NativePresentationField = z.infer<typeof nativePresentationFieldSchema>
export type NativePresentationArtwork = z.infer<typeof nativePresentationArtworkSchema>
export interface NativePresentationSlide {
  layout: string
  fields: Record<string, string | string[]>
  /** Set by lossless continuation only when no eligible enabled title placeholder fits. */
  continuation_title_overflow?: true
  notes: string
  sources?: string[]
  covers?: string[]
}
export interface NativePresentationDeck { title: string; slides: NativePresentationSlide[] }
export interface NativePptxFieldFact {
  field: string; idx: number; lines: number; max_lines: number; used_height_pt: number;
  usable_height_pt: number; longest_token_chars: number; chars_per_line: number;
  filled: boolean; fits: boolean
}
export interface NativePptxViolation {
  slide: number; layout: string; field?: string;
  code: 'layout' | 'field' | 'empty' | 'capacity' | 'unsupported' | 'cover_overflow' | 'continuation_title_overflow'
  message: string
}
export interface NativePptxValidation {
  valid: boolean; violations: NativePptxViolation[];
  slides: Array<{ slide: number; layout: string; filled: number; empty: number; fields: NativePptxFieldFact[] }>
}
const EMU_PT = 12700
const titleTypes = new Set(['title', 'ctrTitle'])
const metadataTypes = new Set(['dt', 'ftr', 'sldNum', 'hdr'])
const unsupportedTypes = new Set(['pic', 'chart', 'tbl', 'dgm', 'media', 'sldImg'])
type Geometry = { x: number; y: number; cx: number; cy: number }

function geometry(shape: NativeXmlNode | undefined): Geometry | undefined {
  const transform = xmlPath(shape, 'p:spPr', 'a:xfrm') ?? xmlPath(shape, 'p:xfrm')
  const off = xmlChild(transform, 'a:off'); const ext = xmlChild(transform, 'a:ext')
  if (!off || !ext) return undefined
  const box = { x: Number(xmlAttr(off, 'x')), y: Number(xmlAttr(off, 'y')), cx: Number(xmlAttr(ext, 'cx')), cy: Number(xmlAttr(ext, 'cy')) }
  return Object.values(box).every(Number.isFinite) ? box : undefined
}
function placeholderGeometry(shape: NativeXmlNode, inherited: NativeXmlNode | undefined): Geometry | undefined {
  const own = xmlPath(shape, 'p:spPr', 'a:xfrm')
  const base = xmlPath(inherited, 'p:spPr', 'a:xfrm')
  const off = xmlChild(own, 'a:off') ?? xmlChild(base, 'a:off')
  const ext = xmlChild(own, 'a:ext') ?? xmlChild(base, 'a:ext')
  if (!off || !ext) return undefined
  const box = { x: Number(xmlAttr(off, 'x')), y: Number(xmlAttr(off, 'y')), cx: Number(xmlAttr(ext, 'cx')), cy: Number(xmlAttr(ext, 'cy')) }
  return Object.values(box).every(Number.isFinite) && box.cx > 0 && box.cy > 0 ? box : undefined
}
function shapes(root: NativeXmlNode): NativeXmlNode[] {
  return xmlChildren(xmlPath(root, 'p:cSld', 'p:spTree')).filter((shape) => ['p:sp', 'p:pic', 'p:graphicFrame', 'p:grpSp', 'p:cxnSp'].includes(xmlName(shape)))
}
function masterPlaceholder(master: NativeXmlNode, type: string): NativeXmlNode | undefined {
  const wanted = titleTypes.has(type) ? 'title' : type === 'subTitle' || type === 'obj' ? 'body' : type
  return shapes(master).find((shape) => {
    const ph = nativePlaceholder(shape)
    return ph && (ph.type === wanted || (wanted === 'title' && titleTypes.has(ph.type)))
  })
}
function artwork(root: NativeXmlNode, source: string, size: [number, number]): NativePresentationArtwork[] {
  const out: NativePresentationArtwork[] = []
  function walk(shape: NativeXmlNode, scaleX = 1, scaleY = 1, offsetX = 0, offsetY = 0): void {
    if (nativePlaceholder(shape)) return
    if (xmlName(shape) === 'p:grpSp') {
      const t = xmlPath(shape, 'p:grpSpPr', 'a:xfrm')
      const off = xmlChild(t, 'a:off'); const ext = xmlChild(t, 'a:ext')
      const chOff = xmlChild(t, 'a:chOff'); const chExt = xmlChild(t, 'a:chExt')
      const sx = Number(xmlAttr(ext, 'cx') ?? 1) / (Number(xmlAttr(chExt, 'cx') ?? 1) || 1)
      const sy = Number(xmlAttr(ext, 'cy') ?? 1) / (Number(xmlAttr(chExt, 'cy') ?? 1) || 1)
      const dx = Number(xmlAttr(off, 'x') ?? 0) - Number(xmlAttr(chOff, 'x') ?? 0) * sx
      const dy = Number(xmlAttr(off, 'y') ?? 0) - Number(xmlAttr(chOff, 'y') ?? 0) * sy
      for (const child of xmlChildren(shape)) if (['p:sp', 'p:pic', 'p:graphicFrame', 'p:grpSp'].includes(xmlName(child))) walk(child, scaleX * sx, scaleY * sy, offsetX + dx * scaleX, offsetY + dy * scaleY)
      return
    }
    const box = geometry(shape)
    if (!box) return
    const adjusted = { x: box.x * scaleX + offsetX, y: box.y * scaleY + offsetY, cx: box.cx * scaleX, cy: box.cy * scaleY }
    // Full-slide decorations are backgrounds, not a logo exclusion zone.
    if (adjusted.cx >= size[0] * .98 && adjusted.cy >= size[1] * .98) return
    out.push({ name: xmlAttr(xmlFind(shape, 'p:cNvPr'), 'name') ?? 'Artwork', source, ...adjusted })
  }
  for (const shape of shapes(root)) walk(shape)
  return out
}
interface Style {
  font: number; fontFrom: string; family: string | null; margin: number; before: number; after: number;
  lineMultiplier: number; linePoints: number | null; bullet: boolean; numbered: boolean; anchor: string;
  alignment: string; autofit: string | null; insets: number[]; unsupported: string[]
}
function effectiveStyle(master: NativeXmlNode, shape: NativeXmlNode, inherited: NativeXmlNode | undefined, type: string, defaults: NativeXmlNode | undefined): Style {
  const title = titleTypes.has(type)
  const style: Style = { font: 18, fontFrom: 'OOXML default', family: null, margin: 0, before: 0, after: 0, lineMultiplier: 1, linePoints: null, bullet: false, numbered: false, anchor: 't', alignment: 'l', autofit: null, insets: [91440, 45720, 91440, 45720], unsupported: [] }
  function applyParagraph(node: NativeXmlNode | undefined, label: string): void {
    if (!node) return
    const run = xmlChild(node, 'a:defRPr')
    if (xmlAttr(run, 'sz') !== undefined) { style.font = Number(xmlAttr(run, 'sz')) / 100; style.fontFrom = label }
    const family = xmlAttr(xmlChild(run, 'a:latin'), 'typeface')
    if (family !== undefined) style.family = family
    if (xmlAttr(node, 'marL') !== undefined) style.margin = Number(xmlAttr(node, 'marL'))
    if (xmlAttr(node, 'algn') !== undefined) style.alignment = xmlAttr(node, 'algn')!
    const line = xmlChild(node, 'a:lnSpc')
    if (xmlChild(line, 'a:spcPts')) style.linePoints = Number(xmlAttr(xmlChild(line, 'a:spcPts'), 'val')) / 100
    if (xmlChild(line, 'a:spcPct')) { style.lineMultiplier = Number(xmlAttr(xmlChild(line, 'a:spcPct'), 'val')) / 100000; style.linePoints = null }
    for (const [element, property] of [['a:spcBef', 'before'], ['a:spcAft', 'after']] as const) {
      const spacing = xmlChild(node, element)
      if (xmlChild(spacing, 'a:spcPts')) style[property] = Number(xmlAttr(xmlChild(spacing, 'a:spcPts'), 'val')) / 100
      if (xmlChild(spacing, 'a:spcPct')) style[property] = style.font * 1.2 * Number(xmlAttr(xmlChild(spacing, 'a:spcPct'), 'val')) / 100000
    }
    if (xmlChild(node, 'a:buNone')) { style.bullet = false; style.numbered = false }
    if (xmlChild(node, 'a:buChar') || xmlChild(node, 'a:buBlip')) { style.bullet = true; style.numbered = false }
    if (xmlChild(node, 'a:buBlip')) style.unsupported.push('image bullets')
    if (xmlChild(node, 'a:buAutoNum')) { style.bullet = true; style.numbered = true }
  }
  applyParagraph(xmlChild(defaults, 'a:lvl1pPr'), 'presentation default text style')
  applyParagraph(xmlPath(master, 'p:txStyles', title ? 'p:titleStyle' : type === 'subTitle' ? 'p:otherStyle' : 'p:bodyStyle', 'a:lvl1pPr'), 'master txStyles')
  // Subtitle fields inherit body text style in the reference template before their layout overrides.
  if (type === 'subTitle') applyParagraph(xmlPath(master, 'p:txStyles', 'p:bodyStyle', 'a:lvl1pPr'), 'master txStyles')
  for (const [src, label] of [[inherited, 'master placeholder'], [shape, 'layout placeholder']] as const) {
    const body = xmlPath(src, 'p:txBody', 'a:bodyPr')
    if (body) {
      if (xmlAttr(body, 'anchor')) style.anchor = xmlAttr(body, 'anchor')!
      for (const [index, key] of ['lIns', 'tIns', 'rIns', 'bIns'].entries()) if (xmlAttr(body, key) !== undefined) style.insets[index] = Number(xmlAttr(body, key))
      for (const kind of ['a:normAutofit', 'a:spAutoFit', 'a:noAutofit']) if (xmlChild(body, kind)) style.autofit = kind.slice(2)
      if (xmlAttr(body, 'vert') && xmlAttr(body, 'vert') !== 'horz') style.unsupported.push('vertical text')
      if (Number(xmlAttr(body, 'numCol') ?? 1) > 1) style.unsupported.push('multiple text columns')
      if (Number(xmlAttr(body, 'rot') ?? 0) !== 0) style.unsupported.push('rotated text')
      if (xmlAttr(body, 'wrap') === 'none') style.unsupported.push('text wrapping disabled')
    }
    applyParagraph(xmlPath(src, 'p:txBody', 'a:lstStyle', 'a:lvl1pPr'), label)
  }
  // These are the paragraph/run properties copied onto new filled placeholders by the writer.
  const first = xmlPath(shape, 'p:txBody', 'a:p')
  applyParagraph(xmlChild(first, 'a:pPr'), 'layout paragraph')
  const run = xmlPath(first, 'a:r', 'a:rPr')
  if (xmlAttr(run, 'sz')) { style.font = Number(xmlAttr(run, 'sz')) / 100; style.fontFrom = 'layout run' }
  if (xmlAttr(xmlChild(run, 'a:latin'), 'typeface')) style.family = xmlAttr(xmlChild(run, 'a:latin'), 'typeface')!
  const ownTransform = xmlPath(shape, 'p:spPr', 'a:xfrm')
  const inheritedTransform = xmlPath(inherited, 'p:spPr', 'a:xfrm')
  if (Number(xmlAttr(ownTransform, 'rot') ?? xmlAttr(inheritedTransform, 'rot') ?? 0) !== 0) style.unsupported.push('rotated placeholder')
  if (style.insets.some((inset) => inset < 0)) style.unsupported.push('negative text insets')
  if (!Number.isFinite(style.font) || style.font <= 0) throw new Error('Native placeholder has invalid font size.')
  return style
}
function fieldCapacity(box: Geometry, style: Style, type: string, idx: number, name: string, obstacles: NativePresentationArtwork[], size: [number, number]): NativePresentationField {
  const [left, top, right, bottom] = style.insets
  let width = (box.cx - left - right - style.margin) / EMU_PT
  let height = (box.cy - top - bottom) / EMU_PT
  const hits = obstacles.filter((a) => a.x < box.x + box.cx && a.x + a.cx > box.x && a.y < box.y + box.cy && a.y + a.cy > box.y)
  let heightClipped = false; let widthClipped = false
  if (hits.length && style.anchor === 'b') {
    height = Math.min(height, (box.y + box.cy - bottom - Math.max(...hits.map((a) => a.y + a.cy))) / EMU_PT + 3)
    heightClipped = true
  } else if (hits.length && style.anchor === 't' && box.y >= 0) {
    const below = hits.filter((a) => a.y > box.y)
    const inside = hits.filter((a) => a.y <= box.y && a.x > box.x)
    if (below.length) { height = Math.min(height, (Math.min(...below.map((a) => a.y)) - box.y - top) / EMU_PT); heightClipped = true }
    if (inside.length) { width = Math.min(width, (Math.min(...inside.map((a) => a.x)) - box.x - left - style.margin) / EMU_PT); widthClipped = true }
    if (hits.some((a) => a.y <= box.y && a.x <= box.x)) height = 0
  } else if (hits.length) {
    // Centered text has no safe one-sided region without moving a template shape.
    height = 0
  }
  width = Math.max(0, width); height = Math.max(0, height)
  const line = style.linePoints ?? style.font * 1.2 * style.lineMultiplier
  if (!Number.isFinite(line) || line <= 0) throw new Error('Native placeholder has invalid line spacing.')
  const cpl = Math.max(0, Math.floor(width / (style.font * .5)))
  const lines = Math.max(0, Math.floor(height / line))
  return {
    field: String(idx), idx, type, placeholder_name: name, kind: style.bullet ? 'list' : 'text', ...box,
    off_slide: box.x < 0 || box.y < 0 || box.x + box.cx > size[0] || box.y + box.cy > size[1],
    font_pt: style.font, font_from: style.fontFrom, font_family: style.family,
    line_height_pt: line, para_space_before_pt: Math.max(0, style.before), para_space_after_pt: Math.max(0, style.after),
    usable_width_pt: width, usable_height_pt: height, chars_per_line: cpl, max_lines: lines, max_chars: cpl * lines,
    bulleted: style.bullet, numbered: style.numbered, anchor: style.anchor, autofit: style.autofit,
    overlaps_master_artwork: hits.map((a) => a.name), height_clipped_to_artwork: heightClipped,
    width_clipped_to_artwork: widthClipped, unsupported: [...new Set([...style.unsupported, ...(widthClipped && style.alignment !== 'l' ? ['non-left-aligned text overlaps fixed artwork'] : [])])],
  }
}
function layoutPurpose(name: string, type: string, fields: NativePresentationField[]): { kind: string; purpose: string } {
  const named: Record<string, [string, string]> = {
    Title: ['cover', 'Opening slide with a large title and subtitle.'],
    Inhalt: ['content', 'A message title and one full-width list; present equal named items together where capacity permits.'],
    Agenda: ['agenda', 'Deck outline with an automatically numbered list.'],
    'Content 2': ['content_side_title', 'A title in the narrow left column with supporting content in the wider right column.'],
    Quote: ['quote', 'A literal source quotation and its author; use only when the source quotes someone.'],
    'Zwei Inhalte': ['two_columns', 'A title and two equal content columns.'],
    Vergleich: ['comparison', 'Two content columns with headings for a genuine comparison.'],
  }
  if (named[name]) return { kind: named[name][0], purpose: named[name][1] }
  const kind = type === 'title' ? 'cover' : /agenda|inhalt.*verzeichnis/i.test(name) ? 'agenda' : fields.filter((f) => f.kind === 'list').length > 1 ? 'two_columns' : 'content'
  return { kind, purpose: `${name}: ${fields.length} template text placeholders; choose according to their positions and capacities.` }
}

export async function extractNativePptxCatalogue(buffer: Buffer): Promise<NativePresentationCatalogue> {
  const zip = await openTemplatePackage(buffer)
  const presentation = xmlRoot(parseNativeXml(await readNativePart(zip, 'ppt/presentation.xml')), 'p:presentation')
  const sizeNode = xmlChild(presentation, 'p:sldSz')
  const size: [number, number] = [Number(xmlAttr(sizeNode, 'cx')), Number(xmlAttr(sizeNode, 'cy'))]
  const catalogue: NativePresentationCatalogue = {
    schema: 'native-pptx-catalogue.v1', slide_size_emu: size, layouts: [], excluded_layouts: [],
    formula: {
      chars_per_line: 'floor(usable width pt / (font pt * 0.50))',
      max_lines: 'floor(usable height pt / line height pt)',
      list_fields: 'Wrapped lines * line height + paragraph spacing must fit usable height.',
      assumption: 'Average glyph advance 0.50 em; normal line height 1.20 em with inherited template line spacing. Estimates are not rendered font measurements.',
    },
  }
  const presentationRels = await nativeRelationships(zip, 'ppt/presentation.xml')
  let index = 0
  for (const masterId of xmlChildren(xmlChild(presentation, 'p:sldMasterIdLst'))) {
    const rel = presentationRels.find((r) => r.id === xmlAttr(masterId, 'r:id') && !r.external && r.type.endsWith('/slideMaster'))
    if (!rel) throw new Error('Native template is missing its slide master relationship.')
    const masterPath = nativeTarget('ppt/presentation.xml', rel.target)
    const master = xmlRoot(parseNativeXml(await readNativePart(zip, masterPath)), 'p:sldMaster')
    const masterRels = await nativeRelationships(zip, masterPath)
    for (const layoutId of xmlChildren(xmlChild(master, 'p:sldLayoutIdLst'))) {
      const layoutRel = masterRels.find((r) => r.id === xmlAttr(layoutId, 'r:id') && !r.external && r.type.endsWith('/slideLayout'))
      if (!layoutRel) throw new Error('Native template is missing its slide layout relationship.')
      const id = nativeTarget(masterPath, layoutRel.target)
      const layout = xmlRoot(parseNativeXml(await readNativePart(zip, id)), 'p:sldLayout')
      const name = xmlAttr(xmlChild(layout, 'p:cSld'), 'name') ?? `Layout ${index + 1}`
      const masterArt = ['0', 'false'].includes(xmlAttr(layout, 'showMasterSp') ?? '') ? [] : artwork(master, masterPath, size)
      const art = [...masterArt, ...artwork(layout, id, size)]
      const raw: z.infer<typeof nativePresentationPlaceholderSchema>[] = []
      const fields: NativePresentationField[] = []
      let unsupported = false
      for (const shape of shapes(layout)) {
        if (xmlName(shape) === 'p:grpSp' && xmlFind(shape, 'p:ph')) { unsupported = true; continue }
        const ph = nativePlaceholder(shape)
        if (!ph) continue
        const inherited = masterPlaceholder(master, ph.type)
        const box = placeholderGeometry(shape, inherited)
        if (!box) { unsupported = true; continue }
        raw.push({ ...ph, ...box })
        if (metadataTypes.has(ph.type)) continue
        if (unsupportedTypes.has(ph.type) || !xmlChild(shape, 'p:txBody')) { unsupported = true; continue }
        fields.push(fieldCapacity(box, effectiveStyle(master, shape, inherited, ph.type, xmlChild(presentation, 'p:defaultTextStyle')), ph.type, ph.idx, ph.name, art, size))
      }
      const duplicate = new Set(fields.map((f) => f.idx)).size !== fields.length
      const unavailable = fields.some((f) => f.off_slide || f.unsupported.length || !f.max_lines || !f.chars_per_line)
      if (unsupported || duplicate || !fields.length || unavailable) {
        catalogue.excluded_layouts.push({ id, index, name, reason: unsupported ? 'Requires non-text or grouped placeholders.' : duplicate ? 'Duplicate placeholder indices.' : !fields.length ? 'Has no fillable text placeholders.' : 'Text is off-slide, overlaps fixed artwork without usable space, or uses unsupported transforms.', placeholders: raw })
      } else {
        const purpose = layoutPurpose(name, xmlAttr(layout, 'type') ?? '', fields)
        catalogue.layouts.push({ id, index, name, name_in_template: name, ...purpose, enabled: true, master_path: masterPath, fields, other_placeholders: raw.filter((p) => !fields.some((f) => f.idx === p.idx)), artwork: art })
      }
      index++
    }
  }
  return nativePresentationCatalogueSchema.parse(catalogue)
}

/** Lossless at the OOXML part level: only the main content type changes. */
export async function convertPotxToPptx(buffer: Buffer): Promise<Buffer> {
  const zip = await openTemplatePackage(buffer)
  const types = await readNativePart(zip, '[Content_Types].xml')
  const template = 'application/vnd.openxmlformats-officedocument.presentationml.template.main+xml'
  const presentation = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'
  if (!types.includes(template)) {
    if (!types.includes(presentation)) throw new Error('Only native .potx and .pptx templates are supported.')
    return buffer
  }
  zip.file('[Content_Types].xml', types.replace(template, presentation))
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

function paragraphLines(text: string, chars: number): number {
  if (chars <= 0) return Number.POSITIVE_INFINITY
  return text.split(/\r\n|\r|\n/).reduce((sum, line) => {
    let used = 0; let count = 1
    // Count spaces as well as words. Word boundaries can add a line compared with character wrapping.
    for (const token of line.match(/\S+|\s+/gu) ?? []) {
      const length = Array.from(token).length
      if (!/^\s+$/u.test(token) && used > 0 && used + length > chars) { count++; used = 0 }
      let remaining = length
      while (remaining > 0) {
        if (used === chars) { count++; used = 0 }
        const take = Math.min(remaining, chars - used)
        used += take; remaining -= take
      }
    }
    return sum + count
  }, 0)
}
export function measureNativePptxField(field: NativePresentationField, value: string | string[] | undefined): NativePptxFieldFact {
  const paragraphs = Array.isArray(value) ? value : value === undefined ? [] : [value]
  const filled = paragraphs.length > 0 && paragraphs.every((text) => typeof text === 'string' && text.trim().length > 0)
  const lines = paragraphs.reduce((sum, text) => sum + paragraphLines(text, field.chars_per_line), 0)
  const longestToken = paragraphs.reduce((longest, text) => (text.match(/\S+/gu) ?? []).reduce((max, token) => Math.max(max, Array.from(token).length), longest), 0)
  const height = lines * field.line_height_pt + Math.max(0, paragraphs.length - 1) * field.para_space_before_pt + paragraphs.length * field.para_space_after_pt
  return { field: field.field, idx: field.idx, lines, max_lines: field.max_lines, used_height_pt: height, usable_height_pt: field.usable_height_pt, longest_token_chars: longestToken, chars_per_line: field.chars_per_line, filled, fits: filled && !field.off_slide && !field.unsupported.length && longestToken <= field.chars_per_line && height <= field.usable_height_pt + .01 && lines <= field.max_lines }
}
export function validateNativePptxDeck(catalogue: NativePresentationCatalogue, deck: NativePresentationDeck): NativePptxValidation {
  const violations: NativePptxViolation[] = []; const slides: NativePptxValidation['slides'] = []
  if (!deck.slides.length) violations.push({ slide: 0, layout: '', code: 'empty', message: 'Deck requires at least one slide.' })
  deck.slides.forEach((slide, index) => {
    const layout = catalogue.layouts.find((l) => l.id === slide.layout && l.enabled)
    if (!layout) { violations.push({ slide: index + 1, layout: slide.layout, code: 'layout', message: 'Unknown or disabled native layout.' }); return }
    for (const key of Object.keys(slide.fields)) if (!layout.fields.some((f) => f.field === key)) violations.push({ slide: index + 1, layout: slide.layout, field: key, code: 'field', message: 'Field does not identify a text placeholder on this layout.' })
    const facts = layout.fields.map((field) => {
      const fact = measureNativePptxField(field, slide.fields[field.field])
      if (!fact.filled) violations.push({ slide: index + 1, layout: slide.layout, field: field.field, code: 'empty', message: 'Placeholder is empty.' })
      // A cover is never continued onto a second slide; its overflow is reported, not split or cut.
      else if (!fact.fits) violations.push({ slide: index + 1, layout: slide.layout, field: field.field, code: field.unsupported.length || field.off_slide ? 'unsupported' : layout.kind === 'cover' ? 'cover_overflow' : slide.continuation_title_overflow === true && titleTypes.has(field.type) ? 'continuation_title_overflow' : 'capacity', message: `Needs ${fact.lines} lines / ${Math.ceil(fact.used_height_pt)} pt; available ${field.max_lines} lines / ${Math.floor(field.usable_height_pt)} pt. Longest word: ${fact.longest_token_chars} characters; available width: ${field.chars_per_line} characters.` })
      return fact
    })
    slides.push({ slide: index + 1, layout: slide.layout, filled: facts.filter((f) => f.filled).length, empty: facts.filter((f) => !f.filled).length, fields: facts })
  })
  return { valid: !violations.some((violation) => violation.code !== 'cover_overflow' && violation.code !== 'continuation_title_overflow'), violations, slides }
}

/** Split overflow without summarizing or dropping text. Missing/unknown fields remain an error. */
export function splitNativePptxOverflow(catalogue: NativePresentationCatalogue, deck: NativePresentationDeck): NativePresentationDeck {
  const slides: NativePresentationSlide[] = []
  for (const slide of deck.slides) {
    const layout = catalogue.layouts.find((l) => l.id === slide.layout && l.enabled)
    if (!layout) throw new Error('Cannot continue an unknown native layout.')
    // Recompute this generated diagnostic; incoming model metadata cannot authorize overflow.
    const originalFacts = validateNativePptxDeck(catalogue, { title: deck.title,
      slides: [{ ...slide, continuation_title_overflow: undefined }] })
    if (originalFacts.violations.some((v) => v.code !== 'capacity' && v.code !== 'cover_overflow' && v.code !== 'continuation_title_overflow')) throw new Error('Native deck has invalid or empty placeholder fields.')
    if (originalFacts.valid || layout.kind === 'cover') { slides.push(structuredClone(slide)); continue }
    const title = layout.fields.find((field) => titleTypes.has(field.type))
    if (!title) throw new Error('Native continuation requires an intact title placeholder.')
    const heading = slide.fields[title.field]
    const bodyFields = layout.fields.filter((field) => field !== title)
    const value = bodyFields.length === 1 ? slide.fields[bodyFields[0]!.field]
      : bodyFields.flatMap((field) => {
        const content = slide.fields[field.field]
        return Array.isArray(content) ? content : [content]
      })
    // Every enabled layout is eligible, including side titles and multiple body placeholders.
    // A title-only layout cannot carry body content, and no target may leave a field empty.
    const candidates = [layout, ...catalogue.layouts.filter((candidate) => candidate !== layout && candidate.enabled)]
    let target: NativePresentationLayout | undefined
    let bodies: Array<Record<string, string | string[]>> | undefined
    for (const candidate of candidates) {
      const headingField = candidate.fields.find((field) => titleTypes.has(field.type))
      const content = candidate.fields.filter((field) => field !== headingField)
      if (!headingField || !measureNativePptxField(headingField, heading).fits
        || Boolean(content.length) !== Boolean(bodyFields.length)) continue
      const parts = !content.length ? [{}] : candidate === layout
        && bodyFields.every((field) => measureNativePptxField(field, slide.fields[field.field]).fits)
        ? [Object.fromEntries(bodyFields.map((field) => [field.field, structuredClone(slide.fields[field.field])]))]
        : splitNativeBodyFields(content, value)
      // Compare the actual lossless splits: the first title-fitting layout may have only a
      // small subtitle field and create many unnecessary continuations. Keep the original
      // layout on ties, and stop only when all body content fits on one slide.
      if (parts && (!bodies || parts.length < bodies.length)) {
        target = candidate; bodies = parts
        if (parts.length === 1) break
      }
    }
    const titleOverflow = !target
    if (!target) {
      // The full literal title stays in the original template shape. Only its measured overflow
      // is nonfatal; body capacity, empty fields and unsupported geometry remain failures.
      target = layout
      bodies = !bodyFields.length ? [{}]
        : bodyFields.every((field) => measureNativePptxField(field, slide.fields[field.field]).fits)
          ? [Object.fromEntries(bodyFields.map((field) => [field.field, structuredClone(slide.fields[field.field])]))]
          : splitNativeBodyFields(bodyFields, value)
      if (!bodies) throw new Error('Native continuation cannot preserve the body in its template placeholders.')
    }
    const targetTitle = target.fields.find((field) => titleTypes.has(field.type))!
    for (const fields of bodies!) {
      const part = { ...structuredClone(slide), layout: target.id,
        fields: { [targetTitle.field]: structuredClone(heading), ...fields } }
      delete part.continuation_title_overflow
      if (titleOverflow) part.continuation_title_overflow = true
      slides.push(part)
    }
  }
  const result = { ...deck, slides }
  if (!validateNativePptxDeck(catalogue, result).valid) throw new Error('Native overflow continuation could not fit the template placeholders.')
  return result
}

/** Reuse the existing lossless field split, then fill every real column without repeated text. */
function splitNativeBodyFields(fields: NativePresentationField[], value: string | string[]): Array<Record<string, string | string[]>> | undefined {
  if (fields.some((field) => field.off_slide || field.unsupported.length || !field.chars_per_line || !field.max_lines)) return undefined
  // Conservative capacity for partitioning only; the original template geometry/style is written.
  const common = { ...fields[0]!,
    chars_per_line: Math.min(...fields.map((field) => field.chars_per_line)),
    max_lines: Math.min(...fields.map((field) => field.max_lines)),
    usable_height_pt: Math.min(...fields.map((field) => field.usable_height_pt)),
    line_height_pt: Math.max(...fields.map((field) => field.line_height_pt)),
    para_space_before_pt: Math.max(...fields.map((field) => field.para_space_before_pt)),
    para_space_after_pt: Math.max(...fields.map((field) => field.para_space_after_pt)),
  }
  let parts: Array<string | string[]>
  try { parts = splitFieldValue(common, value) }
  catch (error) {
    if (error instanceof Error && (error.message === 'Native placeholder has no usable continuation capacity.'
      || error.message === 'Native continuation cannot fit source whitespace without an empty field.')) return undefined
    throw error
  }
  while (parts.length % fields.length !== 0) {
    let divided = false
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index]!
      if (Array.isArray(part) && part.length > 1) {
        const middle = Math.ceil(part.length / 2)
        parts.splice(index, 1, part.slice(0, middle), part.slice(middle)); divided = true; break
      }
      const text = Array.isArray(part) ? part[0]! : part
      const chars = Array.from(text)
      // Prefer whole paragraphs above; otherwise keep words intact and retain delimiter bytes.
      const boundaries = chars.flatMap((char, at) => /\s/u.test(char) ? [at + 1] : [])
        .filter((at) => chars.slice(0, at).join('').trim() && chars.slice(at).join('').trim())
        .sort((left, right) => Math.abs(left - chars.length / 2) - Math.abs(right - chars.length / 2))
      const middle = boundaries[0]
      if (middle === undefined) continue
      const halves = [chars.slice(0, middle).join(''), chars.slice(middle).join('')]
        .map((half) => Array.isArray(part) ? [half] : half)
      if (!halves.every((half) => measureNativePptxField(common, half).fits)) continue
      parts.splice(index, 1, ...halves); divided = true; break
    }
    if (!divided) return undefined
  }
  const slides: Array<Record<string, string | string[]>> = []
  for (let index = 0; index < parts.length; index += fields.length) {
    slides.push(Object.fromEntries(fields.map((field, offset) => [field.field, parts[index + offset]!])))
  }
  return slides
}
function splitFieldValue(field: NativePresentationField, value: string | string[]): Array<string | string[]> {
  if (measureNativePptxField(field, value).fits) return [structuredClone(value)]
  if (!Array.isArray(value)) return splitText(field, value)
  const groups: string[][] = []; let current: string[] = []
  for (const paragraph of value) {
    if (!measureNativePptxField(field, [paragraph]).fits) {
      if (current.length) { groups.push(current); current = [] }
      groups.push(...splitText(field, paragraph).map((text) => [text]))
    } else if (!measureNativePptxField(field, [...current, paragraph]).fits) {
      groups.push(current); current = [paragraph]
    } else current.push(paragraph)
  }
  if (current.length) groups.push(current)
  return balanceParagraphGroups(field, value, groups)
}

/**
 * The greedy pass above fills each slide to capacity, which leaves e.g. 5+1 with a lone point on
 * the last slide. When every paragraph fits on its own, the same paragraphs are redistributed
 * evenly over the same number of slides (6 -> 3+3, 5 -> 3+2; earlier slides take the extra one),
 * at the template font size. Order and text are unchanged; only the slide boundaries move.
 * Falls back to an even split by estimated height, then to one more slide, then to greedy.
 */
function balanceParagraphGroups(field: NativePresentationField, paragraphs: string[], greedy: string[][]): string[][] {
  if (greedy.length < 2 || paragraphs.some((paragraph) => !measureNativePptxField(field, [paragraph]).fits)) return greedy
  const fits = (groups: string[][]) => groups.every((group) => group.length > 0 && measureNativePptxField(field, group).fits)
  for (let k = greedy.length; k <= paragraphs.length; k++) {
    const byCount: string[][] = []
    let at = 0
    for (let index = 0; index < k; index++) {
      const size = Math.ceil((paragraphs.length - at) / (k - index))
      byCount.push(paragraphs.slice(at, at + size)); at += size
    }
    if (fits(byCount)) return byCount
    const byHeight = partitionByHeight(field, paragraphs, k)
    if (fits(byHeight)) return byHeight
  }
  return greedy
}

/** Contiguous partition into exactly k groups minimising the tallest group (estimated height). */
function partitionByHeight(field: NativePresentationField, paragraphs: string[], k: number): string[][] {
  const n = paragraphs.length
  const cost = (from: number, to: number) => measureNativePptxField(field, paragraphs.slice(from, to)).used_height_pt
  const best: number[][] = Array.from({ length: k + 1 }, () => Array<number>(n + 1).fill(Infinity))
  const cut: number[][] = Array.from({ length: k + 1 }, () => Array<number>(n + 1).fill(0))
  best[0]![0] = 0
  for (let j = 1; j <= k; j++) {
    for (let i = j; i <= n; i++) {
      for (let p = j - 1; p < i; p++) {
        const value = Math.max(best[j - 1]![p]!, cost(p, i))
        // `<=` keeps the latest cut on ties, so earlier slides take the extra paragraph.
        if (value <= best[j]![i]!) { best[j]![i] = value; cut[j]![i] = p }
      }
    }
  }
  const groups: string[][] = []
  let end = n
  for (let j = k; j >= 1; j--) { const start = cut[j]![end]!; groups.unshift(paragraphs.slice(start, end)); end = start }
  return groups
}
function splitText(field: NativePresentationField, text: string): string[] {
  const chars = Array.from(text); const chunks: string[] = []; let start = 0
  while (start < chars.length) {
    let low = start + 1; let high = chars.length; let end = start
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      if (measureNativePptxField(field, chars.slice(start, middle).join('')).fits) { end = middle; low = middle + 1 }
      else high = middle - 1
    }
    if (end === start) throw new Error('Native placeholder has no usable continuation capacity.')
    if (end < chars.length) {
      let boundary = end
      while (boundary > start && !/\s/u.test(chars[boundary - 1])) boundary--
      if (boundary > start && chars.slice(start, boundary).join('').trim()) end = boundary
    }
    let chunk = chars.slice(start, end).join('')
    if (!chunk.trim()) {
      // Retain whitespace with the previous chunk rather than emitting an empty placeholder.
      if (chunks.length && measureNativePptxField(field, chunks[chunks.length - 1] + chunk).fits) chunks[chunks.length - 1] += chunk
      else throw new Error('Native continuation cannot fit source whitespace without an empty field.')
    } else chunks.push(chunk)
    start = end
  }
  return chunks
}
