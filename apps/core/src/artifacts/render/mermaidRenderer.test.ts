import { createHash } from 'node:crypto'

import { chromium } from 'playwright'
import { describe, expect, it, vi } from 'vitest'

import type { RenderInput } from '../ports'
import { ArtifactError } from '../types'
import {
  MermaidRenderFailure,
  buildMermaidParseEvidence,
  createMermaidRendererAdapter,
  mermaidSvgRenderer,
  validateMermaidSource,
} from './mermaidRenderer'

const ARTIFACT_TYPES = ['chart', 'diagram', 'document', 'presentation', 'page'] as const
const OUTPUT_FORMATS = ['svg', 'png', 'pdf', 'docx', 'pptx'] as const

const VALID_SOURCE = ['flowchart TD', '  A[Start] --> B[Done]'].join('\n')

const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40">' +
  '<rect width="120" height="40" fill="#ffffff"></rect>' +
  '<text x="4" y="12" font-family="trebuchet ms">Start</text>' +
  '</svg>'

async function captureArtifactError(operation: () => Promise<unknown>): Promise<ArtifactError> {
  try {
    await operation()
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactError)
    return error as ArtifactError
  }
  throw new Error('expected the render call to throw an ArtifactError')
}

function renderInput(overrides: Partial<RenderInput> = {}): RenderInput {
  return {
    tenantId: 'tenant-1',
    owner_user_id: 'test-owner',
    artifactType: 'diagram',
    sourceJson: VALID_SOURCE,
    format: 'svg',
    role: 'primary',
    revisionRef: '2f1d0b2a-5a6e-4b0a-9b1d-1c2d3e4f5a6b',
    ...overrides,
  }
}

describe('mermaidSvgRenderer adapter shape', () => {
  it('exposes the registry key and a callable render for the singleton', () => {
    expect(mermaidSvgRenderer.key).toBe('mermaid-svg')
    expect(typeof mermaidSvgRenderer.supports).toBe('function')
    expect(typeof mermaidSvgRenderer.render).toBe('function')
  })

  it('supports diagram→svg/png only (contract: never pdf/docx/pptx, never chart)', () => {
    for (const type of ARTIFACT_TYPES) {
      for (const format of OUTPUT_FORMATS) {
        const expected = type === 'diagram' && (format === 'svg' || format === 'png')
        expect([type, format, mermaidSvgRenderer.supports(type, format)]).toEqual([
          type,
          format,
          expected,
        ])
      }
    }
  })
})

describe('mermaidSvgRenderer source gates (no Chromium needed)', () => {
  it('refuses source directives before creation parsing and legacy exports while allowing ordinary comments', async () => {
    const source = 'flowchart TD\n%%{init: {"themeCSS": ".node { opacity: 0 }"}}%%\n  A --> B'
    const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('must not launch'))
    const runMermaidSvg = vi.fn(async () => CLEAN_SVG)
    const adapter = createMermaidRendererAdapter({ runMermaidSvg })
    try {
      const errors = [await captureArtifactError(() => validateMermaidSource(source))]
      for (const format of ['svg', 'png'] as const) {
        errors.push(
          await captureArtifactError(() =>
            adapter.render(renderInput({ sourceJson: { mermaid: source }, format }))
          )
        )
      }
      for (const error of errors) {
        expect(error.code).toBe('SOURCE_INVALID')
        expect(error.message).toContain('Mermaid directives are not allowed')
        expect(error.message).toContain('Remove the %%{...}%% directive')
      }
      expect(launch).not.toHaveBeenCalled()
      expect(runMermaidSvg).not.toHaveBeenCalled()

      const commentSource = 'flowchart TD\n%% ordinary comment\n  A --> B'
      await adapter.render(renderInput({ sourceJson: commentSource }))
      expect(runMermaidSvg).toHaveBeenCalledWith(commentSource, { renderId: expect.any(String) })
    } finally {
      launch.mockRestore()
    }
  })

  it.each([
    ['LF', '---\nconfig:\n  themeCSS: ".node { opacity: 0 }"\n---\nflowchart TD\n  A --> B'],
    [
      'BOM, whitespace and CRLF',
      '\uFEFF \t---\r\nconfig:\r\n  themeCSS: ".node { opacity: 0 }"\r\n \t---\r\nflowchart TD\r\n  A --> B',
    ],
  ])(
    'refuses frontmatter with %s before creation parsing or export rendering',
    async (_variant, source) => {
      const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('must not launch'))
      const runMermaidSvg = vi.fn(async () => CLEAN_SVG)
      const adapter = createMermaidRendererAdapter({ runMermaidSvg })
      try {
        const creationError = await captureArtifactError(() => validateMermaidSource(source))
        const exportError = await captureArtifactError(() =>
          adapter.render(renderInput({ sourceJson: { mermaid: source } }))
        )
        for (const error of [creationError, exportError]) {
          expect(error.code).toBe('SOURCE_INVALID')
          expect(error.message).toContain('frontmatter')
          expect(error.message).toContain('Remove the leading --- block')
        }
        expect(launch).not.toHaveBeenCalled()
        expect(runMermaidSvg).not.toHaveBeenCalled()
      } finally {
        launch.mockRestore()
      }
    }
  )

  it.each([
    'flowchart TD\n  A[---] --> B[Done]',
    'sequenceDiagram\n  Alice->>Bob: ---',
    'erDiagram\n  CUSTOMER ||--o{ ORDER : "---"',
  ])('passes plain diagram text and ordinary dash labels to the renderer: %s', async (source) => {
    const runMermaidSvg = vi.fn(async () => CLEAN_SVG)
    const adapter = createMermaidRendererAdapter({ runMermaidSvg })

    await adapter.render(renderInput({ sourceJson: source }))

    expect(runMermaidSvg).toHaveBeenCalledWith(source, { renderId: expect.any(String) })
  })

  it('raises PAYLOAD_LIMIT above 256 KB before the browser seam runs', async () => {
    let browserCalls = 0
    const adapter = createMermaidRendererAdapter({
      runMermaidSvg: async () => {
        browserCalls += 1
        return CLEAN_SVG
      },
    })
    const huge = `flowchart TD\n${'A'.repeat(256 * 1024)}`
    const error = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: huge }))
    )
    expect(error.code).toBe('PAYLOAD_LIMIT')
    expect(error.details?.limit_bytes).toBe(256 * 1024)
    expect(error.details?.actual_bytes).toBeGreaterThan(256 * 1024)
    expect(browserCalls).toBe(0)
  })

  it('rejects blank sources and wrong shapes with SOURCE_INVALID', async () => {
    const adapter = createMermaidRendererAdapter({ runMermaidSvg: async () => CLEAN_SVG })
    const blank = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: '  \n\t  ' }))
    )
    expect(blank.code).toBe('SOURCE_INVALID')
    const numeric = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: 42 }))
    )
    expect(numeric.code).toBe('SOURCE_INVALID')
    expect(numeric.details?.received).toBe('number')
  })

  it('accepts a wrapper object carrying the text', async () => {
    const adapter = createMermaidRendererAdapter({ runMermaidSvg: async () => CLEAN_SVG })
    const rendered = await adapter.render(renderInput({ sourceJson: { text: VALID_SOURCE } }))
    expect(rendered.mime).toBe('image/svg+xml')
  })

  it('refuses unsupported type/format pairs with OUTPUT_UNSUPPORTED', async () => {
    const adapter = createMermaidRendererAdapter({ runMermaidSvg: async () => CLEAN_SVG })
    const error = await captureArtifactError(() =>
      adapter.render(renderInput({ artifactType: 'chart' }))
    )
    expect(error.code).toBe('OUTPUT_UNSUPPORTED')
    const pdf = await captureArtifactError(() => adapter.render(renderInput({ format: 'pdf' })))
    expect(pdf.code).toBe('OUTPUT_UNSUPPORTED')
  })
})

describe('mermaidSvgRenderer SOURCE_INVALID finding bounds', () => {
  const TWELVE_LINES = Array.from(
    { length: 12 },
    (_unused, index) => `line-${index + 1}-content`
  ).join('\n')

  it('bounds the finding to the error line plus at most 5 sanitized context lines', async () => {
    const adapter = createMermaidRendererAdapter({
      runMermaidSvg: async () => {
        throw new MermaidRenderFailure(
          'parse',
          'Parse error on line 8:\n<b>got </b>"XYZ" — Expecting got ABC'
        )
      },
    })
    const error = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: TWELVE_LINES }))
    )
    expect(error.code).toBe('SOURCE_INVALID')
    const details = error.details as Record<string, unknown>
    expect(details.phase).toBe('parse')
    expect(details.line_number).toBe(8)
    const context = details.context as Array<{ line_number: number; text: string }>
    expect(context.length).toBeLessThanOrEqual(5)
    expect(context.map((entry) => entry.line_number)).toEqual([5, 6, 7, 9, 10])
    for (const entry of context) {
      expect(entry.text.length).toBeLessThanOrEqual(161)
    }
    expect(String(details.error_line)).toBe('line-8-content')
    expect(String(details.message_excerpt)).not.toContain('<b>')
  })

  it('stays line-free when the parser message carries no line hint', () => {
    const evidence = buildMermaidParseEvidence(
      VALID_SOURCE,
      new MermaidRenderFailure('render', 'TypeError: reading x')
    )
    expect(evidence.phase).toBe('render')
    expect(evidence.line_number).toBeUndefined()
    expect(evidence.message_excerpt).toBe('TypeError: reading x')
  })

  it('maps render-phase failures to SOURCE_INVALID, load-phase stays infrastructure', async () => {
    const renderAdapter = createMermaidRendererAdapter({
      runMermaidSvg: async () => {
        throw new MermaidRenderFailure(
          'render',
          'Runtime error: <i>undefined is not a function</i> on line 2'
        )
      },
    })
    const error = await captureArtifactError(() =>
      renderAdapter.render(renderInput({ sourceJson: TWELVE_LINES }))
    )
    expect(error.code).toBe('SOURCE_INVALID')
    expect((error.details as Record<string, unknown>).phase).toBe('render')

    const loadAdapter = createMermaidRendererAdapter({
      runMermaidSvg: async () => {
        throw new MermaidRenderFailure('load', 'bundle missing')
      },
    })
    await expect(loadAdapter.render(renderInput())).rejects.toBeInstanceOf(MermaidRenderFailure)
  })

  it('rejects produced SVGs that reference external resources', async () => {
    const adapter = createMermaidRendererAdapter({
      runMermaidSvg: async () =>
        '<svg><image xlink:href="https://evil.example/x.png"></image></svg>',
    })
    const error = await captureArtifactError(() => adapter.render(renderInput()))
    expect(error.code).toBe('SOURCE_INVALID')
    expect((error.details as Record<string, unknown>).external_refs).toEqual([
      'https://evil.example/x.png',
    ])
  })
})

describe('mermaidSvgRenderer output', () => {
  it.each([
    { family: 'flowchart', source: VALID_SOURCE, labels: ['Start', 'Done'] },
    {
      family: 'sequence',
      source:
        'sequenceDiagram\n  participant Buyer\n  participant Service\n  Buyer->>Service: Placed\n  Service-->>Buyer: Accepted',
      labels: ['Buyer', 'Service', 'Placed', 'Accepted'],
    },
    {
      family: 'ER',
      source:
        'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  CUSTOMER {\n    int id PK\n    string name\n  }\n  ORDER {\n    int id PK\n    int customer_id FK\n  }',
      labels: ['CUSTOMER', 'ORDER', 'places'],
    },
  ])(
    'PPW-201-T01 renders $family with the actual bundled Mermaid renderer',
    async ({ source, labels }) => {
      const input = renderInput({ sourceJson: { mermaid: source } })
      const rendered = await createMermaidRendererAdapter().render(input)
      const svg = rendered.buffer.toString('utf8')
      const viewBox = /<svg\b[^>]*\bviewBox="([^"]+)"/u
        .exec(svg)?.[1]
        .trim()
        .split(/\s+/u)
        .map(Number)

      expect(rendered.mime).toBe('image/svg+xml')
      expect(viewBox).toHaveLength(4)
      expect(viewBox?.[2]).toBeGreaterThan(0)
      expect(viewBox?.[3]).toBeGreaterThan(0)
      expect(svg).toMatch(/<(?:path|rect|line|polygon|circle)\b/u)
      for (const label of labels) expect(svg).toMatch(new RegExp(`>\\s*${label}\\s*<`, 'u'))
      expect(rendered.evidence).toMatchObject({
        renderer: 'mermaid-svg',
        revision_ref: input.revisionRef,
        source_bytes: Buffer.byteLength(source, 'utf8'),
        source_sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
        svg_bytes: rendered.buffer.byteLength,
      })
    }
  )

  it.each([
    {
      attack: 'click callback',
      source: `${VALID_SOURCE}\n  click A ppw201Attack "Run callback"`,
    },
    {
      attack: 'click external href',
      source: `${VALID_SOURCE}\n  click A href "https://evil.example/ppw201" "Open external link"`,
    },
    {
      attack: 'HTML label with an external image and event handler',
      source:
        "flowchart TD\n  A[\"<img src='https://evil.example/ppw201.png' onerror='ppw201Attack()'><b>Start</b>\"] --> B[Done]",
    },
    {
      attack: 'markdown link label',
      source:
        'flowchart TD\n  A["`[Start](/admin/delete)`"] --> B["`[Done](https://evil.example/)`"]',
    },
  ])(
    'PPW-201-T02 rejects or makes $attack inert with the actual bundled Mermaid renderer',
    async ({ source }) => {
      const input = renderInput({ sourceJson: { mermaid: source } })
      const rendered = await createMermaidRendererAdapter()
        .render(input)
        .catch((error: unknown) => {
          expect(error).toBeInstanceOf(ArtifactError)
          expect((error as ArtifactError).code).toBe('SOURCE_INVALID')
          return null
        })
      if (rendered === null) return

      const svg = rendered.buffer.toString('utf8')
      expect(rendered.mime).toBe('image/svg+xml')
      expect(svg).toMatch(/<svg\b/u)
      expect(svg).not.toMatch(/<(?:script|a|image|foreignObject)\b/iu)
      for (const tag of svg.match(/<[^>]+>/gu) ?? []) {
        expect(tag).not.toMatch(/\son[\w:-]+\s*=/iu)
        expect(tag).not.toMatch(
          /\s(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|file:|data:|javascript:)/iu
        )
      }
      expect(rendered.evidence).toMatchObject({
        renderer: 'mermaid-svg',
        revision_ref: input.revisionRef,
        source_bytes: Buffer.byteLength(source, 'utf8'),
        source_sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
        svg_bytes: rendered.buffer.byteLength,
      })
    }
  )

  it('writes literal colours that the PNG rasterizer understands', async () => {
    const rendered = await createMermaidRendererAdapter().render(renderInput())
    const svg = rendered.buffer.toString('utf8')
    expect(svg).toMatch(/fill="#[0-9a-f]{6}"/iu)
    expect(svg).not.toMatch(/var\(--|color-mix\(/u)
  })

  it.each(['svg', 'png'] as const)(
    'rejects unsafe inline data before the %s export',
    async (format) => {
      const payload = Buffer.from(
        '<svg><image href="file:///tmp/ppw202-private.png"/></svg>'
      ).toString('base64')
      const adapter = createMermaidRendererAdapter({
        runMermaidSvg: async () => `<svg><image href="data:image/png;base64,${payload}"/></svg>`,
      })
      const error = await captureArtifactError(() => adapter.render(renderInput({ format })))
      expect(error.code).toBe('SOURCE_INVALID')
      expect(error.details?.stage).toBe('mermaid-svg')
      expect(error.details?.external_refs).toHaveLength(1)
    }
  )

  it('returns the SVG snapshot with bounded evidence', async () => {
    const adapter = createMermaidRendererAdapter({ runMermaidSvg: async () => CLEAN_SVG })
    const rendered = await adapter.render(renderInput())
    expect(rendered.mime).toBe('image/svg+xml')
    expect(rendered.buffer.toString('utf8')).toBe(CLEAN_SVG)
    const evidence = rendered.evidence as Record<string, unknown>
    expect(evidence.renderer).toBe('mermaid-svg')
    expect(evidence.revision_ref).toBe('2f1d0b2a-5a6e-4b0a-9b1d-1c2d3e4f5a6b')
    expect(evidence.role).toBe('primary')
    expect(evidence.source_bytes).toBe(Buffer.byteLength(VALID_SOURCE, 'utf8'))
    expect(evidence.source_sha256).toBe(
      createHash('sha256').update(VALID_SOURCE, 'utf8').digest('hex')
    )
  })

  it('renders the PNG slot through the shared svgToPng seam', async () => {
    const adapter = createMermaidRendererAdapter({ runMermaidSvg: async () => CLEAN_SVG })
    const rendered = await adapter.render(renderInput({ format: 'png' }))
    expect(rendered.mime).toBe('image/png')
    expect([...rendered.buffer.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    const evidence = rendered.evidence as Record<string, unknown>
    expect(Number(evidence.width)).toBeGreaterThan(0)
    expect(Number(evidence.height)).toBeGreaterThan(0)
    expect(String(evidence.png_sha256)).toMatch(/^[0-9a-f]{64}$/)
  })
})
