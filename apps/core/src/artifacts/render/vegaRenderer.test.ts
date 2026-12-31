import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { chromium } from 'playwright'
import type { Browser, CDPSession } from 'playwright'
import { describe, expect, it, vi } from 'vitest'

import type { RenderInput } from '../ports'
import { ArtifactError } from '../types'
import { VegaRenderFailure, createVegaRendererAdapter, vegaSvgRenderer } from './vegaRenderer'
import type { VegaValidationIssue } from './vegaRenderer'

const ARTIFACT_TYPES = ['chart', 'diagram', 'document', 'presentation', 'page'] as const
const OUTPUT_FORMATS = ['svg', 'png', 'pdf', 'docx', 'pptx'] as const

const VALID_SPEC = {
  $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
  data: {
    values: [
      { a: 'A', b: 1 },
      { a: 'B', b: 3 },
    ],
  },
  mark: 'bar',
  encoding: { x: { field: 'a', type: 'nominal' }, y: { field: 'b', type: 'quantitative' } },
}

const CLEAN_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60" viewBox="0 0 80 60">' +
  '<rect width="80" height="60" fill="#ffffff"></rect>' +
  '<path d="M10 50L20 20" stroke="#4682b4" fill="none"></path>' +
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
    artifactType: 'chart',
    sourceJson: VALID_SPEC,
    format: 'svg',
    role: 'primary',
    revisionRef: '2f1d0b2a-5a6e-4b0a-9b1d-1c2d3e4f5a6b',
    owner_user_id: 'test-owner',
    ...overrides,
  }
}

const acceptAll = (): VegaValidationIssue[] => []

describe('vegaSvgRenderer adapter shape', () => {
  it('exposes the registry key and a callable render for the singleton', () => {
    expect(vegaSvgRenderer.key).toBe('vega-svg')
    expect(typeof vegaSvgRenderer.supports).toBe('function')
    expect(typeof vegaSvgRenderer.render).toBe('function')
  })

  it('supports chart→svg/png only (contract: never pdf/docx/pptx, never diagram)', () => {
    for (const type of ARTIFACT_TYPES) {
      for (const format of OUTPUT_FORMATS) {
        const expected = type === 'chart' && (format === 'svg' || format === 'png')
        expect([type, format, vegaSvgRenderer.supports(type, format)]).toEqual([
          type,
          format,
          expected,
        ])
      }
    }
  })
})

describe('vegaSvgRenderer pre-browser gates', () => {
  it('raises PAYLOAD_LIMIT above 256 KB before validator and browser run', async () => {
    let validatorCalls = 0
    let browserCalls = 0
    const adapter = createVegaRendererAdapter({
      validateSpec: () => {
        validatorCalls += 1
        return []
      },
      runVegaSvg: async () => {
        browserCalls += 1
        return CLEAN_SVG
      },
    })
    const hugeSpec = {
      mark: 'bar',
      data: {
        values: Array.from({ length: 30_000 }, (_unused, index) => ({
          index,
          pad: 'x'.repeat(30),
        })),
      },
    }
    const error = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: hugeSpec }))
    )
    expect(error.code).toBe('PAYLOAD_LIMIT')
    expect(error.details?.limit_bytes).toBe(256 * 1024)
    expect(Number(error.details?.actual_bytes)).toBeGreaterThan(256 * 1024)
    expect(error.details?.kind).toBe('chart_spec')
    expect(validatorCalls).toBe(0)
    expect(browserCalls).toBe(0)
  })

  it.each(['raw', 'vega_lite_spec'] as const)(
    'rejects external data URLs in the %s source with sanitized findings',
    async (shape) => {
      let validatorCalls = 0
      let browserCalls = 0
      const adapter = createVegaRendererAdapter({
        validateSpec: () => {
          validatorCalls += 1
          return []
        },
        runVegaSvg: async () => {
          browserCalls += 1
          return CLEAN_SVG
        },
      })
      const urlSpec = { ...VALID_SPEC, data: { url: 'https://evil.example/movies.json' } }
      const sourceJson = shape === 'raw' ? urlSpec : { vega_lite_spec: urlSpec }
      const error = await captureArtifactError(() => adapter.render(renderInput({ sourceJson })))
      expect(error.code).toBe('SOURCE_INVALID')
      expect(error.details?.external_data_urls).toEqual(['https://evil.example/movies.json'])
      expect(browserCalls).toBe(0)
      expect(validatorCalls).toBe(0)

      const nested = {
        layer: [{ data: { url: '//cdn.example/a.json' } }, { data: { values: [{ a: 1 }] } }],
      }
      const nestedError = await captureArtifactError(() =>
        adapter.render(renderInput({ sourceJson: nested }))
      )
      expect(nestedError.details?.external_data_urls).toEqual(['//cdn.example/a.json'])
    }
  )

  it('reports at most five offending URLs and tolerates data: URIs', async () => {
    const many = {
      mark: 'bar',
      data: { values: [{ a: 1 }] },
      extra: Array.from({ length: 8 }, (_unused, i) => ({ url: `https://evil.example/${i}.json` })),
    }
    const error = await captureArtifactError(() =>
      createVegaRendererAdapter({
        validateSpec: acceptAll,
        runVegaSvg: async () => CLEAN_SVG,
      }).render(renderInput({ sourceJson: many }))
    )
    expect(error.details?.external_data_urls).toHaveLength(5)
    const inline = {
      mark: 'bar',
      data: { values: [{ img: 'data:image/png;base64,iVBORw0KGgo=' }] },
    }
    await expect(
      createVegaRendererAdapter({
        validateSpec: acceptAll,
        runVegaSvg: async () => CLEAN_SVG,
      }).render(renderInput({ sourceJson: inline }))
    ).resolves.toBeTruthy()
  })

  it('bounds and sanitizes validation findings for ANY validator port', async () => {
    let browserCalls = 0
    const noisyIssues = Array.from(
      { length: 12 },
      (_unused, index): VegaValidationIssue => ({
        path: `#/mark/${index}`,
        message: `<b>schema failure</b> ${'y'.repeat(400)}`,
      })
    )
    const adapter = createVegaRendererAdapter({
      validateSpec: () => noisyIssues,
      runVegaSvg: async () => {
        browserCalls += 1
        return CLEAN_SVG
      },
    })
    const error = await captureArtifactError(() => adapter.render(renderInput()))
    expect(error.code).toBe('SOURCE_INVALID')
    const reported = error.details?.validation_errors as Array<{ path: string; message: string }>
    expect(reported).toHaveLength(8)
    expect(reported[0].message).not.toContain('<b>')
    expect(reported[0].message.length).toBeLessThanOrEqual(301)
    expect(String(error.message)).toContain('12 error(s)')
    expect(browserCalls).toBe(0)
  })

  it('rejects wrong source shapes with SOURCE_INVALID', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => CLEAN_SVG,
    })
    const stringy = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: 'plain text' }))
    )
    expect(stringy.code).toBe('SOURCE_INVALID')
    expect(stringy.details?.received).toBe('string')
    const listy = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: [1, 2] }))
    )
    expect(listy.details?.received).toBe('array')
  })

  it('refuses unsupported type/format pairs with OUTPUT_UNSUPPORTED', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => CLEAN_SVG,
    })
    const diagram = await captureArtifactError(() =>
      adapter.render(renderInput({ artifactType: 'diagram' }))
    )
    expect(diagram.code).toBe('OUTPUT_UNSUPPORTED')
    const pdf = await captureArtifactError(() => adapter.render(renderInput({ format: 'pptx' })))
    expect(pdf.code).toBe('OUTPUT_UNSUPPORTED')
  })
})

describe('vegaSvgRenderer real browser validation', () => {
  it('PPW-202-T03 interrupts actual renderer work at the watchdog and cleans owned browser files', async () => {
    const source = (length: number) => ({
      ...VALID_SPEC,
      data: { values: [{ value: `${'a'.repeat(length)}!` }] },
      transform: [{ calculate: 'test(regexp("^(a+)+$"), datum.value)', as: 'matched' }],
      mark: 'text',
      encoding: { text: { field: 'matched', type: 'nominal' } },
    })
    // Prove the same expression is accepted and evaluated before using its slow input.
    const small = await createVegaRendererAdapter().render(renderInput({ sourceJson: source(4) }))
    expect(small.buffer.toString('utf8')).toMatch(/>false<\/text>/u)

    const directory = await mkdtemp(join(tmpdir(), 'ppw202-watchdog-'))
    const previousTmpdir = process.env.TMPDIR
    const realLaunch = chromium.launch.bind(chromium)
    let browser: Browser | undefined
    let session: CDPSession | undefined
    let profile = ''
    let launchedAt = 0
    let outcome: Promise<unknown> | undefined
    process.env.TMPDIR = directory
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (options) => {
      browser = await realLaunch(options)
      session = await browser.newBrowserCDPSession()
      const commandLine = await session.send('Browser.getBrowserCommandLine')
      profile =
        commandLine.arguments
          .find((argument) => argument.startsWith('--user-data-dir='))
          ?.slice('--user-data-dir='.length) ?? ''
      launchedAt = performance.now()
      return browser
    })
    try {
      outcome = createVegaRendererAdapter()
        .render(renderInput({ sourceJson: source(44) }))
        .then(
          () => null,
          (error: unknown) => error
        )
      let processes: Array<{ type: string; id: number; cpuTime: number }> = []
      await vi.waitFor(
        async () => {
          expect(session).toBeDefined()
          if (!session) return
          processes = (await session.send('SystemInfo.getProcessInfo')).processInfo
          expect(processes.some((process) => process.type === 'renderer')).toBe(true)
        },
        { timeout: 5_000, interval: 100 }
      )
      const renderer = processes.find((process) => process.type === 'renderer')!
      const browserProcess = processes.find((process) => process.type === 'browser')!
      expect(browserProcess).toBeDefined()
      // CPU growth in the actual renderer distinguishes ongoing work from a Node-side wait.
      await vi.waitFor(
        async () => {
          const current = (await session!.send('SystemInfo.getProcessInfo')).processInfo
          expect(current.find((process) => process.id === renderer.id)?.cpuTime).toBeGreaterThan(
            renderer.cpuTime
          )
        },
        { timeout: 5_000, interval: 100 }
      )
      expect(profile.startsWith(`${directory}/playwright_chromiumdev_profile-`)).toBe(true)
      expect(await readdir(directory)).toEqual(
        expect.arrayContaining([
          basename(profile),
          expect.stringMatching(/^playwright-artifacts-/u),
        ])
      )

      const error = await outcome
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('Vega render exceeded its 20000 ms kill boundary')
      expect(performance.now() - launchedAt).toBeGreaterThanOrEqual(20_000)
      expect(browser!.isConnected()).toBe(false)
      // Playwright removes its directories after process exit, which can follow disconnect.
      await vi.waitFor(
        async () => {
          for (const { id } of [browserProcess, renderer]) {
            const state = await readFile(`/proc/${id}/stat`, 'utf8').catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return undefined
                throw error
              }
            )
            if (state !== undefined) expect(state).toMatch(/^\d+ \(.+\) Z /u)
          }
          expect(await readdir(directory)).toEqual([])
        },
        { timeout: 5_000, interval: 100 }
      )
    } finally {
      await browser?.close().catch(() => undefined)
      await outcome
      launch.mockRestore()
      if (previousTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmpdir
      await rm(directory, { recursive: true, force: true })
    }
  }, 40_000)

  it('rejects malformed specs with bounded SOURCE_INVALID evidence and renders valid specs', async () => {
    const adapter = createVegaRendererAdapter()
    const invalidSpec = {
      ...VALID_SPEC,
      encoding: { x: { field: 'a', type: 'not-a-vega-type' } },
    }
    const error = await captureArtifactError(() =>
      adapter.render(renderInput({ sourceJson: invalidSpec }))
    )
    expect(error.code).toBe('SOURCE_INVALID')
    const issues = error.details?.validation_errors as Array<{ path: string; message: string }>
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('spec')
    expect(issues[0].message.length).toBeLessThanOrEqual(300)
    expect(error.details?.reported_at_most).toBe(8)

    const rendered = await adapter.render(renderInput())
    expect(rendered.mime).toBe('image/svg+xml')
    expect(rendered.buffer.toString('utf8')).toContain('<svg')
  })
  it('PPW-202-T01 preserves canonical chart labels, values and provenance through the actual Vega renderer', async () => {
    const source = {
      ...VALID_SPEC,
      title: {
        text: 'Pinned chart values',
        subtitle: 'Source: PPW-202 canonical chart',
      },
    }
    const sourceJson = { vega_lite_spec: source }
    const serializedSource = JSON.stringify(source)
    const serializedWrapper = JSON.stringify(sourceJson)
    const input = renderInput({ sourceJson })
    const rendered = await createVegaRendererAdapter().render(input)
    const svg = rendered.buffer.toString('utf8')

    expect(rendered.mime).toBe('image/svg+xml')
    expect(svg).toContain('<svg')
    for (const label of ['A', 'B', source.title.text, source.title.subtitle]) {
      expect(svg).toMatch(
        new RegExp(`<(?:text|tspan)\\b[^>]*>\\s*${label}\\s*</(?:text|tspan)>`, 'u')
      )
    }
    expect(svg).toMatch(/\baria-label="a:\s*A;\s*b:\s*1"/u)
    expect(svg).toMatch(/\baria-label="a:\s*B;\s*b:\s*3"/u)
    expect(rendered.evidence).toMatchObject({
      renderer: 'vega-svg',
      revision_ref: input.revisionRef,
      role: input.role,
      source_bytes: Buffer.byteLength(serializedSource, 'utf8'),
      source_sha256: createHash('sha256').update(serializedSource, 'utf8').digest('hex'),
      svg_bytes: rendered.buffer.byteLength,
    })
    expect(JSON.stringify(source)).toBe(serializedSource)
    expect(JSON.stringify(sourceJson)).toBe(serializedWrapper)
  })

  it.each(['http', 'file'] as const)(
    'PPW-202-T04 refuses an inline %s image reference after the actual browser render',
    async (resource) => {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      )
      let requests = 0
      const server =
        resource === 'http'
          ? createServer((_request, response) => {
              requests += 1
              response.writeHead(200, { 'Content-Type': 'image/png' })
              response.end(png)
            })
          : undefined
      const directory =
        resource === 'file' ? await mkdtemp(join(tmpdir(), 'ppw202-egress-')) : undefined
      try {
        let canaryUrl: string
        let canaryAtime: number | undefined
        if (server) {
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
          })
          const address = server.address()
          if (address === null || typeof address === 'string') {
            throw new Error('expected an ephemeral loopback listener')
          }
          canaryUrl = `http://127.0.0.1:${address.port}/canary.png`
        } else if (directory) {
          const file = join(directory, 'canary.png')
          await writeFile(file, png)
          const past = new Date('2000-01-01T00:00:00Z')
          await utimes(file, past, past)
          const beforeRead = (await stat(file)).atimeMs
          // Prove ordinary reads are observable on this filesystem before probing Chromium.
          expect(await readFile(file)).toEqual(png)
          expect((await stat(file)).atimeMs).toBeGreaterThan(beforeRead)
          await utimes(file, past, past)
          canaryAtime = (await stat(file)).atimeMs
          canaryUrl = pathToFileURL(file).href
        } else {
          throw new Error('expected an image canary fixture')
        }
        const sourceJson = {
          $schema: VALID_SPEC.$schema,
          data: { values: [{ uri: canaryUrl, x: 0, y: 0 }] },
          mark: { type: 'image', width: 1, height: 1 },
          encoding: {
            url: { field: 'uri', type: 'nominal' },
            x: { field: 'x', type: 'quantitative' },
            y: { field: 'y', type: 'quantitative' },
          },
        }
        const serialized = JSON.stringify(sourceJson)
        const error = await captureArtifactError(() =>
          createVegaRendererAdapter().render(renderInput({ sourceJson }))
        )
        expect(error.code).toBe('SOURCE_INVALID')
        expect(error.details?.stage).toBe('vega-svg')
        // Vega serializes file URLs as absolute paths in the SVG image reference.
        const expectedReference = resource === 'file' ? fileURLToPath(canaryUrl) : canaryUrl
        expect(error.details?.external_refs).toEqual([expectedReference])
        expect(JSON.stringify(sourceJson)).toBe(serialized)
        if (server) expect(requests).toBe(0)
        // This measures this canary's atime, not general filesystem/syscall isolation.
        if (directory) expect((await stat(join(directory, 'canary.png'))).atimeMs).toBe(canaryAtime)
      } finally {
        if (server?.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
          })
        }
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    }
  )
})

describe('vegaSvgRenderer browser seam and output', () => {
  it.each(['raw', 'spec', 'vega_lite_spec'] as const)(
    'forwards a source-order copy of monthly categories from the %s source',
    async (shape) => {
      const source = Object.freeze({
        ...VALID_SPEC,
        data: Object.freeze({
          values: Object.freeze([
            Object.freeze({ month: 'Jän', value: 1 }),
            Object.freeze({ month: 'Feb', value: 2 }),
            Object.freeze({ month: 'Mär', value: 3 }),
          ]),
        }),
        encoding: Object.freeze({
          x: Object.freeze({ field: 'month', type: 'nominal' }),
          y: Object.freeze({ field: 'value', type: 'quantitative' }),
        }),
      })
      let validatedSpec: unknown
      let renderedSpec: unknown
      const adapter = createVegaRendererAdapter({
        validateSpec: (spec) => {
          validatedSpec = spec
          return []
        },
        runVegaSvg: async (spec) => {
          renderedSpec = spec
          return CLEAN_SVG
        },
      })
      const serialized = JSON.stringify(source)
      const sourceJson = shape === 'raw' ? source : Object.freeze({ [shape]: source })
      const result = await adapter.render(renderInput({ sourceJson }))
      expect(renderedSpec).toEqual({
        ...source,
        encoding: { ...source.encoding, x: { ...source.encoding.x, sort: null } },
      })
      expect(validatedSpec).toBe(renderedSpec)
      expect(renderedSpec).not.toBe(source)
      expect(JSON.stringify(source)).toBe(serialized)
      expect(result.evidence?.source_sha256).toBe(
        createHash('sha256').update(serialized, 'utf8').digest('hex')
      )
      expect(result.evidence?.source_bytes).toBe(Buffer.byteLength(serialized, 'utf8'))
    }
  )

  it.each(['raw', 'spec', 'vega_lite_spec'] as const)(
    'passes the inner %s source to validation and rendering',
    async (shape) => {
      let validatedSpec: unknown
      let renderedSpec: unknown
      const adapter = createVegaRendererAdapter({
        validateSpec: (spec) => {
          validatedSpec = spec
          return []
        },
        runVegaSvg: async (spec) => {
          renderedSpec = spec
          return CLEAN_SVG
        },
      })
      const sourceJson = shape === 'raw' ? VALID_SPEC : { [shape]: VALID_SPEC }
      await adapter.render(renderInput({ sourceJson }))
      expect(validatedSpec).toBe(VALID_SPEC)
      expect(renderedSpec).toBe(VALID_SPEC)
    }
  )

  it('maps embed-phase failures to a sanitized SOURCE_INVALID', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => {
        throw new VegaRenderFailure('embed', '<tt>Runtime error:</tt> undefined is not a function')
      },
    })
    const error = await captureArtifactError(() => adapter.render(renderInput()))
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.phase).toBe('embed')
    expect(String(error.details?.message_excerpt)).not.toContain('<tt>')
  })

  it('keeps load-phase failures as infrastructure errors', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => {
        throw new VegaRenderFailure('load', 'bundle not resolvable')
      },
    })
    await expect(adapter.render(renderInput())).rejects.toBeInstanceOf(VegaRenderFailure)
  })

  it('screens the produced SVG for external resources before returning it', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => '<svg><image href="http://evil.example/steal.png"></image></svg>',
    })
    const error = await captureArtifactError(() => adapter.render(renderInput()))
    expect(error.code).toBe('SOURCE_INVALID')
    expect(error.details?.external_refs).toEqual(['http://evil.example/steal.png'])
  })

  it.each(['svg', 'png'] as const)(
    'rejects unsafe inline data before the %s export',
    async (format) => {
      const payload = Buffer.from(
        '<svg><image href="https://evil.example/probe.png"/></svg>'
      ).toString('base64')
      const adapter = createVegaRendererAdapter({
        validateSpec: acceptAll,
        runVegaSvg: async () => `<svg><image href="data:image/png;base64,${payload}"/></svg>`,
      })
      const error = await captureArtifactError(() => adapter.render(renderInput({ format })))
      expect(error.code).toBe('SOURCE_INVALID')
      expect(error.details?.stage).toBe('vega-svg')
      expect(error.details?.external_refs).toHaveLength(1)
    }
  )

  it('returns the SVG snapshot with bounded evidence', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => CLEAN_SVG,
    })
    const rendered = await adapter.render(renderInput())
    expect(rendered.mime).toBe('image/svg+xml')
    expect(rendered.buffer.toString('utf8')).toBe(CLEAN_SVG)
    expect(rendered.evidence?.renderer).toBe('vega-svg')
    expect(rendered.evidence?.revision_ref).toBe('2f1d0b2a-5a6e-4b0a-9b1d-1c2d3e4f5a6b')
    expect(rendered.evidence?.source_sha256).toBe(
      createHash('sha256').update(JSON.stringify(VALID_SPEC), 'utf8').digest('hex')
    )
    expect(rendered.evidence?.source_bytes).toBe(
      Buffer.byteLength(JSON.stringify(VALID_SPEC), 'utf8')
    )
  })

  it('renders the PNG slot through the shared svgToPng seam', async () => {
    const adapter = createVegaRendererAdapter({
      validateSpec: acceptAll,
      runVegaSvg: async () => CLEAN_SVG,
    })
    const rendered = await adapter.render(renderInput({ format: 'png' }))
    expect(rendered.mime).toBe('image/png')
    expect([...rendered.buffer.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(Number(rendered.evidence?.width)).toBeGreaterThan(0)
    expect(String(rendered.evidence?.png_sha256)).toMatch(/^[0-9a-f]{64}$/)
  })
})
