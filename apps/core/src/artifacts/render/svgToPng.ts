/**
 * PPW-202 static-visual seam (slice S5): SVG -> PNG via sharp.
 *
 * Renderer bounds per docs/plans/pages-presentation/ppw-201-202-diagram-contract.md:46-48:
 * existing `sharp` (^0.34.5, apps/core/package.json:132) first — resvg only upon a proven gap —
 * a fixed font list (every `font-family` reference is rewritten to one stack before
 * rasterization) and NO network access: each SVG is screened for external
 * href/src/url()/@import references and rejected before the rasterizer ever sees it.
 *
 * This module is a pure utility — it is NOT a RendererAdapter and must never be
 * registered in S4's render registry.
 */

import { createHash } from 'node:crypto'

import sharp from 'sharp'

import { ArtifactError } from '../types'

/** Per-render-operation source budget (contract 2 §S5: PAYLOAD_LIMIT above 256 KB). */
export const MAX_RENDER_SOURCE_BYTES = 256 * 1024

/** Bound for the RENDERED SVG handed to the rasterizer (big diagrams stay legitimate). */
export const MAX_SVG_INPUT_BYTES = 4 * 1024 * 1024

/** Output budget for the rasterized PNG. */
export const MAX_PNG_OUTPUT_BYTES = 16 * 1024 * 1024

/** 192 dpi rasterization doubles the 96 dpi CSS-pixel baseline of an SVG. */
export const SVG_TO_PNG_DEFAULT_DENSITY = 192

/**
 * The fixed font list (ppw-201-202-diagram-contract.md:47). Unquoted CSS family-name
 * sequences are valid for multi-word names and survive all three embedding contexts
 * (attribute, style attribute, <style> block) without quote collisions — quoted
 * names would break at least one of them.
 */
export const FIXED_SVG_FONT_STACK = 'Noto Sans, DejaVu Sans, sans-serif'

const MAX_REPORTED_REFERENCES = 5
const MAX_REPORTED_REFERENCE_CHARS = 120

export interface SvgToPngOptions {
  density?: number
  maxOutputBytes?: number
}

export interface SvgToPngResult {
  buffer: Buffer
  width: number
  height: number
  sha256: string
  density: number
}

/**
 * Sanitizes an untrusted text fragment for diagnostic evidence: strips markup,
 * collapses control characters/whitespace, hard-truncates. Contract anchor:
 * ppw-103 §5 — only bounded, cleaned findings, never raw renderer error HTML.
 */
export function boundedSanitizedExcerpt(value: string, maxLength: number): string {
  const cleaned = value
    .replace(/<[^>]*>/g, '')
    // eslint-disable-next-line no-control-regex -- Remove control characters from untrusted diagnostics.
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned
}

function isLocalReference(value: string): boolean {
  if (value === '' || value === 'about:blank' || value.startsWith('#')) return true

  // Inline documents can resolve nested resources. Only raster data is local;
  // verify its signature as well as MIME so an SVG mislabeled PNG cannot pass.
  const data = /^data:image\/(png|jpeg|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(value)
  if (!data) return false
  const encoded = data[2]
  if (encoded.length % 4 !== 0) return false
  // Decode only the first 12 bytes needed for the signatures, not the image body.
  const header = Buffer.from(encoded.slice(0, 16), 'base64')
  switch (data[1].toLowerCase()) {
    case 'png':
      return header
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    case 'jpeg':
      return header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    case 'gif':
      return (
        header.subarray(0, 6).equals(Buffer.from('GIF87a')) ||
        header.subarray(0, 6).equals(Buffer.from('GIF89a'))
      )
    case 'webp':
      return (
        header.subarray(0, 4).equals(Buffer.from('RIFF')) &&
        header.subarray(8, 12).equals(Buffer.from('WEBP'))
      )
    default:
      return false
  }
}

function collectReference(raw: string | undefined, found: string[]): void {
  if (raw === undefined) return
  const trimmed = raw.trim()
  if (trimmed === '' || isLocalReference(trimmed)) return
  if (found.length >= MAX_REPORTED_REFERENCES) return
  found.push(boundedSanitizedExcerpt(trimmed, MAX_REPORTED_REFERENCE_CHARS))
}

/** Lists external resources and unsafe inline documents carried by SVG references. */
export function findExternalSvgReferences(svg: string): string[] {
  const found: string[] = []
  for (const match of svg.matchAll(
    /(?:\b(?:xlink:|svg:)?href|\bsrc)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  )) {
    collectReference(match[1] ?? match[2], found)
  }
  for (const match of svg.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    collectReference(match[1] ?? match[2] ?? match[3], found)
  }
  for (const match of svg.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
    collectReference(match[1] ?? match[2], found)
  }
  return found
}

/** Throws SOURCE_INVALID for external resources or inline data without a raster signature. */
export function assertNoExternalSvgResources(svg: string, stage: string): void {
  const references = findExternalSvgReferences(svg)
  if (references.length === 0) return
  throw new ArtifactError(
    'SOURCE_INVALID',
    `SVG rejected before rasterization (${stage}): external or unsafe inline resource reference(s) found; the renderers run without network access.`,
    { stage, external_refs: references, reported_at_most: MAX_REPORTED_REFERENCES }
  )
}

/** Rewrites every font-family reference to the fixed font list (three embedding contexts). */
export function normalizeSvgFontFamilies(svg: string): string {
  const withAttributeFamilies = svg.replace(
    /(\bfont-family\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi,
    (_whole, head: string) => `${head}"${FIXED_SVG_FONT_STACK}"`
  )
  const withStyledFamilies = withAttributeFamilies.replace(
    /(\bstyle\s*=\s*)("([^"]*)"|'([^']*)')/gi,
    (
      whole,
      head: string,
      _quoted: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined
    ) => {
      const inner = doubleQuoted ?? singleQuoted
      if (inner === undefined || !/\bfont-family\s*:/i.test(inner)) return whole
      const restyled = inner.replace(
        /(\bfont-family\s*:\s*)[^;}]+/gi,
        (_decl, declHead: string) => `${declHead}${FIXED_SVG_FONT_STACK}`
      )
      const quote = restyled.includes('"') ? "'" : '"'
      if (quote === "'" && restyled.includes("'")) return whole
      return `${head}${quote}${restyled}${quote}`
    }
  )
  return withStyledFamilies.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (whole, open: string, css: string, close: string) => {
      if (!/\bfont-family\s*:/i.test(css)) return whole
      return (
        open +
        css.replace(
          /(\bfont-family\s*:\s*)[^;}]+/gi,
          (_decl, declHead: string) => `${declHead}${FIXED_SVG_FONT_STACK}`
        ) +
        close
      )
    }
  )
}

async function rasterizePng(
  svgBuffer: Buffer,
  density: number
): Promise<{ data: Buffer; info: { width: number; height: number; size: number } }> {
  try {
    const result = await sharp(svgBuffer, { density }).png().toBuffer({ resolveWithObject: true })
    return {
      data: result.data,
      info: { width: result.info.width, height: result.info.height, size: result.info.size },
    }
  } catch (error) {
    throw new ArtifactError(
      'SOURCE_INVALID',
      'The rendered SVG could not be rasterized (sharp/librsvg rejected it).',
      {
        stage: 'sharp',
        svg_error: boundedSanitizedExcerpt(
          error instanceof Error ? error.message : String(error),
          300
        ),
      }
    )
  }
}

/**
 * The single SVG→PNG seam for the whole render fleet (S5 adapters here, S6/S7 figure
 * pipeline downstream via the worker). External references are rejected, fonts are
 * normalized, output size is bounded; sharp failures surface as SOURCE_INVALID with a
 * bounded diagnostic, never as raw rasterizer noise.
 */
export async function svgToPng(
  svg: string,
  options: SvgToPngOptions = {}
): Promise<SvgToPngResult> {
  const inputBytes = Buffer.byteLength(svg, 'utf8')
  if (inputBytes > MAX_SVG_INPUT_BYTES) {
    throw new ArtifactError(
      'PAYLOAD_LIMIT',
      `The rendered SVG exceeds the rasterizer input budget of ${MAX_SVG_INPUT_BYTES} bytes.`,
      {
        limit_bytes: MAX_SVG_INPUT_BYTES,
        actual_bytes: inputBytes,
        stage: 'svg_input',
      }
    )
  }
  assertNoExternalSvgResources(svg, 'svg-to-png')
  const density = Math.trunc(options.density ?? SVG_TO_PNG_DEFAULT_DENSITY)
  if (!(density >= 1)) {
    throw new ArtifactError(
      'SOURCE_INVALID',
      'The SVG rasterization density must be a positive integer.',
      { density: options.density }
    )
  }
  const maxOutputBytes = options.maxOutputBytes ?? MAX_PNG_OUTPUT_BYTES
  const raster = await rasterizePng(Buffer.from(normalizeSvgFontFamilies(svg), 'utf8'), density)
  if (raster.info.size > maxOutputBytes) {
    throw new ArtifactError(
      'PAYLOAD_LIMIT',
      `The rasterized PNG exceeds the output budget of ${maxOutputBytes} bytes.`,
      {
        limit_bytes: maxOutputBytes,
        actual_bytes: raster.info.size,
        stage: 'png_output',
      }
    )
  }
  return {
    buffer: raster.data,
    width: raster.info.width,
    height: raster.info.height,
    sha256: createHash('sha256').update(raster.data).digest('hex'),
    density,
  }
}
