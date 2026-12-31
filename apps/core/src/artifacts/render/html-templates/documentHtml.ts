/**
 * Reviewed static HTML/CSS seam for `document.v1` → PDF (S6, PPW-403).
 *
 * This module is pure string assembly — NO eval, NO template engine, NO user CSS and NO
 * network sources: the PDF renderer additionally runs Chromium with JavaScript disabled
 * and a CSP that only permits `data:` images and the inline stylesheet below. Every text
 * field arriving from a DocumentSpec (author-controlled, possibly model-generated) is
 * HTML-escaped before it reaches the output; figures are base64 data-URI images (an SVG
 * payload can never execute as an `<img>` source) or an explicit placeholder box.
 */
import { Marked } from 'marked'

import { sanitizeAssistantPresentationText } from '../../../coreengine/presenter/sanitizeAssistantOutput'

import { segmentMarkedText, type DocumentBlock, type DocumentSpec } from '../documentSpec'

/** One resolved figure slot, keyed by block index in `renderDocumentHtml`. */
export interface DocumentFigureImageSlot {
  kind: 'image'
  mime: 'image/png' | 'image/svg+xml'
  base64: string
  caption: string | null
}

export interface DocumentFigurePlaceholderSlot {
  kind: 'placeholder'
  artifact_ref: string
  revision_ref: string
  format: 'svg' | 'png'
  caption: string | null
}

export type DocumentFigureHtmlSlot = DocumentFigureImageSlot | DocumentFigurePlaceholderSlot

export interface DocumentHtmlInput {
  spec: DocumentSpec
  figures: ReadonlyMap<number, DocumentFigureHtmlSlot>
}

const HTML_ESCAPE_CHARS: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** The single escaping primitive for every text field and attribute value. */
export function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPE_CHARS[character] ?? '')
}

/**
 * Markdown sections arrive as unmarked paragraph text after artifact_create normalization.
 * Use the already-locked GFM parser, with the same text/URL trust boundary as typed blocks.
 * Raw HTML is visible escaped text, never authored markup; Markdown images cannot bypass the
 * exact-revision FigureLoader by fetching a URL. Explicit inline marks retain their offsets below.
 */
const documentMarkdown = new Marked({
  async: false,
  gfm: true,
  renderer: {
    html({ text }) {
      return escapeHtmlText(text)
    },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      return /^(https?:\/\/|mailto:)/i.test(href)
        ? `<a href="${escapeHtmlText(href)}">${label}</a>`
        : `${label} (${escapeHtmlText(href)})`
    },
    image({ text, href }) {
      return `${escapeHtmlText(text)} (${escapeHtmlText(href)})`
    },
  },
})

const DOCUMENT_STYLESHEET = `
  @page { size: A4; }
  html { font-size: 16px; }
  body {
    margin: 0;
    font-family: 'Segoe UI', 'Helvetica Neue', Arial, 'Noto Sans', 'DejaVu Sans', sans-serif;
    color: #16181d;
    line-height: 1.45;
  }
  h1.document-title { font-size: 1.75rem; margin: 0 0 1.25rem; }
  h1 { font-size: 1.45rem; margin: 1.5rem 0 0.6rem; }
  h2 { font-size: 1.25rem; margin: 1.3rem 0 0.5rem; }
  h3 { font-size: 1.1rem; margin: 1.1rem 0 0.4rem; }
  h1, h2, h3 { break-after: avoid; }
  p { margin: 0 0 0.75rem; }
  code { font-family: 'Consolas', 'Courier New', monospace; font-size: 0.9em; }
  table { border-collapse: collapse; width: 100%; margin: 0 0 1rem; font-size: 0.9rem; }
  th, td { border: 1px solid #9aa1ab; padding: 0.35rem 0.5rem; text-align: left; vertical-align: top; }
  th { background: #eceef1; }
  ul, ol { margin: 0 0 0.75rem; padding-left: 1.4rem; }
  li { margin: 0 0 0.2rem; }
  figure { margin: 0 0 1rem; break-inside: avoid; }
  figure img { max-width: 100%; height: auto; display: block; }
  figcaption { font-size: 0.8rem; color: #4b5563; margin-top: 0.3rem; }
  .figure-placeholder {
    border: 1px dashed #b3261e;
    border-radius: 4px;
    background: #fdf3f2;
    color: #b3261e;
    padding: 1.5rem 1rem;
    text-align: center;
    font-size: 0.85rem;
  }
`

// Presentation only: the sealed DocumentSpec, mark offsets and URL targets stay intact.
function displayText(value: string, language: string): string {
  return sanitizeAssistantPresentationText(value, { language, preserveCodeBlocks: true }).responseText
}

function renderInline(block: Extract<DocumentBlock, { block: 'paragraph' }>, language: string): string {
  let out = ''
  for (const segment of segmentMarkedText(block.text, block.marks)) {
    let inner = escapeHtmlText(segment.code ? segment.text : displayText(segment.text, language))
    if (segment.code) inner = `<code>${inner}</code>`
    if (segment.bold) inner = `<strong>${inner}</strong>`
    if (segment.italic) inner = `<em>${inner}</em>`
    // The spec schema already restricts hrefs to http(s)/mailto; re-checking here keeps the
    // template safe even if it is ever fed a segment from a future schema version.
    if (segment.link && /^(https?:\/\/|mailto:)/i.test(segment.link)) {
      inner = `<a href="${escapeHtmlText(segment.link)}">${inner}</a>`
    }
    out += inner
  }
  return out
}

function renderTable(block: Extract<DocumentBlock, { block: 'table' }>, language: string): string {
  const head = `<thead><tr>${block.columns
    .map((column) => `<th>${escapeHtmlText(displayText(column, language))}</th>`)
    .join('')}</tr></thead>`
  const body = block.rows
    .map(
      (row) => `<tr>${row.map((cell) => `<td>${escapeHtmlText(displayText(cell, language))}</td>`).join('')}</tr>`
    )
    .join('')
  return `<table>${head}<tbody>${body}</tbody></table>`
}

function renderFigure(block: Extract<DocumentBlock, { block: 'figure' }>, index: number, figures: DocumentHtmlInput['figures'], language: string): string {
  const caption = block.caption ? displayText(block.caption, language) : null
  const figcaption = caption ? `<figcaption>${escapeHtmlText(caption)}</figcaption>` : ''
  const slot = figures.get(index)
  if (!slot || slot.kind === 'placeholder') {
    // Contract 2 §S6: an outstanding figure is a VISIBLE placeholder box plus partial
    // evidence in the adapter — never a silent drop.
    return (
      `<figure class="figure-missing"><div class="figure-placeholder">` +
      `Figur konnte nicht geladen werden (${escapeHtmlText(block.artifact_ref)} · ` +
      `${escapeHtmlText(block.revision_ref)}, erwartet ${escapeHtmlText(block.format)})` +
      `</div>${figcaption}</figure>`
    )
  }
  const alt = caption ?? `Figur ${block.artifact_ref}:${block.revision_ref}`
  return (
    `<figure><img src="data:${slot.mime};base64,${slot.base64}" ` +
    `alt="${escapeHtmlText(alt)}">${figcaption}</figure>`
  )
}

/** Deterministic Spec→HTML projection: block order is array order, nothing is reordered. */
export function renderDocumentHtml(input: DocumentHtmlInput): string {
  const { spec, figures } = input
  const parts: string[] = []
  parts.push('<!DOCTYPE html>')
  parts.push(`<html lang="${escapeHtmlText(spec.locale)}">`)
  parts.push('<head><meta charset="utf-8">')
  parts.push(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`
  )
  parts.push(`<title>${escapeHtmlText(displayText(spec.title, spec.locale))}</title>`)
  parts.push(`<style>${DOCUMENT_STYLESHEET}</style></head>`)
  parts.push('<body>')
  parts.push(`<h1 class="document-title">${escapeHtmlText(displayText(spec.title, spec.locale))}</h1>`)
  spec.blocks.forEach((block, index) => {
    switch (block.block) {
      case 'heading':
        parts.push(`<h${block.level}>${escapeHtmlText(displayText(block.text, spec.locale))}</h${block.level}>`)
        break
      case 'paragraph':
        parts.push(block.marks?.length
          ? `<p>${renderInline(block, spec.locale)}</p>`
          : documentMarkdown.parse(displayText(block.text, spec.locale), { async: false }))
        break
      case 'table':
        parts.push(renderTable(block, spec.locale))
        break
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul'
        const items = block.items.map((item) => `<li>${escapeHtmlText(displayText(item, spec.locale))}</li>`).join('')
        parts.push(`<${tag}>${items}</${tag}>`)
        break
      }
      case 'figure':
        parts.push(renderFigure(block, index, figures, spec.locale))
        break
    }
  })
  parts.push('</body></html>')
  return parts.join('\n')
}
