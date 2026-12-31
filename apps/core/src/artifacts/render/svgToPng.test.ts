import { describe, expect, it } from 'vitest'

import { ArtifactError } from '../types'
import {
  FIXED_SVG_FONT_STACK,
  MAX_RENDER_SOURCE_BYTES,
  MAX_SVG_INPUT_BYTES,
  SVG_TO_PNG_DEFAULT_DENSITY,
  assertNoExternalSvgResources,
  boundedSanitizedExcerpt,
  findExternalSvgReferences,
  normalizeSvgFontFamilies,
  svgToPng,
} from './svgToPng'

async function captureArtifactError(operation: () => Promise<unknown>): Promise<ArtifactError> {
  try {
    await operation()
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactError)
    return error as ArtifactError
  }
  throw new Error('expected the operation to throw an ArtifactError')
}

/** A realistic rendered-SVG: internal marker reference, namespace URI, inline data image. */
const CLEAN_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20">',
  '<defs><marker id="arrow" markerWidth="4" markerHeight="4"><path d="M0 0L4 2" fill="#333"></path></marker></defs>',
  '<rect width="40" height="20" fill="#ffffff"></rect>',
  '<path d="M1 1L39 19" stroke="url(#arrow)" fill="none"></path>',
  '<image width="4" height="4" xlink:href="data:image/png;base64,iVBORw0KGgo="></image>',
  '<text x="3" y="10" font-family="Helvetica Neue, Arial">ok</text>',
  '</svg>',
].join('')

describe('svgToPng external-resource gate', () => {
  it('pins the contract-2 source budget of 256 KB', () => {
    expect(MAX_RENDER_SOURCE_BYTES).toBe(256 * 1024)
  })

  it.each([
    [
      'http href',
      '<svg><image href="http://evil.example/x.png"></image></svg>',
      'evil.example/x.png',
    ],
    [
      'https xlink:href',
      '<svg><image xlink:href="https://cdn.example/y.png"></image></svg>',
      'cdn.example/y.png',
    ],
    [
      'protocol-relative src',
      '<svg><script src="//cdn.example/z.js"></script></svg>',
      '//cdn.example/z.js',
    ],
    [
      'relative css url',
      '<svg><style>path{background-image:url(texture.png)}</style></svg>',
      'texture.png',
    ],
    [
      'quoted css url',
      '<svg><style>path{fill:url("https://evil.example/grad.svg#g")}</style></svg>',
      'evil.example/grad.svg',
    ],
    [
      'bare @import',
      '<svg><style>@import "https://fonts.example/f.css";</style></svg>',
      'fonts.example/f.css',
    ],
  ])('rejects %s references', (_label, svg, expected) => {
    const refs = findExternalSvgReferences(svg)
    expect(refs.length).toBeGreaterThan(0)
    expect(refs[0]).toContain(expected)
  })

  it.each([
    [
      'nested network SVG',
      'image/svg+xml',
      '<svg><image href="https://evil.example/probe.png"/></svg>',
    ],
    [
      'nested filesystem SVG',
      'image/svg+xml',
      '<svg><image href="file:///tmp/ppw202-private.png"/></svg>',
    ],
    ['nested HTML', 'text/html', '<html><img src="https://evil.example/probe.png"></html>'],
    [
      'SVG disguised as PNG',
      'image/png',
      '<svg><image href="file:///tmp/ppw202-private.png"/></svg>',
    ],
    [
      'SVG disguised as JPEG',
      'image/jpeg',
      '<svg><image href="https://evil.example/probe.png"/></svg>',
    ],
  ])('rejects unsafe inline data: %s', (_label, mime, payload) => {
    const reference = `data:${mime};base64,${Buffer.from(payload).toString('base64')}`
    expect(() =>
      assertNoExternalSvgResources(`<svg><image href="${reference}"/></svg>`, 'inline-test')
    ).toThrow(ArtifactError)
  })

  it.each([
    'data:image/svg+xml,%3Csvg%3E%3Cimage%20href%3D%22file%3A%2F%2F%2Ftmp%2Fprivate.png%22%2F%3E%3C%2Fsvg%3E',
    'data:IMAGE/PNG;base64,PHN2Zy8+',
    'data:image/png;base64,iVBORw0KGgo=!',
    'data:image/png;base64,',
    'data:image/png;base64,R0lGODlh',
  ])('rejects unsafe inline data syntax or mismatched raster signature: %s', (reference) => {
    expect(
      findExternalSvgReferences(`<svg><style>.x{fill:url("${reference}")}</style></svg>`)
    ).toEqual([reference])
  })

  it.each([
    ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['image/gif', Buffer.from('GIF87a')],
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.from('RIFF\0\0\0\0WEBP')],
    ['IMAGE/PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ])('preserves inline raster signatures and surrounding whitespace: %s', (mime, header) => {
    const reference = ` data:${mime};base64,${header.toString('base64')} `
    expect(findExternalSvgReferences(`<svg><image href="${reference}"/></svg>`)).toEqual([])
  })

  it('reports at most five offending references', () => {
    const many = Array.from(
      { length: 8 },
      (_unused, index) => `<image href="https://evil.example/${index}.png"></image>`
    ).join('')
    const refs = findExternalSvgReferences(`<svg>${many}</svg>`)
    expect(refs).toHaveLength(5)
  })

  it('truncates oversized offending references', () => {
    const svg = `<svg><image href="https://evil.example/${'p'.repeat(400)}.png"></image></svg>`
    const refs = findExternalSvgReferences(svg)
    expect(refs).toHaveLength(1)
    expect(refs[0].length).toBeLessThanOrEqual(121)
    expect(refs[0]).toMatch(/…$/)
  })

  it('throws SOURCE_INVALID with bounded details from the stage guard', async () => {
    const error = await captureArtifactError(async () => {
      assertNoExternalSvgResources(
        '<svg><a href="https://evil.example"><text>x</text></a></svg>',
        'unit-stage'
      )
    })
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.external_refs).toEqual(['https://evil.example'])
    expect(error.details?.stage).toBe('unit-stage')
  })

  it('lets a clean SVG pass the stage guard untouched', () => {
    expect(() => assertNoExternalSvgResources(CLEAN_SVG, 'unit-stage')).not.toThrow()
  })
})

describe('svgToPng fixed-font normalization', () => {
  it('rewrites font-family attributes to the fixed stack', () => {
    const out = normalizeSvgFontFamilies(
      '<svg><text font-family="Arial, sans-serif" x="1">hi</text></svg>'
    )
    expect(out).toContain(`font-family="${FIXED_SVG_FONT_STACK}"`)
    expect(out).not.toContain('Arial')
  })

  it('rewrites declarations inside style attributes without touching siblings', () => {
    const out = normalizeSvgFontFamilies(
      `<svg><text style="stroke:#000;font-family:'trebuchet ms',verdana,sans-serif;">hi</text></svg>`
    )
    expect(out).toContain('stroke:#000')
    expect(out).toContain(`font-family:${FIXED_SVG_FONT_STACK};`)
    expect(out).not.toContain('verdana')
  })

  it('rewrites declarations inside <style> blocks', () => {
    const out = normalizeSvgFontFamilies(
      '<svg><style>.t { font-family: "Helvetica Neue", Helvetica; fill: red }</style></svg>'
    )
    expect(out).toContain(`font-family: ${FIXED_SVG_FONT_STACK};`)
    expect(out).toContain('fill: red')
    expect(out).not.toContain('Helvetica')
  })

  it('leaves SVGs without font references byte-identical', () => {
    const bare = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"></rect></svg>'
    expect(normalizeSvgFontFamilies(bare)).toBe(bare)
  })
})

describe('svgToPng rasterization', () => {
  it('produces a bounded PNG with dimensions and checksum', async () => {
    const png = await svgToPng(CLEAN_SVG)
    expect([...png.buffer.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(png.width).toBeGreaterThan(0)
    expect(png.height).toBeGreaterThan(0)
    expect(png.density).toBe(SVG_TO_PNG_DEFAULT_DENSITY)
    expect(png.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('respects a custom density', async () => {
    const small = await svgToPng(CLEAN_SVG, { density: 96 })
    const large = await svgToPng(CLEAN_SVG, { density: 192 })
    expect(large.width).toBeGreaterThan(small.width)
  })

  it('rejects external references BEFORE the rasterizer runs', async () => {
    const error = await captureArtifactError(() =>
      svgToPng(
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"></image></svg>'
      )
    )
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.stage).toBe('svg-to-png')
  })

  it('rejects unsafe inline data before sharp rasterization', async () => {
    const payload = Buffer.from(
      '<svg><image href="file:///tmp/ppw202-private.png"/></svg>'
    ).toString('base64')
    const error = await captureArtifactError(() =>
      svgToPng(`<svg><image href="data:image/png;base64,${payload}"/></svg>`)
    )
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.stage).toBe('svg-to-png')
    expect(error.details?.external_refs).toHaveLength(1)
  })

  it('rejects SVG input above the rasterizer budget with PAYLOAD_LIMIT', async () => {
    const huge = `<svg xmlns="http://www.w3.org/2000/svg"><!--${'a'.repeat(MAX_SVG_INPUT_BYTES)}--></svg>`
    const error = await captureArtifactError(() => svgToPng(huge))
    expect(error.code).toBe('PAYLOAD_LIMIT')
    expect(error.details?.limit_bytes).toBe(MAX_SVG_INPUT_BYTES)
    expect(error.details?.actual_bytes).toBeGreaterThan(MAX_SVG_INPUT_BYTES)
    expect(error.details?.stage).toBe('svg_input')
  })

  it('maps rasterizer failures to SOURCE_INVALID with a bounded diagnostic', async () => {
    const error = await captureArtifactError(() => svgToPng('this is not an <svg> document at all'))
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.stage).toBe('sharp')
    expect(typeof error.details?.svg_error).toBe('string')
    expect((error.details?.svg_error as string).length).toBeLessThanOrEqual(301)
  })
})

describe('boundedSanitizedExcerpt', () => {
  it('strips markup, collapses control characters and truncates hard', () => {
    const out = boundedSanitizedExcerpt('<b>boom</b>\u0000\u0007  on\ttwo  lines   ok', 10)
    expect(out).toBe('boom on tw…')
    expect(out.length).toBeLessThanOrEqual(11)
  })
})
