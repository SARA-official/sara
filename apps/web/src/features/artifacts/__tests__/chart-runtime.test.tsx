/** Actual ChartViewer → Vega Embed runtime, with CSP's dynamic-code prohibition simulated. */
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Result as VegaEmbedResult } from 'vega-embed/build/embed'

// Same shipped declarations as the app's vega-embed shim; runtime imports stay bare.
type VegaEmbedModule = typeof import('vega-embed/build/embed')

import { ChartViewer } from '../ChartViewer'
import { acceptedChartFixtures, forgedUrlChartFixture } from '../__fixtures__/chart-viewer'
import type { ArtifactRevisionRead } from '../types'
import { artifactParams, renderWithIntl } from './harness'

const runtime = vi.hoisted(() => ({
  embed: null as VegaEmbedModule['default'] | null,
  result: null as VegaEmbedResult | null,
  error: null as unknown,
  blocked: [] as string[],
  calls: 0,
  selection: null as { field: string; value: string } | null,
}))

vi.mock('../data/artifact-revision', () => ({
  useArtifactRevision: () => ({ data: undefined, isError: false }),
}))

vi.mock('vega-embed', () => ({
  default: async (...args: Parameters<VegaEmbedModule['default']>) => {
    runtime.calls += 1
    const nativeFunction = globalThis.Function
    const refuse = () => {
      runtime.blocked.push('dynamic Function')
      throw new EvalError('CSP disallows dynamic Function')
    }
    // Preserve Function.prototype/instanceof: Embed uses it to recognize the viewer's patch.
    vi.stubGlobal('Function', new Proxy(nativeFunction, { apply: refuse, construct: refuse }))
    try {
      const result = await runtime.embed!(...args)
      if (
        runtime.selection &&
        result.vgSpec.signals?.some((signal) => signal.name === 'picked_tuple')
      ) {
        await result.view
          .signal('picked_tuple', {
            unit: '',
            fields: [{ type: 'E', field: runtime.selection.field }],
            values: [runtime.selection.value],
          })
          .runAsync()
      }
      runtime.result = result
      return result
    } catch (error) {
      runtime.error = error
      throw error
    } finally {
      vi.stubGlobal('Function', nativeFunction)
    }
  },
}))

beforeAll(async () => {
  // Load modules before blocking Function, so the test measures chart evaluation, not the loader.
  await import('vega')
  runtime.embed = (await vi.importActual<VegaEmbedModule>('vega-embed')).default
})

beforeEach(() => {
  runtime.result = null
  runtime.error = null
  runtime.blocked = []
  runtime.calls = 0
  runtime.selection = { field: 'month', value: '2025-01' }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.querySelectorAll('[id^="sara-chart-tooltip-"]').forEach((element) => element.remove())
})

function fixtureRead(source: Record<string, unknown>, title: string): ArtifactRevisionRead {
  const params = artifactParams()
  if (params.artifact_ref === null) throw new Error('The fixture requires an artifact reference')
  return {
    receipt: {
      artifact_ref: params.artifact_ref,
      revision_ref: params.revision_ref,
      operation_ref: null,
      state: 'ready',
      outputs: [],
      warnings: [],
    },
    instance: { title },
    source_json: source,
  }
}

describe('ChartViewer CSP runtime', () => {
  it('renders and resizes the widthless Page quarter chart without clipping its real SVG marks', async () => {
    // Demo revision 89205b4a: a valid nominal Q1/Q2 chart with no authored width or height.
    const source = {
      data: {
        values: [
          { category: 'Q1', value: 120 },
          { category: 'Q2', value: 145 },
        ],
      },
      mark: { type: 'bar', tooltip: true },
      $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
      encoding: {
        x: { field: 'category', type: 'nominal', axis: { title: 'Quarter' } },
        y: { field: 'value', type: 'quantitative', axis: { title: 'Sales' } },
        tooltip: [
          { field: 'category', type: 'nominal', title: 'Quarter' },
          { field: 'value', type: 'quantitative', title: 'Sales' },
        ],
      },
      description: 'Bar chart with two categories Q1 and Q2.',
    }
    const persisted = JSON.stringify(source)
    let hostWidth = 736
    let resize: (() => void) | undefined
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => hostWidth)
    vi.stubGlobal(
      'ResizeObserver',
      class implements ResizeObserver {
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()

        constructor(callback: ResizeObserverCallback) {
          resize = () => callback([], this)
        }
      }
    )
    runtime.selection = null
    const viewer = renderWithIntl(
      <ChartViewer params={artifactParams()} read={fixtureRead(source, 'Page quarterly sales')} />
    )
    await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
    expect(runtime.error).toBeNull()
    const result = runtime.result
    if (!result) throw new Error('The actual Vega runtime did not return a view')

    for (const width of [736, 358]) {
      if (width !== hostWidth) {
        hostWidth = width
        if (!resize) throw new Error('The viewer did not register its resize observer')
        resize()
      }
      await waitFor(() => {
        const svg = viewer.container.querySelector('svg')!
        expect(Number(svg.getAttribute('width'))).toBeCloseTo(width, 0)
      })
      const svg = viewer.container.querySelector('svg')!
      const bars = [...svg.querySelectorAll('.mark-rect.role-mark path')]
      expect(bars).toHaveLength(2)
      expect(bars.map((bar) => bar.getAttribute('aria-label'))).toEqual([
        'category: Q1; value: 120; Quarter: Q1; Sales: 120',
        'category: Q2; value: 145; Quarter: Q2; Sales: 145',
      ])
      for (const bar of bars) {
        const geometry = bar.getAttribute('d')!
        expect(geometry).not.toMatch(/NaN|Infinity/)
        // Real compiled marks must occupy the fitted plot, not the old 18px step-width bars.
        expect(Number(/h([\d.]+)/u.exec(geometry)?.[1])).toBeGreaterThan(40)
      }
      expect(
        [...svg.querySelectorAll('.role-axis-label text')].map((label) => label.textContent)
      ).toEqual(expect.arrayContaining(['Q1', 'Q2']))
      expect(JSON.stringify(result.view.data('source_0'))).toBe(JSON.stringify(source.data.values))
      expect(JSON.stringify(source)).toBe(persisted)
      expect(runtime.blocked).toEqual([])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  })

  it('PPW-201-T03: isolates two same-revision viewers through the actual shared Mermaid module', async () => {
    const params = artifactParams()
    const sources = [0, 1].map(() =>
      Object.freeze({
        mermaid:
          'sequenceDiagram\n  accTitle: Shared revision\n  accDescr: Alice greets Bob\n  Alice->>Bob: Hello',
      })
    )
    const persisted = sources.map((source) => JSON.stringify(source))
    const viewers: ReturnType<typeof renderWithIntl>[] = []
    const bboxDescriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'getBBox')
    const needsBBox = !('getBBox' in SVGElement.prototype)
    if (needsBBox) {
      // JSDOM lacks SVG measurement; Mermaid still generates every SVG node and reference.
      Object.defineProperty(SVGElement.prototype, 'getBBox', {
        configurable: true,
        value(this: SVGElement) {
          return { x: 0, y: 0, width: (this.textContent?.length ?? 0) * 8, height: 20 }
        },
      })
    }
    try {
      for (const source of sources) {
        viewers.push(
          renderWithIntl(
            <ChartViewer params={params} read={fixtureRead(source, 'Shared revision')} />
          )
        )
      }
      await waitFor(() => {
        for (const viewer of viewers) {
          expect(viewer.container.querySelector('svg')).toBeInTheDocument()
        }
      })
      const svgs = viewers.map((viewer) => viewer.container.querySelector('svg')!)
      const allIds = new Set<string>()
      for (const svg of svgs) {
        const elements = [svg, ...svg.querySelectorAll('*')]
        const ids = new Set<string>()
        for (const element of elements) {
          if (!element.id) continue
          expect(allIds.has(element.id)).toBe(false)
          allIds.add(element.id)
          ids.add(element.id)
        }
        expect(svg.id).toMatch(new RegExp(`^artifact-${params.revision_ref}-\\d+$`))
        // Mermaid 13 draws arrowheads as shapes, so no marker ids can collide between viewers.
        expect(svg.querySelector('.arrowhead')).toBeInTheDocument()
        // Universal Mermaid stylesheet rules for these shapes are unused by this sequence.
        expect(
          svg.querySelector(
            '[data-look="neo"].node, [data-look="neo"].cluster, [data-look="neo"].icon-shape'
          )
        ).toBeNull()
        // Check rendered DOM/inline-style references, excluding those unused stylesheet rules.
        const references: string[] = []
        for (const element of elements) {
          for (const attribute of element.attributes) {
            references.push(
              ...[...attribute.value.matchAll(/url\(\s*["']?#([^\s)"']+)/g)].map(
                (match) => match[1]!
              )
            )
            if (attribute.localName === 'href' && attribute.value.startsWith('#')) {
              references.push(attribute.value.slice(1))
            }
            if (['aria-labelledby', 'aria-describedby'].includes(attribute.name)) {
              references.push(...attribute.value.trim().split(/\s+/))
            }
          }
        }
        expect(references.length).toBeGreaterThan(0)
        for (const reference of references) {
          expect(ids.has(reference), `Missing fragment ${reference} in SVG ${svg.id}`).toBe(true)
        }
      }
      const peerMarkup = svgs[1]!.outerHTML
      viewers[0]!.unmount()
      expect(viewers[0]!.container.querySelector('svg')).toBeNull()
      expect(viewers[1]!.container.querySelector('svg')).toBe(svgs[1])
      expect(svgs[1]).toBeInTheDocument()
      expect(svgs[1]!.outerHTML).toBe(peerMarkup)
      expect(sources.map((source) => JSON.stringify(source))).toEqual(persisted)
    } finally {
      for (const viewer of viewers) viewer.unmount()
      if (needsBBox) {
        if (bboxDescriptor) Object.defineProperty(SVGElement.prototype, 'getBBox', bboxDescriptor)
        else Reflect.deleteProperty(SVGElement.prototype, 'getBBox')
      }
    }
  })

  it.each(['bar', 'line', 'point'] as const)(
    'shows escaped German source values on actual %s hover and hides them on unmount',
    async (mark) => {
      runtime.selection = null
      const image = 'https://evil.example/<img src=x onerror=alert(1)> & source'
      const source = {
        data: {
          values: [
            { image, value: 1234.5 },
            { image: 'Second', value: 2000 },
          ],
        },
        mark,
        encoding: {
          x: { field: 'image', type: 'nominal' },
          y: { field: 'value', type: 'quantitative', format: ',.2f' },
        },
      }
      const persisted = JSON.stringify(source)
      const fetch = vi.fn(() => Promise.reject(new Error('Unexpected tooltip fetch')))
      vi.stubGlobal('fetch', fetch)
      const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, 'open')
      const viewer = renderWithIntl(
        <ChartViewer params={artifactParams()} read={fixtureRead(source, 'Source values')} />,
        'de'
      )
      await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
      expect(runtime.error).toBeNull()
      const renderedMark = viewer.container.querySelector(
        `.mark-${mark === 'bar' ? 'rect' : mark === 'point' ? 'symbol' : 'line'}.role-mark path`
      )
      expect(renderedMark).not.toBeNull()
      const padding = runtime.result!.view.padding()
      fireEvent(
        renderedMark!,
        new MouseEvent('pointermove', {
          bubbles: true,
          clientX:
            runtime.result!.view.origin()[0] +
            (typeof padding === 'number' ? padding : (padding.left ?? 0)) +
            runtime.result!.view.scale('x')(image) +
            (runtime.result!.view.scale('x').bandwidth?.() ?? 0) / 2,
          clientY:
            runtime.result!.view.origin()[1] +
            (typeof padding === 'number' ? padding : (padding.top ?? 0)) +
            runtime.result!.view.scale('y')(1234.5),
        })
      )
      const tooltip = await waitFor(() => {
        const element = document.querySelector('[id^="sara-chart-tooltip-"]')
        expect(element).toHaveClass('visible')
        return element!
      })
      expect(tooltip).toHaveTextContent(image)
      expect(tooltip).toHaveTextContent('1.234,50')
      expect(tooltip.querySelector('img, script, iframe, a')).toBeNull()
      expect(document.getElementById('vega-tooltip-style')).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
      expect(xhrOpen).not.toHaveBeenCalled()
      expect(runtime.blocked).toEqual([])
      expect(JSON.stringify(source)).toBe(persisted)
      viewer.unmount()
      expect(tooltip).not.toHaveClass('visible')
      expect(tooltip).not.toBeInTheDocument()
    }
  )

  it.each(['mark', 'encoding'] as const)(
    'honors authored %s tooltip suppression through actual hover',
    async (suppression) => {
      runtime.selection = null
      const source = {
        data: { values: [{ category: 'Private', value: 12 }] },
        mark: { type: 'bar', tooltip: suppression !== 'mark' },
        encoding: {
          x: { field: 'category', type: 'nominal' },
          y: { field: 'value', type: 'quantitative' },
          ...(suppression === 'encoding' ? { tooltip: null } : {}),
        },
      }
      const persisted = JSON.stringify(source)
      const viewer = renderWithIntl(
        <ChartViewer params={artifactParams()} read={fixtureRead(source, 'Suppressed')} />
      )
      await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
      expect(runtime.error).toBeNull()
      const mark = viewer.container.querySelector('.mark-rect.role-mark path')!
      expect(mark).not.toBeNull()
      fireEvent(mark, new MouseEvent('pointermove', { bubbles: true }))
      expect(document.querySelector('[id^="sara-chart-tooltip-"].visible')).toBeNull()
      expect(JSON.stringify(source)).toBe(persisted)
    }
  )

  it('removes only its own hovered tooltip when another mounted viewer is active', async () => {
    runtime.selection = null
    const source = {
      data: { values: [{ category: 'Visible source', value: 12 }] },
      mark: 'bar',
      encoding: {
        x: { field: 'category', type: 'nominal' },
        y: { field: 'value', type: 'quantitative' },
      },
    }
    const first = renderWithIntl(
      <ChartViewer params={artifactParams()} read={fixtureRead(source, 'First')} />
    )
    await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
    expect(runtime.error).toBeNull()
    fireEvent(
      first.container.querySelector('.mark-rect.role-mark path')!,
      new MouseEvent('pointermove', { bubbles: true })
    )
    const firstTooltip = document.querySelector('[id^="sara-chart-tooltip-"].visible')!
    expect(firstTooltip).toHaveTextContent('Visible source')
    runtime.result = null
    const second = renderWithIntl(
      <ChartViewer params={artifactParams()} read={fixtureRead(source, 'Second')} />
    )
    await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
    expect(runtime.error).toBeNull()
    fireEvent(
      second.container.querySelector('.mark-rect.role-mark path')!,
      new MouseEvent('pointermove', { bubbles: true })
    )
    const secondTooltip = [
      ...document.querySelectorAll('[id^="sara-chart-tooltip-"].visible'),
    ].find((element) => element !== firstTooltip)!
    expect(secondTooltip).toHaveTextContent('Visible source')
    first.unmount()
    expect(firstTooltip).not.toBeInTheDocument()
    expect(secondTooltip).toHaveClass('visible')
    expect(secondTooltip).toBeInTheDocument()
    second.rerender(
      <ChartViewer
        params={artifactParams()}
        read={fixtureRead(forgedUrlChartFixture.createSource(), 'Refused replacement')}
      />
    )
    expect(secondTooltip).not.toBeInTheDocument()
    second.unmount()
    expect(secondTooltip).not.toBeInTheDocument()
  })

  it.each([
    ['en', ['Jan', 'Feb', 'Mar']],
    ['de', ['Jän', 'Feb', 'Mär']],
  ] as const)(
    'renders the %s month axis in source order through the actual Vega runtime',
    async (locale, months) => {
      runtime.result = null
      runtime.error = null
      runtime.blocked = []
      const params = artifactParams()
      if (params.revision_ref === null || params.artifact_ref === null) {
        throw new Error('The fixture requires pinned artifact and revision references')
      }
      const source = Object.freeze({
        // Vega attaches private tuple symbols to rows; freeze the authored spec and encodings.
        data: { values: months.map((month, index) => ({ month, value: index + 1 })) },
        mark: 'bar',
        params: [{ name: 'picked', select: { type: 'point', fields: ['month'] } }],
        encoding: Object.freeze({
          x: Object.freeze({ field: 'month', type: 'nominal' }),
          y: Object.freeze({ field: 'value', type: 'quantitative' }),
        }),
      })
      const persisted = JSON.stringify(source)
      const read: ArtifactRevisionRead = {
        receipt: {
          artifact_ref: params.artifact_ref,
          revision_ref: params.revision_ref,
          operation_ref: null,
          state: 'ready',
          outputs: [],
          warnings: [],
        },
        instance: { title: 'Monthly revenue' },
        source_json: source,
      }
      const viewer = renderWithIntl(<ChartViewer params={params} read={read} />, locale)
      await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
      expect(runtime.error).toBeNull()
      const svg = viewer.container.querySelector('svg')!
      expect(svg).toBeInTheDocument()
      const labels = [...svg.querySelectorAll('.role-axis-label text')]
        .map((label) => label.textContent)
        .filter((label) => months.some((month) => month === label))
      expect(labels).toEqual(months)
      expect(runtime.result!.view.scale('x').domain()).toEqual(months)
      expect(JSON.stringify(source)).toBe(persisted)
      expect(runtime.blocked).toEqual([])
    }
  )

  it.each(['bar', 'line', 'point'] as const)(
    'renders %s, monthly labels and a point-selection update without dynamic code',
    async (mark) => {
      runtime.result = null
      runtime.error = null
      runtime.blocked = []
      const params = artifactParams()
      if (params.revision_ref === null || params.artifact_ref === null) {
        throw new Error('The fixture requires pinned artifact and revision references')
      }
      const source = {
        width: 640,
        height: 360,
        data: {
          values: [
            { month: '2025-01', value: 70000 },
            { month: '2025-12', value: 60000 },
          ],
        },
        mark,
        params: [{ name: 'picked', select: { type: 'point', fields: ['month'] } }],
        encoding: {
          x: { field: 'month', type: 'ordinal', axis: { labelAngle: -45 } },
          y: { field: 'value', type: 'quantitative', axis: { format: ',.0f' } },
          color: { condition: { param: 'picked', value: 'green' }, value: 'gray' },
        },
      }
      const persisted = JSON.stringify(source)
      const read: ArtifactRevisionRead = {
        receipt: {
          artifact_ref: params.artifact_ref,
          revision_ref: params.revision_ref,
          operation_ref: null,
          state: 'ready',
          outputs: [],
          warnings: [],
        },
        instance: { title: 'Monthly revenue' },
        source_json: source,
      }
      const viewer = renderWithIntl(<ChartViewer params={params} read={read} />)
      await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
      expect(runtime.error).toBeNull()
      const svg = viewer.container.querySelector('svg')!
      expect(svg).toBeInTheDocument()
      expect(
        svg.querySelector(`.mark-${mark === 'bar' ? 'rect' : mark === 'point' ? 'symbol' : 'line'}`)
      ).toBeInTheDocument()
      expect(
        [...svg.querySelectorAll('.role-axis-label text')].map((label) => label.textContent)
      ).toEqual(expect.arrayContaining(['01', '12', '70,000']))
      expect(runtime.result!.view.data('picked_store')).toHaveLength(1)
      expect(runtime.blocked).toEqual([])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(JSON.stringify(source)).toBe(persisted)
    }
  )

  it('PPW-104-T05: releases each real view, resize observer and hovered tooltip across repeated selection mounts', async () => {
    const fixture = acceptedChartFixtures.find((candidate) => candidate.id === 'selection')
    if (!fixture) throw new Error('The accepted point-selection fixture is required')
    runtime.selection = null
    const persisted = JSON.stringify(fixture.createSource())
    const priorSources: ReturnType<typeof fixture.createSource>[] = []
    const observers: {
      observe: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverSpy {
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()

        constructor() {
          observers.push(this)
        }
      }
    )
    let previousResult: VegaEmbedResult | null = null

    for (let cycle = 0; cycle < 3; cycle += 1) {
      runtime.result = null
      const source = fixture.createSource()
      priorSources.push(source)
      const viewer = renderWithIntl(
        <ChartViewer params={artifactParams()} read={fixtureRead(source, fixture.title)} />
      )
      const result = await waitFor((): VegaEmbedResult | null => {
        expect(runtime.result ?? runtime.error).not.toBeNull()
        return runtime.result
      })
      expect(runtime.error).toBeNull()
      if (!result) throw new Error('The actual Vega runtime did not return a view')
      for (const priorSource of priorSources) {
        expect(JSON.stringify(priorSource)).toBe(persisted)
      }
      expect(result.view).not.toBe(previousResult?.view)
      expect(result.view.data('picked_store')).toEqual([])
      expect(observers).toHaveLength(cycle + 1)
      const observer = observers[cycle]!
      expect(observer.observe).toHaveBeenCalledOnce()
      expect(observer.disconnect).not.toHaveBeenCalled()
      const point = Array.from(
        viewer.container.querySelectorAll('.mark-symbol.role-mark path')
      ).find((element) => element.getAttribute('aria-label')?.includes('category: B'))
      expect(point).toBeInTheDocument()
      const padding = result.view.padding()
      const coordinates = {
        bubbles: true,
        clientX:
          result.view.origin()[0] +
          (typeof padding === 'number' ? padding : (padding.left ?? 0)) +
          result.view.scale('x')('B') +
          (result.view.scale('x').bandwidth?.() ?? 0) / 2,
        clientY:
          result.view.origin()[1] +
          (typeof padding === 'number' ? padding : (padding.top ?? 0)) +
          result.view.scale('y')(8),
      }
      fireEvent(point!, new MouseEvent('click', coordinates))
      await waitFor(() =>
        expect(result.view.data('picked_store')).toEqual([
          expect.objectContaining({ values: ['B'] }),
        ])
      )
      fireEvent(point!, new MouseEvent('dblclick', coordinates))
      await waitFor(() => expect(result.view.data('picked_store')).toEqual([]))
      fireEvent(point!, new MouseEvent('click', coordinates))
      await waitFor(() =>
        expect(result.view.data('picked_store')).toEqual([
          expect.objectContaining({ values: ['B'] }),
        ])
      )
      fireEvent(point!, new MouseEvent('pointermove', coordinates))
      const tooltip = await waitFor(() => {
        const element = document.querySelector('[id^="sara-chart-tooltip-"].visible')
        expect(element).toBeInTheDocument()
        return element!
      })
      expect(tooltip).toHaveTextContent('B')
      expect(JSON.stringify(source)).toBe(persisted)
      expect(runtime.selection).toBeNull()
      expect(runtime.blocked).toEqual([])
      const finalize = vi.spyOn(result.view, 'finalize')
      expect(finalize).not.toHaveBeenCalled()
      viewer.unmount()
      expect(finalize).toHaveBeenCalledOnce()
      expect(observer.disconnect).toHaveBeenCalledOnce()
      expect(tooltip).not.toBeInTheDocument()
      expect(document.querySelector('[id^="sara-chart-tooltip-"]')).toBeNull()
      expect(JSON.stringify(source)).toBe(persisted)
      previousResult = result
    }
    for (const priorSource of priorSources) {
      expect(JSON.stringify(priorSource)).toBe(persisted)
    }
  })

  it.each(acceptedChartFixtures)(
    'renders the $id fixture with all inline rows and an unchanged revision source',
    async (fixture) => {
      const source = fixture.createSource()
      const persisted = JSON.stringify(source)
      const persistedRows = JSON.stringify(source.data.values)
      const read = fixtureRead(source, fixture.title)
      runtime.selection = fixture.selection ?? null
      if (fixture.hostWidth !== undefined) {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(fixture.hostWidth)
      }

      const viewer = renderWithIntl(<ChartViewer params={artifactParams()} read={read} />)
      await waitFor(() => expect(runtime.result ?? runtime.error).not.toBeNull())
      expect(runtime.error).toBeNull()
      const result = runtime.result
      if (result === null) throw new Error('The actual Vega runtime did not return a view')
      expect(viewer.container.querySelector('svg')).toBeInTheDocument()
      expect(screen.getByRole('figure', { name: fixture.title })).toHaveAttribute(
        'data-artifact-revision',
        read.receipt.revision_ref
      )
      // source_0 is the complete inline input; downstream mark datasets may filter nulls.
      expect(JSON.stringify(result.view.data('source_0'))).toBe(persistedRows)
      expect(JSON.stringify(source)).toBe(persisted)
      expect(runtime.blocked).toEqual([])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()

      if (fixture.id === 'null-zero') {
        expect(result.view.data('source_0')).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ category: 'Missing', value: null }),
            expect.objectContaining({ category: 'Zero', value: 0 }),
          ])
        )
        expect(result.view.data('data_0')).toEqual(
          expect.arrayContaining([expect.objectContaining({ category: 'Zero', value: 0 })])
        )
        expect(result.view.data('data_0')).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ category: 'Missing' })])
        )
      }
      if (fixture.hostWidth !== undefined) {
        expect(result.view.width()).toBeLessThanOrEqual(fixture.hostWidth)
        expect(result.view.width()).toBeGreaterThan(0)
        const svg = viewer.container.querySelector('svg')
        expect(Number(svg?.getAttribute('width'))).toBeLessThanOrEqual(fixture.hostWidth)
      }
      if (fixture.selection) {
        expect(result.view.data('picked_store')).toEqual([
          expect.objectContaining({ values: [fixture.selection.value] }),
        ])
        const finalize = vi.spyOn(result.view, 'finalize')
        viewer.unmount()
        expect(finalize).toHaveBeenCalledOnce()
        expect(JSON.stringify(source)).toBe(persisted)

        // A remount creates a fresh interpreter/view, with no persisted selection store.
        runtime.selection = null
        runtime.result = null
        const freshSource = fixture.createSource()
        renderWithIntl(
          <ChartViewer params={artifactParams()} read={fixtureRead(freshSource, fixture.title)} />
        )
        const remountedResult = await waitFor((): VegaEmbedResult | null => {
          expect(runtime.result ?? runtime.error).not.toBeNull()
          return runtime.result
        })
        expect(runtime.error).toBeNull()
        expect(remountedResult?.view.data('picked_store')).toEqual([])
        expect(JSON.stringify(freshSource)).toBe(persisted)
        expect(runtime.blocked).toEqual([])
      }
    }
  )

  it('refuses the forged URL fixture through production policy before Embed or network use', () => {
    const source = forgedUrlChartFixture.createSource()
    const persisted = JSON.stringify(source)
    const fetch = vi.fn(() => Promise.reject(new Error('Unexpected chart fetch')))
    vi.stubGlobal('fetch', fetch)
    const xhrOpen = vi.spyOn(XMLHttpRequest.prototype, 'open')
    const read = fixtureRead(source, forgedUrlChartFixture.title)
    const viewer = renderWithIntl(<ChartViewer params={artifactParams()} read={read} />)
    expect(screen.getByRole('alert')).toHaveAttribute('data-chart-denied-code', 'SOURCE_INVALID')
    expect(viewer.container.querySelector('svg')).not.toBeInTheDocument()
    expect(runtime.calls).toBe(0)
    expect(runtime.result).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect(xhrOpen).not.toHaveBeenCalled()
    expect(JSON.stringify(source)).toBe(persisted)
  })
})
