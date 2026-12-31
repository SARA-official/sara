/**
 * PPW-404 document→DOCX renderer adapter (S6). Renderer key `document-docx`.
 *
 * Per ppw-401-document-spec-contract.md :43-44: native `docx`-npm paragraphs and tables
 * (no HTML detour, no LibreOffice sidecar), figures as PNG from the same ports.ts
 * `FigureLoader` seam — an SVG figure is rasterized with sharp (the repo's frozen SVG→PNG
 * path, ppw-201-202 §:46-48) before embedding. Missing figures follow the PDF rules:
 * visible placeholder paragraph + `evidence.missing_figure_refs`, never silent.
 *
 * Rückwärts-Validierung before returning bytes: archiver is a writer only, so the produced
 * package is unpacked with `fflate` (Main-installed, same reader choice as S7 for OOXML
 * checks) and `word/document.xml` is re-parsed with fast-xml-parser — zip entries, table
 * count, embedded media count and the heading inventory must match the spec that produced
 * them. A renderer that cannot prove its own OOXML structure fails the operation instead
 * of sealing unverifiable bytes.
 */
import { XMLParser } from 'fast-xml-parser'
import { unzipSync } from 'fflate'
import sharp from 'sharp'
import {
  AlignmentType,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  convertMillimetersToTwip,
} from 'docx'

import type { ArtifactCtx, FigureLoader, RenderInput, RenderedBytes, RendererAdapter } from '../ports'
import type { ArtifactType, OutputFormat } from '../types'
import { ArtifactError } from '../types'
import {
  documentContentWidthMm,
  figureRefKey,
  parseDocumentSpec,
  segmentMarkedText,
  type DocumentBlock,
  type DocumentInlineMark,
  type DocumentSpec,
  type DocumentTextSegment,
} from './documentSpec'

export const DOCUMENT_DOCX_RENDERER_KEY = 'document-docx'
export const DOCUMENT_DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const DOCX_BULLET_REFERENCE = 'document-bullet'

function orderedListReference(blockIndex: number): string {
  return `document-ordered-${blockIndex}`
}

export interface DocxRendererDeps {
  loadFigure: FigureLoader
  contextFor?: (input: RenderInput) => ArtifactCtx
}

interface ResolvedDocxFigure {
  png: Buffer
  widthPx: number
  heightPx: number
}

/** Summary of the backward parse — sealed into evidence for the audit trail (L05). */
export interface DocxStructureReport {
  zip_entries: number
  required_entries_present: boolean
  document_xml_valid: boolean
  tables: number
  paragraphs: number
  media_images: number
  missing_block_texts: string[]
}

/**
 * Minimal OOXML reader used by the backward check. Throws `DOCX_VALIDATION_FAILED` for a
 * buffer that is not a readable zip at all; entry presence/parse issues are reported
 * structurally so the caller can name the failing invariant.
 */
export function inspectDocxStructure(buffer: Buffer): {
  entries: Record<string, Uint8Array>
  documentXml: string | null
} {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
  } catch (error) {
    throw new Error(
      `DOCX_VALIDATION_FAILED: output is not a readable zip archive (${
        error instanceof Error ? error.message : String(error)
      })`
    )
  }
  const documentXml = entries['word/document.xml']
  return {
    entries,
    documentXml: documentXml ? new TextDecoder('utf-8').decode(documentXml) : null,
  }
}

function countTag(node: unknown, tag: string): number {
  if (Array.isArray(node)) {
    return node.reduce((total, child) => total + countTag(child, tag), 0)
  }
  if (node && typeof node === 'object') {
    let total = 0
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      // fast-xml-parser merges sibling elements under one key as an array — each array
      // element is its own w:p/w:tbl node and must be counted, not folded into one.
      if (key === tag) total += Array.isArray(child) ? child.length : 1
      total += countTag(child, tag)
    }
    return total
  }
  return 0
}

function collectTextNodes(node: unknown, sink: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectTextNodes(child, sink)
    return
  }
  if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'w:t') {
        if (typeof child === 'string' || typeof child === 'number') sink.push(String(child))
        else collectTextNodes(child, sink)
      } else {
        collectTextNodes(child, sink)
      }
    }
  }
}

/** Parses the produced package backward and checks it against the spec that generated it. */
export function validateDocxOutput(
  buffer: Buffer,
  spec: DocumentSpec,
  embeddedFigures: number
): DocxStructureReport {
  const { entries, documentXml } = inspectDocxStructure(buffer)
  const entryNames = Object.keys(entries)
  const requiredEntriesPresent =
    entryNames.includes('[Content_Types].xml') && entryNames.includes('word/document.xml')
  if (!requiredEntriesPresent) {
    throw new Error('DOCX_VALIDATION_FAILED: [Content_Types].xml or word/document.xml missing')
  }
  if (documentXml === null) {
    throw new Error('DOCX_VALIDATION_FAILED: word/document.xml unreadable')
  }
  const parsed = new XMLParser({ ignoreAttributes: true, parseTagValue: false }).parse(
    documentXml
  ) as Record<string, unknown>
  if (parsed['w:document'] === undefined) {
    throw new Error('DOCX_VALIDATION_FAILED: word/document.xml has no w:document root')
  }
  const texts: string[] = []
  collectTextNodes(parsed, texts)
  const expectedTexts = [
    spec.title,
    ...spec.blocks
      .filter((block) => block.block === 'heading')
      .map((block) => (block as Extract<DocumentBlock, { block: 'heading' }>).text),
  ]
  const missingBlockTexts = expectedTexts.filter((text) => !texts.includes(text))
  if (missingBlockTexts.length > 0) {
    throw new Error(
      `DOCX_VALIDATION_FAILED: title/heading inventory not found in document.xml: ${missingBlockTexts
        .slice(0, 5)
        .join(' | ')}`
    )
  }
  const tables = countTag(parsed, 'w:tbl')
  const expectedTables = spec.blocks.filter((block) => block.block === 'table').length
  if (tables !== expectedTables) {
    throw new Error(
      `DOCX_VALIDATION_FAILED: document.xml carries ${tables} w:tbl, spec declares ${expectedTables}`
    )
  }
  // docx v9 writes a bare `word/media/` directory entry and names files by content hash
  // (identical bytes dedupe to ONE part), so the invariant is: non-dir entries == distinct bytes.
  const mediaImages = entryNames.filter(
    (name) => name.startsWith('word/media/') && !name.endsWith('/')
  ).length
  if (mediaImages !== embeddedFigures) {
    throw new Error(
      `DOCX_VALIDATION_FAILED: ${mediaImages} word/media entries for ${embeddedFigures} distinct embedded figures`
    )
  }
  return {
    zip_entries: entryNames.length,
    required_entries_present: requiredEntriesPresent,
    document_xml_valid: true,
    tables,
    paragraphs: countTag(parsed, 'w:p'),
    media_images: mediaImages,
    missing_block_texts: missingBlockTexts,
  }
}

export class DocxRenderer implements RendererAdapter {
  readonly key = DOCUMENT_DOCX_RENDERER_KEY

  constructor(private readonly deps: DocxRendererDeps) {}

  supports(type: ArtifactType, format: OutputFormat): boolean {
    return type === 'document' && format === 'docx'
  }

  async render(input: RenderInput): Promise<RenderedBytes> {
    if (!this.supports(input.artifactType, input.format)) {
      throw new ArtifactError(
        'OUTPUT_UNSUPPORTED',
        `renderer ${this.key} cannot produce ${input.artifactType}/${input.format}`
      )
    }
    const spec = parseDocumentSpec(input.sourceJson)
    const ctx = this.deps.contextFor
      ? this.deps.contextFor(input)
      : { tenant_id: input.tenantId, owner_user_id: null }
    const { figuresByBlockIndex, missingFigureRefs } = await this.resolveFigures(spec, ctx)

    const children: (Paragraph | Table)[] = [
      new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE }),
    ]
    const orderedListIndexes: number[] = []
    spec.blocks.forEach((block, index) => {
      if (block.block === 'list' && block.ordered) orderedListIndexes.push(index)
    })

    spec.blocks.forEach((block, index) => {
      switch (block.block) {
        case 'heading':
          children.push(this.headingParagraph(block))
          break
        case 'paragraph':
          children.push(new Paragraph({ children: this.markedRuns(block.text, block.marks) }))
          break
        case 'table':
          children.push(this.tableFrom(block))
          break
        case 'list':
          for (const item of block.items) {
            children.push(
              new Paragraph({
                children: [new TextRun({ text: item })],
                numbering: {
                  reference: block.ordered ? orderedListReference(index) : DOCX_BULLET_REFERENCE,
                  level: 0,
                },
              })
            )
          }
          break
        case 'figure': {
          const resolved = figuresByBlockIndex.get(index)
          const caption = block.caption ?? null
          if (!resolved) {
            children.push(
              new Paragraph({
                children: [
                  new TextRun({
                    text: `Figur konnte nicht geladen werden (${figureRefKey(block)}, erwartet ${block.format})`,
                    italics: true,
                  }),
                ],
              })
            )
            if (caption) {
              children.push(
                new Paragraph({ children: [new TextRun({ text: caption, italics: true })] })
              )
            }
          } else {
            children.push(
              new Paragraph({
                children: [
                  new ImageRun({
                    type: 'png',
                    data: resolved.png,
                    transformation: { width: resolved.widthPx, height: resolved.heightPx },
                  }),
                ],
              })
            )
            if (caption) {
              children.push(
                new Paragraph({ children: [new TextRun({ text: caption, italics: true })] })
              )
            }
          }
          break
        }
      }
    })

    const document = new Document({
      numbering: {
        config: [
          {
            reference: DOCX_BULLET_REFERENCE,
            levels: [
              {
                level: 0,
                format: LevelFormat.BULLET,
                text: '\u2022',
                alignment: AlignmentType.LEFT,
              },
            ],
          },
          ...orderedListIndexes.map((blockIndex) => ({
            reference: orderedListReference(blockIndex),
            levels: [
              {
                level: 0,
                format: LevelFormat.DECIMAL,
                text: '%1.',
                alignment: AlignmentType.LEFT,
              },
            ],
          })),
        ],
      },
      sections: [
        {
          properties: {
            page: {
              margin: {
                top: convertMillimetersToTwip(spec.margins.top_mm),
                right: convertMillimetersToTwip(spec.margins.right_mm),
                bottom: convertMillimetersToTwip(spec.margins.bottom_mm),
                left: convertMillimetersToTwip(spec.margins.left_mm),
              },
            },
          },
          children,
        },
      ],
    })

    const buffer = await Packer.toBuffer(document)
    const structure = validateDocxOutput(
      buffer,
      spec,
      // content-hash naming in docx v9 dedupes identical bytes to one part — count distinct
      new Set([...figuresByBlockIndex.values()].map((f) => f.png.toString('base64'))).size
    )
    return {
      buffer,
      mime: DOCUMENT_DOCX_MIME,
      evidence: {
        docx_structure: structure,
        ...(missingFigureRefs.length > 0 ? { missing_figure_refs: missingFigureRefs } : {}),
      },
    }
  }

  private headingParagraph(block: Extract<DocumentBlock, { block: 'heading' }>): Paragraph {
    const heading =
      block.level === 1 ? HeadingLevel.HEADING_1 : block.level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3
    return new Paragraph({ text: block.text, heading })
  }

  /** Paragraph text + spec marks → styled runs; a link segment becomes a native hyperlink. */
  private markedRuns(
    text: string,
    marks?: readonly DocumentInlineMark[]
  ): (TextRun | ExternalHyperlink)[] {
    const runs: (TextRun | ExternalHyperlink)[] = []
    for (const segment of segmentMarkedText(text, marks)) {
      const run = new TextRun({
        text: segment.text,
        bold: segment.bold || undefined,
        italics: segment.italic || undefined,
        ...(segment.code ? { font: 'Courier New' } : {}),
      })
      if (segment.link && /^(https?:\/\/|mailto:)/i.test(segment.link)) {
        runs.push(new ExternalHyperlink({ children: [run], link: segment.link }))
      } else {
        runs.push(run)
      }
    }
    return runs
  }

  private tableFrom(block: Extract<DocumentBlock, { block: 'table' }>): Table {
    const headerRow = new TableRow({
      tableHeader: true,
      children: block.columns.map(
        (column) =>
          new TableCell({
            children: [new Paragraph({ children: [new TextRun({ text: column, bold: true })] })],
          })
      ),
    })
    const bodyRows = block.rows.map(
      (row) =>
        new TableRow({
          children: row.map(
            (cell) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: cell })] })] })
          ),
        })
    )
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [headerRow, ...bodyRows],
    })
  }

  /** PNG bytes stay; SVG bytes go through sharp (the repo's frozen rasterizer). Anything else is missing. */
  private async resolveFigures(
    spec: DocumentSpec,
    ctx: ArtifactCtx
  ): Promise<{
    figuresByBlockIndex: Map<number, ResolvedDocxFigure>
    missingFigureRefs: string[]
  }> {
    const figuresByBlockIndex = new Map<number, ResolvedDocxFigure>()
    const missingFigureRefs: string[] = []
    const maxContentWidthPx = Math.round((documentContentWidthMm(spec) / 25.4) * 96)
    for (let index = 0; index < spec.blocks.length; index++) {
      const block = spec.blocks[index]
      if (!block || block.block !== 'figure') continue
      let png: Buffer | null = null
      try {
        const loaded = await this.deps.loadFigure(
          {
            artifact_ref: block.artifact_ref,
            revision_ref: block.revision_ref,
            format: block.format,
          },
          ctx
        )
        if (loaded && loaded.bytes.byteLength > 0) {
          if (loaded.mime === 'image/png') png = loaded.bytes
          else if (loaded.mime === 'image/svg+xml') png = await sharp(loaded.bytes).png().toBuffer()
        }
      } catch {
        // Same partial-success rule as the PDF adapter: the figure becomes a placeholder and
        // lands in evidence.missing_figure_refs — including a failed SVG rasterization.
        png = null
      }
      if (!png) {
        missingFigureRefs.push(figureRefKey(block))
        continue
      }
      const metadata = await sharp(png).metadata()
      const naturalWidth = metadata.width ?? 1
      const naturalHeight = metadata.height ?? 1
      const scale = Math.min(1, maxContentWidthPx / naturalWidth)
      figuresByBlockIndex.set(index, {
        png,
        widthPx: Math.max(1, Math.round(naturalWidth * scale)),
        heightPx: Math.max(1, Math.round(naturalHeight * scale)),
      })
    }
    return { figuresByBlockIndex, missingFigureRefs }
  }
}

/** Factory for the Main-owned wiring (`artifacts/render/index.ts`). */
export function createDocxRenderer(deps: DocxRendererDeps): DocxRenderer {
  return new DocxRenderer(deps)
}
