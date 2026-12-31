/** Fill real template placeholders; masters, layouts, themes and font parts stay byte-identical. */
import { posix } from 'node:path'
import {
  convertPotxToPptx, extractNativePptxCatalogue, validateNativePptxDeck,
  type NativePresentationCatalogue, type NativePresentationDeck, type NativePresentationSlide,
} from '../templates/nativePptxCatalogue'
import { openTemplatePackage, type TemplateZipInstance } from '../templates/templateZip'
import {
  buildNativeXml, nativePlaceholder, nativeRelationships, nativeRelsPath, nativeTarget,
  parseNativeXml, readNativePart, xmlAttr, xmlChild, xmlChildren, xmlClone, xmlElement,
  xmlFind, xmlName, xmlPath, xmlReplaceChild, xmlRoot, xmlSetAttr, type NativeXmlNode,
} from '../templates/nativePptxXml'

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE_R = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
const NOTES_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml'
const NOTES_MASTER_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml'
function document(root: NativeXmlNode): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + buildNativeXml([root])
}
function relationship(id: string, type: string, target: string): NativeXmlNode {
  return xmlElement('Relationship', { Id: id, Type: `${R}/${type}`, Target: target })
}
function writeRelationships(zip: TemplateZipInstance, path: string, rels: NativeXmlNode[]): void {
  zip.file(nativeRelsPath(path), document(xmlElement('Relationships', { xmlns: PACKAGE_R }, rels)))
}
function groupScaffold(): NativeXmlNode[] {
  return [
    xmlElement('p:nvGrpSpPr', {}, [xmlElement('p:cNvPr', { id: 1, name: '' }), xmlElement('p:cNvGrpSpPr'), xmlElement('p:nvPr')]),
    xmlElement('p:grpSpPr', {}, [xmlElement('a:xfrm', {}, [
      xmlElement('a:off', { x: 0, y: 0 }), xmlElement('a:ext', { cx: 0, cy: 0 }),
      xmlElement('a:chOff', { x: 0, y: 0 }), xmlElement('a:chExt', { cx: 0, cy: 0 }),
    ])]),
  ]
}
function textParagraph(text: string, first?: NativeXmlNode): NativeXmlNode {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text)) {
    throw new Error('Native PowerPoint text contains characters unsupported by XML.')
  }
  const children: NativeXmlNode[] = []
  const para = xmlChild(first, 'a:pPr')
  if (para) {
    const copy = xmlClone(para); xmlSetAttr(copy, 'lvl', 0); children.push(copy)
  } else children.push(xmlElement('a:pPr', { lvl: 0 }))
  const run = xmlPath(first, 'a:r', 'a:rPr')
  const end = xmlChild(first, 'a:endParaRPr')
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    if (index) children.push(xmlElement('a:br', {}, run ? [xmlClone(run)] : []))
    children.push(xmlElement('a:r', {}, [
      ...(run ? [xmlClone(run)] : []),
      xmlElement('a:t', { 'xml:space': 'preserve' }, [{ '#text': line }]),
    ]))
  })
  if (end) children.push(xmlClone(end))
  return xmlElement('a:p', {}, children)
}
function fillPlaceholder(source: NativeXmlNode, value: string | string[], shapeId: number, visibleTitleOverflow = false): NativeXmlNode {
  const shape = xmlClone(source)
  const properties = xmlFind(shape, 'p:cNvPr')
  if (!properties) throw new Error('Native placeholder has no shape ID.')
  xmlSetAttr(properties, 'id', shapeId)
  const ph = xmlFind(shape, 'p:ph')!
  const phAttrs = ph[':@'] as Record<string, unknown> | undefined
  if (phAttrs) delete phAttrs['@_hasCustomPrompt']
  const old = xmlChild(shape, 'p:txBody')
  const first = xmlChild(old, 'a:p')
  const body = xmlChild(old, 'a:bodyPr') ? xmlClone(xmlChild(old, 'a:bodyPr')!) : xmlElement('a:bodyPr')
  // Capacity validation precedes writing. Explicitly disable inherited shrinking/growing.
  body['a:bodyPr'] = xmlChildren(body).filter((node) => !['a:normAutofit', 'a:spAutoFit', 'a:noAutofit'].includes(xmlName(node)))
  xmlChildren(body).push(xmlElement('a:noAutofit'))
  if (visibleTitleOverflow) {
    xmlSetAttr(body, 'horzOverflow', 'overflow')
    xmlSetAttr(body, 'vertOverflow', 'overflow')
  }
  const list = xmlChild(old, 'a:lstStyle')
  xmlReplaceChild(shape, 'p:txBody', xmlElement('p:txBody', {}, [
    body, list ? xmlClone(list) : xmlElement('a:lstStyle'),
    ...(Array.isArray(value) ? value : [value]).map((text) => textParagraph(text, first)),
  ]))
  return shape
}
function notePlaceholder(text: string): NativeXmlNode {
  return xmlElement('p:sp', {}, [
    xmlElement('p:nvSpPr', {}, [
      xmlElement('p:cNvPr', { id: 2, name: 'Notes Placeholder' }),
      xmlElement('p:cNvSpPr'), xmlElement('p:nvPr', {}, [xmlElement('p:ph', { type: 'body', idx: 1 })]),
    ]),
    xmlElement('p:spPr'),
    xmlElement('p:txBody', {}, [xmlElement('a:bodyPr'), xmlElement('a:lstStyle'), ...text.split(/\r\n|\r|\n/).map((line) => textParagraph(line))]),
  ])
}
function notesText(slide: NativePresentationSlide): string {
  // An empty model note still gets a meaningful notes body containing the slide's exact content.
  return slide.notes.trim() || Object.values(slide.fields).flatMap((value) => Array.isArray(value) ? value : [value]).join('\n')
}
function addContentType(types: NativeXmlNode, path: string, contentType: string): void {
  xmlChildren(types).push(xmlElement('Override', { PartName: `/${path}`, ContentType: contentType }))
}
function insertSlideList(presentation: NativeXmlNode, list: NativeXmlNode): void {
  const children = xmlChildren(presentation)
  const prior = children.findIndex((node) => xmlName(node) === 'p:sldIdLst')
  if (prior >= 0) { children[prior] = list; return }
  const next = children.findIndex((node) => ['p:sldSz', 'p:notesSz', 'p:defaultTextStyle', 'p:extLst'].includes(xmlName(node)))
  children.splice(next < 0 ? children.length : next, 0, list)
}
function removeOldSlideReferences(node: NativeXmlNode): void {
  const children = xmlChildren(node)
  for (let index = children.length - 1; index >= 0; index--) {
    if (['p:custShowLst', 'p:sectionLst', 'p14:sectionLst'].includes(xmlName(children[index]))) children.splice(index, 1)
    else removeOldSlideReferences(children[index])
  }
}
function removeCopiedRelationships(node: NativeXmlNode): void {
  const attributes = node[':@'] as Record<string, unknown> | undefined
  if (attributes) {
    for (const attr of Object.keys(attributes)) {
      if (['@_r:id', '@_r:embed', '@_r:link'].includes(attr)) {
        // Relationships in a copied text placeholder (e.g. prompt hyperlinks) belong to its layout.
        // Strip them from the generated content rather than pointing at an unrelated slide rId.
        delete attributes[attr]
      }
    }
  }
  const children = xmlChildren(node)
  for (let index = children.length - 1; index >= 0; index--) {
    if (['a:hlinkClick', 'a:hlinkMouseOver', 'a:buBlip'].includes(xmlName(children[index]))) children.splice(index, 1)
    else removeCopiedRelationships(children[index])
  }
}

export async function writeNativePptx(buffer: Buffer, catalogue: NativePresentationCatalogue, deck: NativePresentationDeck): Promise<Buffer> {
  // The actual template is the geometry/style authority even when stored catalogue purpose is edited.
  const actual = await extractNativePptxCatalogue(buffer)
  const knownIds = new Set(catalogue.layouts.filter((layout) => layout.enabled).map((layout) => layout.id))
  actual.layouts.forEach((layout) => { layout.enabled = knownIds.has(layout.id) })
  const validation = validateNativePptxDeck(actual, deck)
  if (!validation.valid) throw new Error(`Native PowerPoint content does not fit: ${validation.violations.map((v) => `slide ${v.slide} ${v.field ?? ''}: ${v.message}`).join('; ')}`)
  const zip = await openTemplatePackage(await convertPotxToPptx(buffer))
  const presentationXml = parseNativeXml(await readNativePart(zip, 'ppt/presentation.xml'))
  const presentation = xmlRoot(presentationXml, 'p:presentation')
  const relsXml = parseNativeXml(await readNativePart(zip, 'ppt/_rels/presentation.xml.rels'))
  const rels = xmlRoot(relsXml, 'Relationships')
  const typesXml = parseNativeXml(await readNativePart(zip, '[Content_Types].xml'))
  const types = xmlRoot(typesXml, 'Types')
  const removed = new Set<string>()
  for (const path of Object.keys(zip.files)) {
    if (/^ppt\/(slides|notesSlides|comments)\//.test(path)) { removed.add(path); delete zip.files[path] }
  }
  rels.Relationships = xmlChildren(rels).filter((node) => !['/slide', '/commentAuthors'].some((suffix) => (xmlAttr(node, 'Type') ?? '').endsWith(suffix)))
  types.Types = xmlChildren(types).filter((node) => !removed.has((xmlAttr(node, 'PartName') ?? '').replace(/^\//, '')))
  // Do not retain the template's sample thumbnail as this deck's preview.
  if (zip.files['_rels/.rels']) {
    const rootRelsXml = parseNativeXml(await readNativePart(zip, '_rels/.rels'))
    const rootRels = xmlRoot(rootRelsXml, 'Relationships')
    rootRels.Relationships = xmlChildren(rootRels).filter((node) => {
      if (!(xmlAttr(node, 'Type') ?? '').endsWith('/thumbnail')) return true
      const target = xmlAttr(node, 'Target')
      if (target && xmlAttr(node, 'TargetMode') !== 'External') {
        const path = nativeTarget('', target)
        delete zip.files[path]
        types.Types = xmlChildren(types).filter((type) => xmlAttr(type, 'PartName') !== `/${path}`)
      }
      return false
    })
    zip.file('_rels/.rels', buildNativeXml(rootRelsXml))
  }
  removeOldSlideReferences(presentation)
  const usedRelIds = new Set(xmlChildren(rels).map((node) => xmlAttr(node, 'Id')))
  let relNumber = 1
  const nextRelId = (): string => {
    while (usedRelIds.has(`rId${relNumber}`)) relNumber++
    const id = `rId${relNumber++}`; usedRelIds.add(id); return id
  }
  let notesMasterRel = xmlChildren(rels).find((node) => (xmlAttr(node, 'Type') ?? '').endsWith('/notesMaster') && xmlAttr(node, 'TargetMode') !== 'External')
  let notesMasterPath: string
  if (notesMasterRel) notesMasterPath = nativeTarget('ppt/presentation.xml', xmlAttr(notesMasterRel, 'Target')!)
  else {
    notesMasterPath = 'ppt/notesMasters/nativeNotesMaster.xml'
    const master = xmlElement('p:notesMaster', { 'xmlns:p': P, 'xmlns:a': A, 'xmlns:r': R }, [
      xmlElement('p:cSld', {}, [xmlElement('p:spTree', {}, [...groupScaffold(), notePlaceholder('')])]),
      xmlElement('p:clrMap', { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2', accent1: 'accent1', accent2: 'accent2', accent3: 'accent3', accent4: 'accent4', accent5: 'accent5', accent6: 'accent6', hlink: 'hlink', folHlink: 'folHlink' }),
      xmlElement('p:notesStyle'),
    ])
    zip.file(notesMasterPath, document(master)); addContentType(types, notesMasterPath, NOTES_MASTER_TYPE)
    const firstMaster = actual.layouts[0]?.master_path
    const theme = firstMaster ? (await nativeRelationships(zip, firstMaster)).find((r) => r.type.endsWith('/theme') && !r.external) : undefined
    if (firstMaster && theme) writeRelationships(zip, notesMasterPath, [relationship('rId1', 'theme', posix.relative(posix.dirname(notesMasterPath), nativeTarget(firstMaster, theme.target)))])
    notesMasterRel = relationship(nextRelId(), 'notesMaster', posix.relative('ppt', notesMasterPath))
    xmlChildren(rels).push(notesMasterRel)
    const list = xmlElement('p:notesMasterIdLst', {}, [xmlElement('p:notesMasterId', { 'r:id': xmlAttr(notesMasterRel, 'Id')! })])
    const children = xmlChildren(presentation)
    const position = children.findIndex((node) => ['p:sldIdLst', 'p:sldSz', 'p:notesSz', 'p:defaultTextStyle'].includes(xmlName(node)))
    children.splice(position < 0 ? children.length : position, 0, list)
  }
  const slideIds: NativeXmlNode[] = []
  for (const [index, slide] of deck.slides.entries()) {
    const layout = actual.layouts.find((item) => item.id === slide.layout)!
    const source = xmlRoot(parseNativeXml(await readNativePart(zip, layout.id)), 'p:sldLayout')
    const sourceTree = xmlPath(source, 'p:cSld', 'p:spTree')
    const placeholders: NativeXmlNode[] = []
    for (const field of layout.fields) {
      const shape = xmlChildren(sourceTree).find((node) => xmlName(node) === 'p:sp' && nativePlaceholder(node)?.idx === field.idx)
      if (!shape) throw new Error('Native catalogue placeholder does not match its template.')
      const filled = fillPlaceholder(shape, slide.fields[field.field], placeholders.length + 2,
        slide.continuation_title_overflow === true && (field.type === 'title' || field.type === 'ctrTitle'))
      removeCopiedRelationships(filled)
      placeholders.push(filled)
    }
    const slidePath = `ppt/slides/slide${index + 1}.xml`
    const notesPath = `ppt/notesSlides/notesSlide${index + 1}.xml`
    const sourceAttrs = source[':@'] as Record<string, unknown> | undefined
    const attrs: Record<string, string> = { 'xmlns:p': P, 'xmlns:a': A, 'xmlns:r': R }
    // Preserve namespace declarations required by template-specific placeholder extensions.
    for (const [key, value] of Object.entries(sourceAttrs ?? {})) if (key.startsWith('@_xmlns:')) attrs[key.slice(2)] = String(value)
    const slideRoot = xmlElement('p:sld', attrs, [
      xmlElement('p:cSld', {}, [xmlElement('p:spTree', {}, [...groupScaffold(), ...placeholders])]),
      xmlChild(source, 'p:clrMapOvr') ? xmlClone(xmlChild(source, 'p:clrMapOvr')!) : xmlElement('p:clrMapOvr', {}, [xmlElement('a:masterClrMapping')]),
    ])
    if (xmlAttr(source, 'showMasterSp') !== undefined) xmlSetAttr(slideRoot, 'showMasterSp', xmlAttr(source, 'showMasterSp')!)
    zip.file(slidePath, document(slideRoot))
    writeRelationships(zip, slidePath, [
      relationship('rId1', 'slideLayout', posix.relative('ppt/slides', layout.id)),
      relationship('rId2', 'notesSlide', posix.relative('ppt/slides', notesPath)),
    ])
    zip.file(notesPath, document(xmlElement('p:notes', { 'xmlns:p': P, 'xmlns:a': A, 'xmlns:r': R }, [
      xmlElement('p:cSld', {}, [xmlElement('p:spTree', {}, [...groupScaffold(), notePlaceholder(notesText(slide))])]),
      xmlElement('p:clrMapOvr', {}, [xmlElement('a:masterClrMapping')]),
    ])))
    writeRelationships(zip, notesPath, [relationship('rId1', 'slide', posix.relative('ppt/notesSlides', slidePath)), relationship('rId2', 'notesMaster', posix.relative('ppt/notesSlides', notesMasterPath))])
    addContentType(types, slidePath, SLIDE_TYPE); addContentType(types, notesPath, NOTES_TYPE)
    const id = nextRelId()
    xmlChildren(rels).push(relationship(id, 'slide', posix.relative('ppt', slidePath)))
    slideIds.push(xmlElement('p:sldId', { id: index + 256, 'r:id': id }))
  }
  insertSlideList(presentation, xmlElement('p:sldIdLst', {}, slideIds))
  zip.file('ppt/presentation.xml', buildNativeXml(presentationXml))
  zip.file('ppt/_rels/presentation.xml.rels', buildNativeXml(relsXml))
  zip.file('[Content_Types].xml', buildNativeXml(typesXml))
  if (zip.files['docProps/core.xml']) {
    const coreXml = parseNativeXml(await readNativePart(zip, 'docProps/core.xml'))
    const core = xmlRoot(coreXml, 'cp:coreProperties')
    xmlReplaceChild(core, 'dc:title', xmlElement('dc:title', {}, [{ '#text': deck.title }]))
    zip.file('docProps/core.xml', buildNativeXml(coreXml))
  }
  if (zip.files['docProps/app.xml']) {
    const appXml = parseNativeXml(await readNativePart(zip, 'docProps/app.xml'))
    const app = xmlRoot(appXml, 'Properties')
    for (const name of ['Slides', 'Notes']) xmlReplaceChild(app, name, xmlElement(name, {}, [{ '#text': String(deck.slides.length) }]))
    // Old sample titles no longer describe this deck; omit optional cached vectors.
    app.Properties = xmlChildren(app).filter((node) => !['HeadingPairs', 'TitlesOfParts'].includes(xmlName(node)))
    zip.file('docProps/app.xml', buildNativeXml(appXml))
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
