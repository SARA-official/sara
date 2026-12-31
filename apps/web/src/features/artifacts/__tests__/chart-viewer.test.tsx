/**
 * ChartViewer stage rendering and runtime denial (PPW-104).
 *
 * The queries and the Vega runtime are the two seams, with browser CSS resolution supplied to JSDOM.
 * The stages a reader can actually observe
 * are asserted here: loading, fetch failure, policy rejection before any runtime import, and the
 * embedded chart behind a loader whose `load`/`sanitize` reject. The spec object handed to Vega is
 * preserves the persisted data and encodings; single-series mark colors use the effective theme
 * on a display-only copy, without changing the stored revision.
 */

import { useRef, type ReactElement, type ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChartViewer, denyLoaderNetwork, type EmbedLoader } from '../ChartViewer'
import { PageView } from '@/app/pages/[pageRef]/_components/PageView'
import { PageSection } from '@/app/pages/[pageRef]/_components/PageSection'
import { readPageSpec } from '@/app/pages/[pageRef]/_components/page-spec'
import type { ArtifactOutputSlot, ArtifactReceipt, ArtifactRevisionRead } from '../types'
import enChatMessages from '../../../../messages/en/chat.json'
import deChatMessages from '../../../../messages/de/chat.json'
import {
  VALID_ARTIFACT_REF,
  VALID_REVISION_REF,
  artifactParams,
  artifactTestMessages,
} from './harness'

function renderWithIntl(ui: ReactElement, locale: 'en' | 'de' = 'en') {
  const messages = locale === 'en' ? enChatMessages : deChatMessages
  return render(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale={locale} messages={{ chat: messages }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const runtime = vi.hoisted(() => ({
  view: null as unknown,
  finalized: false,
  embedCalls: [] as { el: unknown; spec: unknown; options: Record<string, unknown> }[],
  mermaidCalls: [] as { id: string; source: string; config: Record<string, unknown> | null }[],
  mermaidConfig: null as Record<string, unknown> | null,
  mermaidInitializations: 0,
  mermaidRender: null as ((id: string) => Promise<{ svg: string }>) | null,
}))

const query = vi.hoisted(() => ({
  refs: [] as (string | null)[],
  state: 'pending' as 'pending' | 'data' | 'error',
  data: null as unknown,
  byRef: null as Record<string, ArtifactRevisionRead> | null,
}))

vi.mock('../data/artifact-revision', () => ({
  useArtifactRevision: (revisionRef: string | null) => {
    const requested = useRef<string | null | undefined>(undefined)
    if (requested.current !== revisionRef) {
      query.refs.push(revisionRef)
      requested.current = revisionRef
    }
    return {
      data:
        query.byRef !== null
          ? query.byRef[revisionRef ?? '']
          : query.state === 'data'
            ? query.data
            : undefined,
      isError: query.state === 'error',
      isPending: query.state === 'pending',
    }
  },
}))

vi.mock('vega-embed', () => ({
  default: async (el: unknown, spec: unknown, options: Record<string, unknown>) => {
    runtime.embedCalls.push({ el, spec, options })
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('role', 'img')
    const host = el as HTMLElement
    host.append(svg)
    const view = {
      finalize: () => {
        runtime.finalized = true
      },
      resize: () => ({ runAsync: async () => undefined }),
      runAsync: async () => undefined,
    }
    runtime.view = view
    return { view }
  },
}))

vi.mock('vega', () => ({
  loader: () => ({
    load: async (uri: string) => uri,
    sanitize: async (uri: string) => uri,
  }),
}))

vi.mock('mermaid', () => ({
  default: {
    initialize: (config: Record<string, unknown>) => {
      runtime.mermaidConfig = config
      runtime.mermaidInitializations += 1
    },
    render: async (id: string, source: string) => {
      runtime.mermaidCalls.push({ id, source, config: runtime.mermaidConfig })
      return runtime.mermaidRender?.(id) ?? { svg: diagramSvg(id) }
    },
  },
}))

const outputs = vi.hoisted(() => ({
  calls: [] as { ref: string; format: string }[],
  error: null as Error | null,
}))

const outputTransport = vi.hoisted(() => ({ authFetch: vi.fn() }))

vi.mock('@/lib/auth-utils', async () => ({
  ...(await vi.importActual<typeof import('@/lib/auth-utils')>('@/lib/auth-utils')),
  authFetch: outputTransport.authFetch,
  getAuthHeaders: async () => ({}),
}))

const outputBlob = vi.hoisted(() => ({
  kind: 'ready' as 'ready' | 'loading' | 'unavailable',
  url: 'blob:authorized-output',
  refs: [] as string[],
}))

vi.mock('@/app/pages/[pageRef]/_components/use-output-blob', () => ({
  useOutputBlob: (outputRef: string) => {
    outputBlob.refs.push(outputRef)
    return outputBlob.kind === 'ready'
      ? { kind: 'ready', url: outputBlob.url }
      : { kind: outputBlob.kind }
  },
}))

vi.mock('../data/artifact-outputs', async () => ({
  ...(await vi.importActual<typeof import('../data/artifact-outputs')>('../data/artifact-outputs')),
  downloadArtifactOutput: async (ref: string, format: string) => {
    outputs.calls.push({ ref, format })
    if (outputs.error !== null) throw outputs.error
  },
}))

vi.stubGlobal(
  'ResizeObserver',
  class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

const EN = enChatMessages.artifact

let actualMermaid: (typeof import('mermaid'))['default']
beforeAll(async () => {
  // Load the real renderer once outside individual test attempts.
  actualMermaid = (await vi.importActual<typeof import('mermaid')>('mermaid')).default
})

const READY_RECEIPT: ArtifactReceipt = {
  artifact_ref: VALID_ARTIFACT_REF,
  revision_ref: VALID_REVISION_REF,
  operation_ref: null,
  state: 'ready',
  outputs: [{ format: 'svg', state: 'ready', output_ref: null }],
  warnings: [{ code: 'ROUNDING', message: 'Totals are rounded to whole orders.' }],
}

const ARTIFACT_TITLE = 'Revenue by month'
const VALID_SOURCE = {
  data: { values: [{ month: 'Jan', orders: 12 }] },
  mark: 'bar',
  encoding: { x: { field: 'month', type: 'ordinal' } },
  description: 'Orders by month',
} satisfies Record<string, unknown>

const BLOCKED_SOURCE: Record<string, unknown> = {
  data: { values: [{ month: 'Jan' }] },
  mark: 'bar',
  encoding: { x: { url: 'https://evil.example/data.json' } },
}

// Instrument the render boundary's ID-derived SVG references; this is not the Mermaid parser.
function diagramSvg(id: string) {
  return `<svg id="${id}" role="img"><defs><marker id="${id}-arrow" /></defs><path marker-end="url(#${id}-arrow)" /><text>Sequence rendered</text></svg>`
}

function withData(source: Record<string, unknown>, receipt: ArtifactReceipt = READY_RECEIPT) {
  query.state = 'data'
  query.data = {
    receipt,
    source_json: source,
    instance: { title: ARTIFACT_TITLE },
  } satisfies ArtifactRevisionRead
}

function renderViewer(read?: ArtifactRevisionRead, controls?: ReactNode) {
  return renderWithIntl(<ChartViewer params={artifactParams()} read={read} controls={controls} />)
}

function presentationRead(
  titles: string[],
  revisionRef = VALID_REVISION_REF
): ArtifactRevisionRead {
  return {
    receipt: { ...READY_RECEIPT, revision_ref: revisionRef },
    source_json: {
      schema: 'presentation.v1',
      spec: { title: 'Persisted deck', slides: titles.map((title) => ({ title })) },
    },
    instance: { title: 'Persisted deck' },
  }
}

/** A rendered deck: one sealed page image per slide, named by Core's `slide-page-<n>` slot role. */
function presentationPageRead(
  titles: string[],
  pageOutputRefs: (string | null)[],
  revisionRef = VALID_REVISION_REF
): ArtifactRevisionRead {
  const read = presentationRead(titles, revisionRef)
  read.receipt.outputs = pageOutputRefs.map(
    (output_ref, index): ArtifactOutputSlot => ({
      format: 'png',
      state: output_ref === null ? 'queued' : 'ready',
      output_ref,
      role: `slide-page-${String(index + 1).padStart(3, '0')}`,
    })
  )
  return read
}

beforeEach(() => {
  // JSDOM retains var() expressions but does not resolve them through computed styles.
  // Resolve only the CSS token forms used by the real chart theme's hidden probe.
  const computedStyle = globalThis.getComputedStyle.bind(globalThis)
  const root = document.documentElement
  root.style.setProperty('--sara-color-bg-surface', '0 0% 100%')
  root.style.setProperty('--sara-color-text-secondary', '36 9% 40%')
  root.style.setProperty('--sara-color-agent-accent', '174 68% 51%')
  root.style.setProperty('--sara-text-body-size', '12.5px')
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = computedStyle(element, pseudo)
    if (!(element instanceof HTMLElement) || element.style.display !== 'none') return style
    return new Proxy(style, {
      get(target, key) {
        if (key === 'color' || key === 'fontSize') {
          const authored = element.style[key]
          const token = /var\((--[^)]+)\)/u.exec(authored)?.[1]
          if (token) {
            const value = computedStyle(root).getPropertyValue(token).trim()
            if (value) return key === 'color' ? `hsl(${value})` : value
          }
        }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  })
  query.refs = []
  query.state = 'pending'
  query.data = null
  query.byRef = null
  runtime.embedCalls = []
  runtime.finalized = false
  runtime.mermaidCalls = []
  // The lazy runtime and its trusted configuration persist across viewer mounts and test cases.
  runtime.mermaidRender = null
  runtime.view = null
  outputs.calls = []
  outputs.error = null
  outputTransport.authFetch.mockReset().mockRejectedValue(new Error('Unexpected output read'))
  outputBlob.kind = 'ready'
  outputBlob.refs = []
})

afterEach(() => {
  document.documentElement.removeAttribute('style')
  vi.restoreAllMocks()
})

describe('ChartViewer stages', () => {
  it.each<[string, Record<string, unknown>]>([
    ['chart', VALID_SOURCE],
    ['diagram', { mermaid: 'flowchart LR\n  A --> B' }],
    ['document', { schema: 'document.v1', spec: { title: 'Report', blocks: [] } }],
    ['presentation', { schema: 'presentation.v1', spec: { title: 'Deck', slides: [] } }],
  ])('starts the %s viewer with its title before preview and controls', (kind, source) => {
    withData(source)
    const sourceBefore = JSON.stringify((query.data as ArtifactRevisionRead).source_json)
    const viewer = renderViewer(undefined, <button>Close preview</button>)
    const figure = viewer.container.querySelector('figure')
    expect(figure).toHaveAttribute('data-artifact-kind', kind)
    const frame = figure?.firstElementChild as HTMLElement
    expect(frame.querySelector('header')).toBe(frame.firstElementChild)
    expect(within(frame).getByRole('heading')).toHaveTextContent(
      ARTIFACT_TITLE
    )
    expect(JSON.stringify((query.data as ArtifactRevisionRead).source_json)).toBe(sourceBefore)
  })

  it('reads the persisted revision by its stored ref and shows loading first', () => {
    renderViewer()
    expect(query.refs).toEqual([VALID_REVISION_REF])
    expect(screen.getByText(EN.chart.loading)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(EN.chart.loading)
  })

  it('names the fetch failure without hiding the card behind it', () => {
    query.state = 'error'
    renderViewer()
    expect(screen.getByRole('alert')).toHaveTextContent(EN.chart.fetchFailed)
  })

  it('runs the policy before any runtime import and refuses a blocked source', () => {
    withData(BLOCKED_SOURCE)
    renderViewer()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(EN.chart.policyBlocked)
    expect(alert).toHaveAttribute('data-chart-denied-code', 'SOURCE_INVALID')
    expect(runtime.embedCalls).toHaveLength(0)
  })

  it('embeds the persisted values with display-only category axes through the interactive viewer', async () => {
    withData(VALID_SOURCE)
    renderViewer()

    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    const call = runtime.embedCalls[0]
    expect(call.spec).toEqual({ ...VALID_SOURCE, encoding: { x: { ...VALID_SOURCE.encoding.x, axis: { labelOverlap: 'greedy', labelBound: true } } } })
    expect(call.options.ast).toBe(true)
    expect(call.options.renderer).toBe('svg')
    expect(call.options.actions).toBe(false)
    expect(call.options.hover).toBe(true)
    expect(call.options.config).toHaveProperty('background')
  })

  it.each(['en', 'de'] as const)(
    'opens complete source data only on request and removes refused reads (%s)',
    async (locale) => {
      const messages = (locale === 'en' ? enChatMessages : deChatMessages).artifact.chart
      const longUnicode = `東京 🧭 Österreich ${'long category '.repeat(30)}`
      const markup = '<img src="https://example.invalid/private" onerror="alert(1)">'
      const rows = [
        { category: longUnicode, amount: null, active: false, note: '' },
        { category: markup, amount: 0 },
        { category: 'Last row', amount: 5, later: 'Later field' },
      ]
      const source = { ...VALID_SOURCE, data: { values: rows } }
      const sourceBefore = JSON.stringify(source)
      withData(source)
      const viewer = renderWithIntl(<ChartViewer params={artifactParams()} />, locale)
      const openData = () => {
        fireEvent.click(screen.getByRole('tab', {
          name: (locale === 'en' ? enChatMessages : deChatMessages).artifact.chart.tableTab,
        }))
      }

      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      openData()
      const table = await screen.findByRole('table', { name: new RegExp(ARTIFACT_TITLE) })
      const headers = within(table).getAllByRole('columnheader')
      expect(headers.map((header) => header.textContent)).toEqual([
        'category',
        'amount',
        'active',
        'note',
        'later',
      ])
      for (const header of headers) expect(header).toHaveAttribute('scope', 'col')
      const bodyRows = within(table).getAllByRole('row').slice(1)
      expect(bodyRows).toHaveLength(rows.length)
      expect(
        within(bodyRows[0])
          .getAllByRole('cell')
          .map((cell) => cell.textContent)
      ).toEqual([
        longUnicode,
        messages.nullCell,
        'false',
        messages.emptyStringCell,
        messages.missingCell,
      ])
      expect(
        within(bodyRows[1])
          .getAllByRole('cell')
          .map((cell) => cell.textContent)
      ).toEqual([markup, '0', messages.missingCell, messages.missingCell, messages.missingCell])
      expect(within(bodyRows[2]).getByText('Later field')).toBeInTheDocument()
      expect(table.querySelector('img, script, a')).not.toBeInTheDocument()
      expect(table.closest('[role="region"]')).toHaveAttribute('tabindex', '0')
      expect(JSON.stringify(source)).toBe(sourceBefore)

      const nextRef = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const nextReceipt = { ...READY_RECEIPT, revision_ref: nextRef }
      withData(
        { ...VALID_SOURCE, data: { values: [{ current: 'Current revision' }] } },
        nextReceipt
      )
      viewer.rerender(<ChartViewer params={artifactParams({ revision_ref: nextRef })} />)
      expect(screen.getByRole('tab', { name: (locale === 'en' ? enChatMessages : deChatMessages).artifact.chart.tableTab })).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByText(longUnicode)).not.toBeInTheDocument()
      openData()
      const currentTable = await screen.findByRole('table')
      expect(within(currentTable).getByText('Current revision')).toBeInTheDocument()
      expect(within(currentTable).queryByText('Later field')).not.toBeInTheDocument()

      withData(BLOCKED_SOURCE, nextReceipt)
      viewer.rerender(<ChartViewer params={artifactParams({ revision_ref: nextRef })} />)
      expect(screen.queryByText(messages.sourceData)).not.toBeInTheDocument()
      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(messages.policyBlocked)

      withData(source, nextReceipt)
      viewer.rerender(<ChartViewer params={artifactParams({ revision_ref: nextRef })} />)
      openData()
      await screen.findByRole('table')
      query.state = 'error'
      viewer.rerender(<ChartViewer params={artifactParams({ revision_ref: nextRef })} />)
      expect(screen.queryByText(messages.sourceData)).not.toBeInTheDocument()
      expect(screen.queryByRole('table')).not.toBeInTheDocument()
      expect(screen.queryByText(longUnicode)).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(messages.fetchFailed)
    }
  )

  it('themes the live SVG from effective SARA tokens without changing the stored chart', async () => {
    const root = document.documentElement
    root.style.setProperty('--sara-color-bg-surface', '30 20% 6%')
    root.style.setProperty('--sara-color-text-secondary', '36 9% 74%')
    root.style.setProperty('--sara-color-agent-accent', '174 68% 51%')
    withData(VALID_SOURCE)
    const viewer = renderViewer()
    const host = viewer.container.querySelector<HTMLElement>('[class*="host"]')!
    host.style.fontSize = '12.5px'
    host.style.fontFamily = 'system-ui'
    Object.defineProperty(host, 'clientWidth', { value: 280 })

    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    const call = runtime.embedCalls[0]
    expect(call.spec).toEqual({ ...VALID_SOURCE, width: 280, encoding: { x: { ...VALID_SOURCE.encoding.x, axis: { labelOverlap: 'greedy', labelBound: true } } } })
    expect((call.spec as typeof VALID_SOURCE).data).toBe(VALID_SOURCE.data)
    expect(VALID_SOURCE.encoding).toEqual({ x: { field: 'month', type: 'ordinal' } })
    expect(VALID_SOURCE).not.toHaveProperty('width')
    expect(call.options.width).toBe(280)
    expect(call.options.config).toMatchObject({
      background: 'hsl(30 20% 6%)',
      font: 'system-ui',
      mark: { color: 'hsl(174 68% 51%)' },
      axis: { labelColor: 'hsl(36 9% 74%)', labelFontSize: 12.5 },
    })
    const patch = call.options.patch as (spec: Record<string, unknown>) => Record<string, unknown>
    const compiled = { data: [{ values: [1, 2] }], width: 640 }
    expect(patch(compiled)).toMatchObject({
      data: compiled.data,
      autosize: { type: 'fit-x', contains: 'padding', resize: true },
    })
    expect(compiled).not.toHaveProperty('autosize')

    root.style.setProperty('--sara-color-bg-surface', '30 20% 96%')
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(2))
    expect(runtime.embedCalls[1].options.config).toHaveProperty('background', 'hsl(30 20% 96%)')
  })

  it('renders a persisted Vega-Lite v5 envelope with the interactive viewer', async () => {
    const source = {
      ...VALID_SOURCE,
      $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
    }
    withData({ vega_lite_spec: source })
    const viewer = renderViewer()

    await waitFor(() => {
      expect(runtime.embedCalls).toHaveLength(1)
      expect(viewer.container.querySelector('svg')).toBeInTheDocument()
    })
    expect(runtime.embedCalls[0].spec).toEqual({
      ...source,
      encoding: {
        ...source.encoding,
        x: { ...source.encoding.x, axis: { labelOverlap: 'greedy', labelBound: true } },
      },
    })
    expect(viewer.container.querySelector('figure')).toHaveAttribute('data-artifact-kind', 'chart')
  })

  it('fits the Owner chart at mobile width, themes authored blue and preserves all stored values', async () => {
    document.documentElement.style.setProperty('--sara-color-agent-accent', '174 68% 51%')
    const source = {
      ...VALID_SOURCE,
      mark: { type: 'bar', color: '#3b82f6', tooltip: true },
      width: 640,
      height: 360,
      title: {
        text: 'Moco Umsätze pro Monat 2025',
        subtitle: 'Netto in EUR (Credits verrechnet) – Gesamt 609.334,45 EUR',
      },
      encoding: {
        ...(VALID_SOURCE.encoding as Record<string, unknown>),
        color: { field: 'month', type: 'nominal', scale: { range: ['red', 'green'] } },
      },
    }
    withData({ vega_lite_spec: source })
    const viewer = renderViewer()
    const host = viewer.container.querySelector<HTMLElement>('[class*="host"]')!
    Object.defineProperty(host, 'clientWidth', { value: 280 })
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    const display = runtime.embedCalls[0].spec as typeof source
    expect(display).not.toBe(source)
    expect(display.mark).toEqual({ type: 'bar', color: 'hsl(174 68% 51%)', tooltip: true })
    expect(display.data).toBe(source.data)
    expect(display.encoding).toEqual({ ...source.encoding, x: { ...source.encoding.x, axis: { labelOverlap: 'greedy', labelBound: true } } })
    expect(source.mark.color).toBe('#3b82f6')
    expect(source.width).toBe(640)
    expect(runtime.embedCalls[0].options.width).toBe(280)
    expect(display).not.toHaveProperty('title')
    expect(screen.getByRole('heading', { level: 3, name: source.title.text })).toBeInTheDocument()
    expect(screen.getByText(source.title.subtitle)).toBeInTheDocument()
    expect(source.title.subtitle).toBe('Netto in EUR (Credits verrechnet) – Gesamt 609.334,45 EUR')
  })

  it('keeps every static title and subtitle line in the accessible HTML header', async () => {
    const title = {
      text: ['Monthly revenue', '2025 overview'],
      subtitle: ['Net values', 'All twelve months'],
    }
    const source = { ...VALID_SOURCE, title }
    withData(source)
    const viewer = renderViewer()
    const heading = screen.getByRole('heading', { level: 3 })
    expect([...heading.querySelectorAll('span')].map((line) => line.textContent)).toEqual(
      title.text
    )
    expect(
      [...heading.nextElementSibling!.querySelectorAll('span')].map((line) => line.textContent)
    ).toEqual(title.subtitle)
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    expect(runtime.embedCalls[0].spec).not.toHaveProperty('title')
    expect(source.title).toBe(title)
    expect(viewer.container.querySelector('header')).toContainElement(heading)
  })

  it.each([
    { text: { value: 'Runtime-owned title' } },
    { text: 'Revenue', subtitle: { field: 'subtitleText' } },
  ])('preserves a runtime-owned title in Vega rather than silently dropping it', async (title) => {
    const source = { ...VALID_SOURCE, title }
    withData(source)
    const viewer = renderViewer()
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    expect(runtime.embedCalls[0].spec).toEqual({
      ...source,
      encoding: {
        ...source.encoding,
        x: { ...source.encoding.x, axis: { labelOverlap: 'greedy', labelBound: true } },
      },
    })
    expect(viewer.container.querySelector('header')).toContainElement(
      screen.getByRole('heading', { name: ARTIFACT_TITLE })
    )
  })

  it('shows single-year monthly categories horizontally without altering their values or ordering', async () => {
    const source = {
      ...VALID_SOURCE,
      data: {
        values: [
          { month: '2025-01', value: 70000 },
          { month: '2025-12', value: 60000 },
        ],
      },
      encoding: {
        x: {
          field: 'month',
          type: 'ordinal',
          sort: ['2025-01', '2025-12'],
          axis: { labelAngle: -45, title: 'Monat' },
        },
        y: { field: 'value', type: 'quantitative', axis: { format: ',.0f' } },
      },
    }
    withData(source)
    renderViewer()
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    const display = runtime.embedCalls[0].spec as typeof source
    expect(display.encoding.x.axis).toMatchObject({
      labelAngle: 0,
      labelExpr: '["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][toNumber(slice(toString(datum.value), 5, 7)) - 1]',
      labelOverlap: 'greedy',
      labelBound: true,
      title: 'Monat',
    })
    expect(display.encoding.x.sort).toBe(source.encoding.x.sort)
    expect(display.encoding.y).toBe(source.encoding.y)
    expect(display.data).toBe(source.data)
    expect(source.encoding.x.axis.labelAngle).toBe(-45)
  })

  it.each([
    ['en', ['Jan', 'Feb', 'Mar']],
    ['de', ['Jän', 'Feb', 'Mär']],
  ] as const)(
    'keeps %s monthly categories in source order without changing the revision',
    async (locale, months) => {
      const source = Object.freeze({
        ...VALID_SOURCE,
        data: Object.freeze({
          values: Object.freeze(months.map((month) => Object.freeze({ month }))),
        }),
        encoding: Object.freeze({ x: Object.freeze({ field: 'month', type: 'ordinal' }) }),
      })
      const persisted = JSON.stringify(source)
      withData(source)
      renderWithIntl(<ChartViewer params={artifactParams()} />, locale)
      await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
      expect(runtime.embedCalls[0].spec).toEqual({
        ...source,
        encoding: { x: { ...source.encoding.x, sort: null, axis: { labelOverlap: 'greedy', labelBound: true } } },
      })
      expect(JSON.stringify(source)).toBe(persisted)
    }
  )

  it('preserves years and source order when monthly values span more than one year', async () => {
    const source = {
      ...VALID_SOURCE,
      data: { values: [{ month: '2024-01' }, { month: '2025-01' }] },
    }
    withData(source)
    renderViewer()
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    const display = runtime.embedCalls[0].spec as {
      data: typeof source.data
      encoding: { x: Record<string, unknown> }
    }
    expect(display.data).toBe(source.data)
    expect(display.data.values.map((row) => row.month)).toEqual(['2024-01', '2025-01'])
    expect(display.encoding.x.sort).toBeNull()
    expect(display.encoding.x.axis).toEqual({ labelOverlap: 'greedy', labelBound: true })
    expect(source.encoding.x).not.toHaveProperty('sort')
  })

  it.each(['de', 'en'] as const)(
    'scopes %s numeric formatting to the compiled view, never the global embed formatter',
    async (locale) => {
      withData(VALID_SOURCE)
      renderWithIntl(<ChartViewer params={artifactParams()} />, locale)
      await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
      const { options } = runtime.embedCalls[0]
      expect(options).not.toHaveProperty('formatLocale')
      const patch = options.patch as (spec: Record<string, unknown>) => Record<string, unknown>
      const compiled = {
        config: {
          axis: { labelColor: 'red' },
          locale: { time: { date: 'old' }, number: { thousands: 'old' } },
        },
      }
      const display = patch(compiled) as typeof compiled
      expect(display.config.locale.number.thousands).toBe(locale === 'de' ? '.' : ',')
      expect(display.config.locale.time).toEqual(compiled.config.locale.time)
      expect(display.config.axis).toBe(compiled.config.axis)
      expect(compiled.config.locale.number.thousands).toBe('old')
    }
  )

  it('embeds the exact Demo chart source the pin rejected before the variant host was accepted', async () => {
    // Revision 1950bc51-1ab0-4f33-bedb-f9e3d8e38855 (Demo 2026-09-29): a valid bar chart whose
    // $schema used the variant host. Unaccepted pins failed it closed with SOURCE_INVALID.
    const source = {
      $schema: 'https://vega-lite.github.io/schema/vega-lite/v5.json',
      data: {
        values: [
          { month: 'Jan', value: 12000 },
          { month: 'Feb', value: 13500 },
          { month: 'Mar', value: 14800 },
        ],
      },
      mark: { type: 'bar', tooltip: true },
      encoding: {
        x: {
          axis: { labelAngle: 0 },
          sort: ['Jan', 'Feb', 'Mar'],
          type: 'nominal',
          field: 'month',
          title: 'Month',
        },
        y: { type: 'quantitative', field: 'value', scale: { zero: true }, title: 'Pipeline value' },
        color: { type: 'nominal', field: 'month', legend: null },
        tooltip: [
          { type: 'nominal', field: 'month', title: 'Month' },
          { type: 'quantitative', field: 'value', title: 'Pipeline value' },
        ],
      },
      description: 'Monthly pipeline value (synthetic data)',
    }
    withData({ vega_lite_spec: source })
    renderViewer()

    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))
    expect(runtime.embedCalls[0].spec).toEqual({
      ...source,
      encoding: {
        ...source.encoding,
        x: { ...source.encoding.x, axis: { ...source.encoding.x.axis, labelOverlap: 'greedy', labelBound: true } },
      },
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders a persisted sequence diagram as SVG with Mermaid locked to safe local rendering', async () => {
    const source = 'sequenceDiagram\n  Alice->>Bob: Hello'
    withData({ mermaid: source })
    const viewer = renderViewer()

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(viewer.container.querySelector('figure')).toHaveAttribute(
      'data-artifact-kind',
      'diagram'
    )
    expect(viewer.container.querySelector('figure')).toHaveAttribute(
      'data-artifact-revision',
      VALID_REVISION_REF
    )
    expect(screen.queryByText(EN.state.ready)).toBeNull()
    expect(runtime.mermaidCalls[0].source).toBe(source)
    expect(runtime.mermaidCalls[0].id).toMatch(new RegExp(`^artifact-${VALID_REVISION_REF}-\\d+$`))
    expect(runtime.mermaidConfig).toMatchObject({
      startOnLoad: false,
      securityLevel: 'stricter',
      htmlLabels: false,
      suppressErrorRendering: true,
    })
  })

  it('isolates concurrent same-revision render attempts, late cleanup and failures', async () => {
    const source = 'flowchart LR\n  A --> B'
    withData(Object.freeze({ mermaid: source }))
    const read = query.data as ArtifactRevisionRead
    const sourceBefore = JSON.stringify(read.source_json)
    const pending: { id: string; resolve: () => void; reject: () => void }[] = []
    runtime.mermaidRender = (id) =>
      new Promise((resolve, reject) => {
        pending.push({
          id,
          resolve: () => resolve({ svg: diagramSvg(id) }),
          reject: () => reject(new Error('Diagram render failed')),
        })
      })

    const first = renderViewer(read)
    const peer = renderViewer(read)
    await waitFor(() => expect(pending).toHaveLength(2))
    await act(async () => {
      pending[0].resolve()
      pending[1].resolve()
    })
    for (const [index, viewer] of [first, peer].entries()) {
      expect(viewer.container.querySelector('svg')).toHaveAttribute('id', pending[index].id)
      expect(viewer.container.querySelector('marker')).toHaveAttribute(
        'id',
        `${pending[index].id}-arrow`
      )
      expect(viewer.container.querySelector('path')).toHaveAttribute(
        'marker-end',
        `url(#${pending[index].id}-arrow)`
      )
    }
    const peerSvg = peer.container.querySelector('svg')
    first.unmount()
    expect(peerSvg).toBeInTheDocument()

    const late = renderViewer(read)
    await waitFor(() => expect(pending).toHaveLength(3))
    late.rerender(<ChartViewer params={artifactParams()} read={{ ...read }} />)
    await waitFor(() => expect(pending).toHaveLength(4))
    late.unmount()
    await act(async () => {
      pending[2].resolve()
      pending[3].reject()
    })
    expect(late.container.querySelector('svg')).toBeNull()
    expect(peer.container.querySelector('svg')).toBe(peerSvg)
    expect(within(peer.container).queryByRole('alert')).toBeNull()

    const retry = renderViewer(read)
    await waitFor(() => expect(pending).toHaveLength(5))
    await act(async () => pending[4].reject())
    expect(within(retry.container).getByRole('alert')).toHaveTextContent(EN.diagram.renderFailed)
    retry.rerender(<ChartViewer params={artifactParams()} read={{ ...read }} />)
    await waitFor(() => expect(pending).toHaveLength(6))
    await act(async () => pending[5].resolve())
    expect(retry.container.querySelector('svg')).toHaveAttribute('id', pending[5].id)
    expect(within(retry.container).queryByRole('alert')).toBeNull()
    expect(peer.container.querySelector('svg')).toBe(peerSvg)

    expect(new Set(pending.map(({ id }) => id)).size).toBe(6)
    expect(runtime.mermaidInitializations).toBe(1)
    for (const call of runtime.mermaidCalls) {
      expect(call.source).toBe(source)
      expect(call.config).toMatchObject({
        startOnLoad: false,
        securityLevel: 'stricter',
        htmlLabels: false,
      })
    }
    expect(JSON.stringify(read.source_json)).toBe(sourceBefore)
  })
  it('keeps the text of a diagram link but never mounts an anchor', async () => {
    withData({ mermaid: 'flowchart TD\n  A["`[Weiter](/admin/delete)`"] --> B' })
    runtime.mermaidRender = async (id) => ({
      svg: `<svg id="${id}"><a href="/admin/delete" target="_blank"><text>Weiter</text></a></svg>`,
    })
    const viewer = renderViewer()

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(viewer.container.querySelector('svg a')).toBeNull()
    expect(viewer.container.querySelector('svg text')).toHaveTextContent('Weiter')
  })

  it('renders a persisted Mermaid flowchart as SVG', async () => {
    const source = 'flowchart TD\n  A[Start] --> B[Finish]'
    withData({ mermaid: source })
    const viewer = renderViewer()

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(viewer.container.querySelector('figure')).toHaveAttribute(
      'data-artifact-kind',
      'diagram'
    )
    expect(runtime.mermaidCalls[0].source).toBe(source)
  })

  it('scopes theme styling to real flowchart SVG nodes, labels, connectors and arrows', async () => {
    const source = Object.freeze({
      mermaid: 'flowchart TD\n  A[Start] --> B{Ready?}\n  B -->|Yes| C[Finish]\n  B -->|No| A',
    })
    const persisted = JSON.stringify(source)
    actualMermaid.initialize({
      ...runtime.mermaidConfig,
      startOnLoad: false,
      securityLevel: 'stricter',
      htmlLabels: false,
    })
    // JSDOM cannot measure SVG text; Mermaid still produces the real shapes and selectors.
    const bbox = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'getBBox')
    const textLength = Object.getOwnPropertyDescriptor(
      SVGElement.prototype,
      'getComputedTextLength'
    )
    Object.defineProperty(SVGElement.prototype, 'getBBox', {
      configurable: true,
      value(this: SVGElement) {
        return { x: 0, y: 0, width: (this.textContent?.length ?? 0) * 8, height: 20 }
      },
    })
    Object.defineProperty(SVGElement.prototype, 'getComputedTextLength', {
      configurable: true,
      value(this: SVGElement) {
        return (this.textContent?.length ?? 0) * 8
      },
    })
    let renderAttempt: ReturnType<typeof actualMermaid.render> | undefined
    runtime.mermaidRender = (id) => (renderAttempt = actualMermaid.render(id, source.mermaid))
    const initializations = runtime.mermaidInitializations
    const diagram = renderViewer({
      receipt: READY_RECEIPT,
      instance: { title: 'Routing process' },
      source_json: source,
    })
    const chart = renderViewer({
      receipt: READY_RECEIPT,
      instance: { title: ARTIFACT_TITLE },
      source_json: VALID_SOURCE,
    })
    try {
      await waitFor(() => expect(renderAttempt).toBeDefined())
      await act(async () => {
        await renderAttempt
      })
      await waitFor(() => expect(diagram.container.querySelector('svg')).toBeInTheDocument())
      const svg = diagram.container.querySelector('svg')!
      expect(svg).toHaveAttribute('aria-roledescription', 'flowchart')
      expect(svg.parentElement?.className).toContain('diagramHost')
      for (const selector of [
        '.node rect',
        '.node path',
        '.node text',
        '.edgeLabel text',
        '.edgeLabel rect',
        '.flowchart-link path:not(.marker)',
        '.flowchart-link path.marker',
      ]) {
        expect(svg.querySelector(selector), selector).toBeInTheDocument()
      }
      await waitFor(() => expect(chart.container.querySelector('svg')).toBeInTheDocument())
      expect(chart.container.querySelector('svg')?.parentElement?.className).not.toContain(
        'diagramHost'
      )
      document.documentElement.style.setProperty('--sara-color-bg-canvas', '30 20% 96.1%')
      await act(async () => undefined)
      expect(diagram.container.querySelector('svg')).toBe(svg)
      expect(runtime.mermaidCalls).toHaveLength(1)
      expect(runtime.mermaidInitializations).toBe(initializations)
      expect(runtime.mermaidCalls[0].source).toBe(source.mermaid)
      expect(JSON.stringify(source)).toBe(persisted)
    } finally {
      diagram.unmount()
      chart.unmount()
      if (bbox) Object.defineProperty(SVGElement.prototype, 'getBBox', bbox)
      else Reflect.deleteProperty(SVGElement.prototype, 'getBBox')
      if (textLength)
        Object.defineProperty(SVGElement.prototype, 'getComputedTextLength', textLength)
      else Reflect.deleteProperty(SVGElement.prototype, 'getComputedTextLength')
    }
  })

  it('renders a safe persisted ER diagram when the service digest accompanies its source', async () => {
    const source = [
      'erDiagram',
      '    BOOK {',
      '        int id PK',
      '        string title',
      '    }',
      '    MEMBER {',
      '        int id PK',
      '        string name',
      '    }',
      '    LOAN {',
      '        int book_id FK',
      '        int member_id FK',
      '        date due_date',
      '    }',
      '    BOOK ||--o{ LOAN : "is loaned in"',
      '    MEMBER ||--o{ LOAN : "borrows"',
    ].join('\n')
    withData(
      { mermaid: source, $digest: 'a'.repeat(64) },
      {
        ...READY_RECEIPT,
        state: 'queued',
        outputs: [
          { format: 'svg', state: 'queued', output_ref: null },
          { format: 'png', state: 'queued', output_ref: null },
        ],
      }
    )
    const viewer = renderViewer()

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(runtime.mermaidCalls[0].source).toBe(source)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getAllByText(EN.state.queued)).toHaveLength(3)
  })

  it('rejects a diagram with a malformed service digest before loading Mermaid', () => {
    withData({ mermaid: 'erDiagram\n  BOOK { string title }', $digest: 'invalid' })
    renderViewer()

    expect(screen.getByRole('alert')).toHaveTextContent(EN.diagram.policyBlocked)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('dispatches a document.v1 envelope to its title and receipt, never to the chart runtime', () => {
    withData({ schema: 'document.v1', spec: { title: 'Quarterly Report', blocks: [] } })
    const viewer = renderViewer()
    const figure = viewer.container.querySelector('figure')
    expect(figure).toHaveAttribute('data-artifact-kind', 'document')
    expect(figure).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
    expect(figure).toHaveAccessibleName(ARTIFACT_TITLE)
    expect(screen.getAllByText(EN.state.ready)).toHaveLength(2)
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('uses real sealed page-image byte and blob lifecycles across slides, revisions and refusal', async () => {
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    let urlSequence = 0
    const createUrl = vi.fn(() => `blob:slide-${++urlSequence}`)
    const revokeUrl = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl })
    const requests: { resolve: (response: Response) => void }[] = []
    outputTransport.authFetch.mockImplementation(
      () => new Promise<Response>((resolve) => requests.push({ resolve }))
    )
    const response = (status = 200) =>
      ({
        ok: status === 200,
        status,
        headers: new Headers({ 'content-disposition': 'attachment; filename="slide.png"' }),
        blob: async () => new Blob(['png-fixture'], { type: 'image/png' }),
      }) as Response
    const nextRevision = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const titles = ['First slide', 'Second slide', 'Refused slide']
    const pages = [
      'b1a2c3d4-0000-4000-8000-000000000021',
      'b1a2c3d4-0000-4000-8000-000000000022',
      'b1a2c3d4-0000-4000-8000-000000000023',
    ]
    const viewer = renderViewer(presentationPageRead(titles, pages))
    const stage = () => within(viewer.container.querySelector<HTMLElement>('[data-slide-image-state]')!)
    const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    const back = () => fireEvent.click(screen.getByRole('button', { name: 'Previous slide' }))
    try {
      // The current page loads first; every page in this three-slide deck is then prefetched
      // through the same sealed-output route for this revision.
      await waitFor(() => expect(requests).toHaveLength(3))
      expect(stage().getByText(EN.deck.pageImageLoading)).toBeInTheDocument()
      expect(viewer.container.querySelector('iframe')).toBeNull()
      expect(outputTransport.authFetch).toHaveBeenCalledWith(
        expect.stringContaining(`/api/artifact-outputs/${pages[0]}/content`),
        { cache: 'no-store' }
      )
      await act(async () => requests[0].resolve(response()))
      expect(screen.getByRole('img', { name: 'First slide' })).toHaveAttribute(
        'src',
        'blob:slide-1'
      )

      // Navigation keeps the decoded page on screen until the next sealed page has been read and
      // decoded; it never blanks the stage during a transition.
      next()
      expect(stage().queryByText(EN.deck.pageImageLoading)).not.toBeInTheDocument()
      expect(await screen.findByRole('img', { name: 'First slide' })).toBeInTheDocument()
      expect(requests).toHaveLength(3)
      expect(createUrl).toHaveBeenCalledTimes(1)
      expect(revokeUrl).not.toHaveBeenCalled()
      await act(async () => requests[1].resolve(response()))
      expect(screen.getByRole('img', { name: 'Second slide' })).toHaveAttribute(
        'src',
        'blob:slide-2'
      )

      // Returning reuses this revision's cached URL: no extra request or object URL.
      back()
      expect(await screen.findByRole('img', { name: 'First slide' })).toHaveAttribute(
        'src',
        'blob:slide-1'
      )
      expect(requests).toHaveLength(3)
      expect(createUrl).toHaveBeenCalledTimes(2)

      // A refused page read names itself and opens that slide's text; no frame is inserted.
      next()
      next()
      await act(async () => requests[2].resolve(response(403)))
      expect(stage().getByText(EN.deck.pageImageUnavailable)).toBeInTheDocument()
      expect(within(screen.getByRole('article')).getByRole('heading')).toHaveTextContent(
        'Refused slide'
      )
      // The last decoded page remains visible, with an honest notice for the selected page that
      // could not be read; navigation never replaces the stage with a blank box.
      expect(screen.getByRole('img', { name: 'First slide' })).toBeInTheDocument()
      expect(viewer.container.querySelector('iframe')).toBeNull()

      // A new revision is a new cache: every URL the previous deck created is revoked.
      viewer.rerender(
        <ChartViewer
          params={artifactParams({ revision_ref: nextRevision })}
          read={presentationPageRead(['Other first'], [pages[0]], nextRevision)}
        />
      )
      expect(revokeUrl).toHaveBeenCalledWith('blob:slide-1')
      expect(revokeUrl).toHaveBeenCalledWith('blob:slide-2')
      await waitFor(() => expect(requests).toHaveLength(4))
      await act(async () => requests[3].resolve(response()))
      expect(screen.getByRole('img', { name: 'Other first' })).toHaveAttribute(
        'src',
        'blob:slide-3'
      )
      expect(viewer.container.querySelector('iframe')).toBeNull()

      viewer.unmount()
      expect(revokeUrl).toHaveBeenCalledWith('blob:slide-3')
      expect(createUrl).toHaveBeenCalledTimes(3)
      expect(revokeUrl).toHaveBeenCalledTimes(3)
      expect(runtime.embedCalls).toHaveLength(0)
      expect(runtime.mermaidCalls).toHaveLength(0)
    } finally {
      viewer.unmount()
      if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor)
      else Reflect.deleteProperty(URL, 'createObjectURL')
      if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor)
      else Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })

  it('shows the selected slide as its rendered page image and never as a browser PDF frame', async () => {
    const createUrl = vi.fn(() => 'blob:slide-page')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    const requested: string[] = []
    outputTransport.authFetch.mockImplementation(async (url: string) => {
      requested.push(url)
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-disposition': 'attachment; filename="slide.png"' }),
        blob: async () => new Blob(['png-fixture'], { type: 'image/png' }),
      } as Response
    })
    const pages = ['b1a2c3d4-0000-4000-8000-000000000031', 'b1a2c3d4-0000-4000-8000-000000000032']
    const read = presentationPageRead(['First slide', 'Second slide'], pages)
    const persistedSource = JSON.stringify(read.source_json)
    const viewer = renderViewer(read)

    // Both small-deck pages share the sealed-output cache, while the stage shows the selected title.
    const image = await screen.findByRole('img', { name: 'First slide' })
    expect(image).toHaveAttribute('src', 'blob:slide-page')
    await waitFor(() => expect(requested).toEqual([
      expect.stringContaining(`/api/artifact-outputs/${pages[0]}/content`),
      expect.stringContaining(`/api/artifact-outputs/${pages[1]}/content`),
    ]))
    expect(viewer.container.querySelector('iframe')).toBeNull()
    // While an image is on screen its text is behind the disclosure, not stacked beside it.
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByRole('article')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 2')

    // One pager drives both views: the image and the text index move together.
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    await screen.findByRole('img', { name: 'Second slide' })
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 2')
    expect(requested).toEqual([
      expect.stringContaining(`/api/artifact-outputs/${pages[0]}/content`),
      expect.stringContaining(`/api/artifact-outputs/${pages[1]}/content`),
    ])
    expect(viewer.container.querySelector('iframe')).toBeNull()

    // Opening the disclosure shows the SAME slide's text — one index, two views of it.
    const disclosure = screen.getByText(enChatMessages.artifact.details.toggle).closest('details')!
    disclosure.open = true
    fireEvent(disclosure, new Event('toggle'))
    expect(within(disclosure).getByRole('article')).toHaveTextContent(
      'Second slide'
    )
    expect(screen.getByRole('img', { name: 'Second slide' })).toBeInTheDocument()
    expect(JSON.stringify(read.source_json)).toBe(persistedSource)
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('prefetches nearby pages for large decks without limiting slide navigation', async () => {
    let urlSequence = 0
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:large-deck-${++urlSequence}`),
    })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    const requested: string[] = []
    outputTransport.authFetch.mockImplementation(async (url: string) => {
      requested.push(url)
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: async () => new Blob(['png-fixture'], { type: 'image/png' }),
      } as Response
    })
    const titles = Array.from({ length: 41 }, (_, index) => `Slide ${index + 1}`)
    const refs: (string | null)[] = titles.map(
      (_, index) => `b1a2c3d4-0000-4000-8000-${String(index + 100).padStart(12, '0')}`
    )
    // One page is still rendering. A deck with 41 slides must use the nearby window even though
    // only 40 sealed page refs are available in this receipt.
    refs[40] = null
    renderViewer(presentationPageRead(titles, refs))

    await screen.findByRole('img', { name: 'Slide 1' })
    await waitFor(() => expect(requested).toHaveLength(4))
    for (let index = 0; index < 7; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    }
    await screen.findByRole('img', { name: 'Slide 8' })
    await waitFor(() => expect(requested).toHaveLength(11))
    expect(requested).toEqual(
      refs.slice(0, 11).map((ref) =>
        expect.stringContaining(`/api/artifact-outputs/${ref}/content`)
      )
    )
    expect(screen.getByRole('status')).toHaveTextContent('Slide 8 of 41')
    expect(screen.getByRole('button', { name: 'Next slide' })).toBeEnabled()
  })

  it('keeps a deck without page images on its text preview with no frame at all', () => {
    const read = presentationRead(['First slide', 'Second slide'])
    read.receipt.outputs = [
      { format: 'pdf', state: 'ready', output_ref: 'b1a2c3d4-0000-4000-8000-000000000041' },
      { format: 'pptx', state: 'ready', output_ref: 'b1a2c3d4-0000-4000-8000-000000000042' },
      { format: 'png', state: 'ready', output_ref: 'b1a2c3d4-0000-4000-8000-000000000043' },
    ]
    const viewer = renderViewer(read)

    // A ready PDF output is download-only now: no iframe, and no empty box where it used to sit.
    // A png slot without a page role is not a slide image either.
    expect(viewer.container.querySelector('iframe, img')).toBeNull()
    expect(viewer.container.querySelector('[data-slide-image-state]')).toBeNull()
    expect(screen.getByRole('article')).toBeInTheDocument()
    expect(within(screen.getByRole('article')).getByRole('heading')).toHaveTextContent(
      'First slide'
    )
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 2')
    expect(outputTransport.authFetch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(within(screen.getByRole('article')).getByRole('heading')).toHaveTextContent(
      'Second slide'
    )
  })

  it('falls back to the text of one slide when its page image read fails', async () => {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn() })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
    outputTransport.authFetch.mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
      blob: async () => new Blob([]),
    } as Response)
    const viewer = renderViewer(
      presentationPageRead(
        ['First slide', 'Second slide'],
        ['b1a2c3d4-0000-4000-8000-000000000051', 'b1a2c3d4-0000-4000-8000-000000000052']
      )
    )

    // One line says so, the reserved box stays, and that slide's text is opened for the reader.
    await waitFor(() => expect(within(viewer.container.querySelector('[data-slide-image-state]') as HTMLElement).getByText(EN.deck.pageImageUnavailable)).toBeInTheDocument())
    expect(viewer.container.querySelector('iframe, img')).toBeNull()
    expect(viewer.container.querySelector('[data-slide-image-state]')).toHaveAttribute(
      'data-slide-image-state',
      'unavailable'
    )
    expect(within(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article')).getByRole('heading')).toHaveTextContent(
      'First slide'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(within(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article')).getByRole('heading')).toHaveTextContent(
      'Second slide'
    )
    // The next slide's own refused read settles into the same single line, not a second one.
    await waitFor(() => expect(within(viewer.container.querySelector('[data-slide-image-state]') as HTMLElement).getAllByText(EN.deck.pageImageUnavailable)).toHaveLength(1))
  })

  it('PPW-501-T02 navigates all six persisted layouts with clicks and focused keys without loading runtimes or outputs', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
    const firstTitle = 'Quarterly Results\nÖsterreich 🚀'
    const literalBullet = '  Grüße & <Team>\n東京 🚀  '
    const caption = '  Figure caption: Grüße\n東京 🚀  '
    const leftPane = '  Left pane: Österreich\nSecond line  '
    const rightPane = ['Right pane: <Plan>', literalBullet]
    const headers = ['Österreich', 'Wert €']
    const rows = [
      ['', '0'],
      ['  Grüße\n東京 🚀  ', '<Team>'],
    ]
    const metrics = [
      { label: 'Österreich\nGrüße', value: '1.234,50 €' },
      { label: '<Plan>', value: '  東京 🚀  ' },
    ]
    const titles = [firstTitle, 'Next Steps', 'Pinned figure', 'Compare', 'Data', 'Metrics']
    const slideText = [
      firstTitle + 'Revenue exceeded plan.',
      'Next Steps' + ['Hire carefully', 'Review costs', literalBullet].join(''),
      'Pinned figure' + caption,
      'Compare' + leftPane + rightPane.join(''),
      'Data' + headers.join('') + rows.flat().join(''),
      'Metrics' + metrics.map(({ label, value }) => label + value).join(''),
    ]
    withData({
      schema: 'presentation.v1',
      spec: {
        schema: 'presentation.v1',
        title: 'Operations Review',
        slides: [
          {
            layout: 'title',
            title: firstTitle,
            body: 'Revenue exceeded plan.',
            notes: 'Private speaker notes',
          },
          {
            layout: 'bullets',
            title: 'Next Steps',
            bullets: ['Hire carefully', 'Review costs', literalBullet],
            // Retain the legacy ignored field: source-only preview must never fetch it.
            figure_ref: 'https://example.invalid/private-image.png',
            notes: 'Private speaker notes',
          },
          {
            layout: 'figure',
            title: 'Pinned figure',
            figure: {
              artifact_ref: VALID_ARTIFACT_REF,
              revision_ref: VALID_REVISION_REF,
              format: 'png',
            },
            body: caption,
            notes: 'Private speaker notes',
          },
          {
            layout: 'split',
            title: 'Compare',
            body: leftPane,
            bullets: rightPane,
            notes: 'Private speaker notes',
          },
          {
            layout: 'table',
            title: 'Data',
            headers,
            rows,
            notes: 'Private speaker notes',
          },
          {
            layout: 'metrics',
            title: 'Metrics',
            metrics,
            notes: 'Private speaker notes',
          },
        ],
      },
    })
    const persistedSource = JSON.stringify((query.data as ArtifactRevisionRead).source_json)
    const viewer = renderViewer()
    const previous = screen.getByRole('button', { name: 'Previous slide' })
    const next = screen.getByRole('button', { name: 'Next slide' })
    expect(previous).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 6')
    expect(screen.getByRole('heading', { name: 'Persisted deck' })).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getAllByRole('heading', { level: 3 })).toHaveLength(1)
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('heading', { name: /Quarterly Results/ }).textContent).toBe(firstTitle)
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByText('Revenue exceeded plan.')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Next Steps')).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
    fireEvent.click(next)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 6')
    expect(next).toBeEnabled()
    expect(previous).toBeEnabled()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByText('Hire carefully')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByText('Review costs')).toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: EN.deck.textPreview }))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['Hire carefully', 'Review costs', literalBullet])
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Revenue exceeded plan.')).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
    for (let index = 2; index < titles.length; index += 1) {
      fireEvent.click(next)
      expect(screen.getByRole('status')).toHaveTextContent(`Slide ${index + 1} of 6`)
      expect(within(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article')).getByRole('heading').textContent).toBe(
        titles[index]
      )
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article').textContent).toBe(slideText[index])
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
    }
    expect(next).toBeDisabled()
    fireEvent.click(next)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 6 of 6')

    const preview = screen.getByRole('region', { name: EN.deck.textPreview })
    preview.focus()
    expect(preview).toHaveFocus()
    expect(fireEvent.keyDown(preview, { key: 'End' })).toBe(false)
    expect(fireEvent.keyDown(preview, { key: 'ArrowRight' })).toBe(false)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 6 of 6')
    expect(fireEvent.keyDown(preview, { key: 'Home' })).toBe(false)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 6')
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article').textContent).toBe(slideText[0])
    for (let index = 1; index < titles.length; index += 1) {
      expect(fireEvent.keyDown(preview, { key: 'ArrowRight' })).toBe(false)
      expect(screen.getByRole('status')).toHaveTextContent(`Slide ${index + 1} of 6`)
      expect(within(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article')).getByRole('heading').textContent).toBe(
        titles[index]
      )
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article').textContent).toBe(slideText[index])
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
      expect(preview).toHaveFocus()
    }
    for (let index = titles.length - 2; index >= 0; index -= 1) {
      expect(fireEvent.keyDown(preview, { key: 'ArrowLeft' })).toBe(false)
      expect(screen.getByRole('status')).toHaveTextContent(`Slide ${index + 1} of 6`)
      expect(within(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article')).getByRole('heading').textContent).toBe(
        titles[index]
      )
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('article').textContent).toBe(slideText[index])
      expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
      expect(preview).toHaveFocus()
    }
    expect(fireEvent.keyDown(preview, { key: 'ArrowLeft' })).toBe(false)
    expect(previous).toBeDisabled()
    fireEvent.click(previous)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 6')
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).getByRole('heading', { name: /Quarterly Results/ }).textContent).toBe(firstTitle)
    expect(within(screen.getByRole('region', { name: EN.deck.textPreview })).queryByText('Private speaker notes')).not.toBeInTheDocument()
    expect(viewer.container.querySelector('img, iframe')).not.toBeInTheDocument()
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
    expect(outputs.calls).toHaveLength(0)
    expect(outputBlob.refs).toHaveLength(0)
    expect(outputTransport.authFetch).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(JSON.stringify((query.data as ArtifactRevisionRead).source_json)).toBe(persistedSource)
  })

  it('refuses malformed persisted text instead of omitting slides or list values', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
    const before = { title: 'Before corruption' }
    const after = { title: 'After corruption' }
    const sources = [
      { slides: [before, null, after] },
      { slides: [42, after] },
      { slides: [before, { layout: 'title' }, after] },
      { slides: [before, { title: 42 }, after] },
      { slides: [before, { title: 'Bad body', body: { hidden: 'Lost text' } }, after] },
      { slides: [before, { title: 'Bad list', bullets: 'Lost bullet' }, after] },
      { slides: [before, { title: 'Bad bullet', bullets: ['First', 42, 'Last'] }, after] },
      { slides: [before, [], after] },
      { slides: { title: 'Lost container' } },
      {},
    ]
    for (const source of sources) {
      const read = presentationRead([])
      read.source_json.spec = source
      const persisted = JSON.stringify(read.source_json)
      const viewer = renderViewer(read)
      try {
        expect(screen.getByRole('alert')).toHaveTextContent(EN.deck.policyBlocked)
        expect(screen.getByRole('alert')).toHaveAttribute(
          'data-chart-denied-code',
          'SOURCE_INVALID'
        )
        expect(screen.queryByRole('heading')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Next slide' })).not.toBeInTheDocument()
        expect(viewer.container.querySelector('img, iframe')).toBeNull()
        expect(runtime.embedCalls).toHaveLength(0)
        expect(runtime.mermaidCalls).toHaveLength(0)
        expect(outputs.calls).toHaveLength(0)
        expect(outputBlob.refs).toHaveLength(0)
        expect(outputTransport.authFetch).not.toHaveBeenCalled()
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(JSON.stringify(read.source_json)).toBe(persisted)
      } finally {
        viewer.unmount()
      }
    }
  })

  it('preserves every literal metric label and value as paired source-order text without loading outputs', () => {
    const metrics = [
      { label: 'Österreich\nGrüße', value: '1.234,50 €' },
      { label: 'Offene Fälle', value: '0' },
      { label: '<img src=x onerror=alert(1)>', value: '東京 🚀' },
      { label: 'Vollständig', value: 'Ä'.repeat(300) },
    ]
    const read = presentationRead([])
    read.source_json.spec = {
      slides: [
        { layout: 'title', title: 'Before metrics' },
        { layout: 'metrics', title: 'Kennzahlen', metrics, notes: 'PRIVATE_METRIC_NOTES' },
        { layout: 'title', title: 'After metrics' },
      ],
    }
    const sourceBefore = JSON.stringify(read.source_json)
    const viewer = renderViewer(read)
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 3')
    const article = screen.getByRole('article')
    expect(
      within(article)
        .getAllByRole('term')
        .map((term) => term.textContent)
    ).toEqual(metrics.map((metric) => metric.label))
    expect(
      within(article)
        .getAllByRole('definition')
        .map((value) => value.textContent)
    ).toEqual(metrics.map((metric) => metric.value))
    const pairs = article.querySelectorAll('dl > div')
    expect(
      Array.from(pairs, (pair) => [
        pair.querySelector('dt')?.textContent,
        pair.querySelector('dd')?.textContent,
      ])
    ).toEqual(metrics.map((metric) => [metric.label, metric.value]))
    expect(screen.queryByText('PRIVATE_METRIC_NOTES')).not.toBeInTheDocument()
    expect(viewer.container.querySelector('img, iframe, script')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(screen.getByRole('heading', { name: 'After metrics' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous slide' }))
    expect(
      within(screen.getByRole('article'))
        .getAllByRole('definition')
        .map((value) => value.textContent)
    ).toEqual(metrics.map((metric) => metric.value))
    expect(JSON.stringify(read.source_json)).toBe(sourceBefore)
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
    expect(outputs.calls).toHaveLength(0)
    expect(outputBlob.refs).toHaveLength(0)
  })

  it.each([
    { metrics: [{ label: 'L', value: 0 }] },
    { metrics: [{ label: 'L', value: '0' }, { label: 'Missing' }] },
    { metrics: [{ label: 'L', value: '0', unit: '€' }] },
    { metrics: [{ label: 'L', value: '0' }], body: 'Hidden' },
  ])('refuses malformed stored metric data without showing a partial deck: %j', (payload) => {
    const read = presentationRead([])
    read.source_json.spec = {
      slides: [
        { layout: 'title', title: 'Do not show a partial deck' },
        { layout: 'metrics', title: 'Metrics', ...payload },
      ],
    }
    renderViewer(read)
    expect(screen.getByRole('alert')).toHaveAttribute('data-chart-denied-code', 'SOURCE_INVALID')
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(screen.queryByRole('term')).not.toBeInTheDocument()
    expect(outputs.calls).toHaveLength(0)
  })

  it('preserves every table header and cell through source-order text navigation', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
    const headers = ['Österreich', 'Zeitraum', 'Umsatz €', '<b>Plan</b>', 'Hinweis', 'Abschluss']
    const rows = Array.from({ length: 8 }, (_, row) =>
      headers.map((_, column) =>
        row === 0 && column === 0
          ? ''
          : row === 0 && column === 3
            ? '<img src="https://example.invalid/private.png" onerror="alert(1)">'
            : row === 7 && column === 5
              ? 'Ä'.repeat(300)
              : `Zeile ${row + 1}, Spalte ${column + 1}: Grüße`
      )
    )
    const read = presentationRead([])
    read.source_json.spec = {
      title: 'Persisted deck',
      slides: [
        { layout: 'title', title: 'Before table' },
        {
          layout: 'table',
          title: 'Vollständige Werte',
          headers,
          rows,
          notes: 'Private table notes',
        },
        { layout: 'table', title: 'Headers only', headers: ['Noch keine Werte'], rows: [] },
        { layout: 'bullets', title: 'After table', bullets: ['All rows retained'] },
      ],
    }
    const sourceBefore = JSON.stringify(read.source_json)
    const viewer = renderViewer(read)
    const preview = screen.getByRole('region', { name: 'Text preview' })
    expect(within(preview).getByRole('heading', { name: 'Before table' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 4')
    const table = within(preview).getByRole('table', { name: 'Vollständige Werte' })
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent)
    ).toEqual(headers)
    for (const header of within(table).getAllByRole('columnheader')) {
      expect(header).toHaveAttribute('scope', 'col')
    }
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) =>
          within(row)
            .getAllByRole('cell')
            .map((cell) => cell.textContent)
        )
    ).toEqual(rows)
    const scroller = screen.getByRole('region', { name: 'Vollständige Werte — Text preview' })
    expect(scroller).toHaveAttribute('tabindex', '0')
    scroller.focus()
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      expect(fireEvent.keyDown(scroller, { key })).toBe(true)
    }
    expect(fireEvent.keyDown(within(table).getAllByRole('cell')[1], { key: 'ArrowRight' })).toBe(
      true
    )
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 4')
    expect(scroller).toHaveFocus()
    fireEvent.keyDown(preview, { key: 'ArrowRight' })
    const emptyTable = within(preview).getByRole('table', { name: 'Headers only' })
    expect(within(emptyTable).getAllByRole('columnheader')[0]).toHaveTextContent('Noch keine Werte')
    expect(within(emptyTable).queryAllByRole('cell')).toHaveLength(0)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 3 of 4')
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(within(preview).getByRole('heading', { name: 'After table' })).toBeInTheDocument()
    expect(within(preview).getByText('All rows retained')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Previous slide' }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous slide' }))
    expect(
      within(within(preview).getByRole('table'))
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    ).toEqual(rows.flat())
    expect(screen.queryByText('Private table notes')).not.toBeInTheDocument()
    expect(within(preview).getByRole('article').querySelector('img, iframe, svg, b')).not.toBeInTheDocument()
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
    expect(outputs.calls).toHaveLength(0)
    expect(outputBlob.refs).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(read.source_json)).toBe(sourceBefore)
  })

  it.each([
    { headers: undefined },
    { headers: [] },
    { headers: [''] },
    { headers: ['Valid', 1] },
    { rows: undefined },
    { rows: [['Incomplete']] },
    { rows: [['One', 'Two', 'Extra']] },
    { rows: [['One', 2]] },
    { rows: [['One', 'Two'], null] },
    { title: undefined },
    { body: 'Hidden body' },
    { bullets: ['Hidden bullet'] },
    { figure: {} },
    { figure_ref: 'https://example.invalid/private.png' },
  ])('blocks the whole deck for malformed stored table data %j', (invalidFields) => {
    const read = presentationRead([])
    read.source_json.spec = {
      slides: [
        { title: 'Do not show a partial deck' },
        {
          layout: 'table',
          title: 'Malformed',
          headers: ['A', 'B'],
          rows: [['One', 'Two']],
          ...invalidFields,
        },
      ],
    }
    renderViewer(read)
    expect(screen.getByRole('alert')).toHaveTextContent(EN.deck.policyBlocked)
    expect(screen.getByRole('alert')).toHaveAttribute('data-chart-denied-code', 'SOURCE_INVALID')
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
    expect(outputs.calls).toHaveLength(0)
  })

  it('handles bounded keyboard navigation only inside the focused text preview', () => {
    renderViewer(presentationRead(['First', 'Middle', 'Last']), <button>Close preview</button>)
    const preview = screen.getByRole('region', { name: 'Text preview' })
    expect(preview).toHaveAttribute('tabindex', '0')
    preview.focus()
    expect(preview).toHaveFocus()

    expect(fireEvent.keyDown(preview, { key: 'ArrowLeft' })).toBe(false)
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 3')
    expect(fireEvent.keyDown(preview, { key: 'ArrowRight' })).toBe(false)
    expect(screen.getByRole('heading', { name: 'Middle' })).toBeInTheDocument()
    fireEvent.keyDown(preview, { key: 'End' })
    fireEvent.keyDown(preview, { key: 'ArrowRight' })
    expect(screen.getByRole('status')).toHaveTextContent('Slide 3 of 3')
    fireEvent.keyDown(preview, { key: 'ArrowLeft' })
    expect(screen.getByRole('heading', { name: 'Middle' })).toBeInTheDocument()
    fireEvent.keyDown(preview, { key: 'Home' })
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 3')
    expect(preview).toHaveFocus()

    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'isComposing']) {
      expect(fireEvent.keyDown(preview, { key: 'ArrowRight', [modifier]: true })).toBe(true)
    }
    expect(fireEvent.keyDown(preview, { key: 'Escape' })).toBe(true)
    for (const editable of [
      document.createElement('input'),
      document.createElement('textarea'),
      document.createElement('select'),
      Object.assign(document.createElement('div'), { textContent: 'Editable' }),
    ]) {
      if (editable.tagName === 'DIV') editable.setAttribute('contenteditable', 'true')
      preview.append(editable)
      expect(fireEvent.keyDown(editable, { key: 'ArrowRight' })).toBe(true)
      editable.remove()
    }
    const close = screen.getByRole('button', { name: 'Close preview' })
    close.focus()
    expect(fireEvent.keyDown(close, { key: 'End' })).toBe(true)
    expect(fireEvent.keyDown(document.body, { key: 'ArrowRight' })).toBe(true)
    expect(close).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 3')
  })

  it('keeps the selected slide valid on same-revision reads and resets on a new revision', () => {
    const viewer = renderViewer(presentationRead(['First', 'Middle', 'Last']))
    const rerenderDeck = (titles: string[], revisionRef = VALID_REVISION_REF) =>
      viewer.rerender(
        <ChartViewer
          params={artifactParams({ revision_ref: revisionRef })}
          read={presentationRead(titles, revisionRef)}
        />
      )
    fireEvent.keyDown(screen.getByRole('region'), { key: 'End' })
    rerenderDeck(['First', 'Middle', 'Updated last', 'Added'])
    expect(screen.getByRole('heading', { name: 'Updated last' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Slide 3 of 4')
    rerenderDeck(['First', 'Middle'])
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 2')
    expect(screen.getByRole('heading', { name: 'Middle' })).toBeInTheDocument()
    rerenderDeck(['First', 'Middle', 'New last'])
    expect(screen.getByRole('status')).toHaveTextContent('Slide 2 of 3')
    rerenderDeck([], VALID_REVISION_REF)
    expect(screen.getByRole('status')).toHaveTextContent('No slides to preview.')
    rerenderDeck(['Restored first', 'Restored last'])
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 2')
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    rerenderDeck(['Revision first', 'Revision last'], '2f2b7a10-9c4d-4e5f-8a6b-1d2c3e4f5a6b')
    expect(screen.getByRole('heading', { name: 'Revision first' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Slide 1 of 2')
  })

  it.each(['en', 'de'] as const)(
    'localizes the single-slide and empty text preview in %s',
    (locale) => {
      const labels = artifactTestMessages[locale].chat.artifact.deck
      const catalogue = locale === 'en' ? enChatMessages : deChatMessages
      expect(catalogue.artifact.deck).toEqual({
        ...labels,
        nativePreviewFailed: locale === 'en'
          ? 'PDF or slide previews could not be created. The available files can be downloaded.'
          : 'PDF oder Folienvorschau konnte nicht erstellt werden. Die verfügbaren Dateien können heruntergeladen werden.',
        regenerate: locale === 'en' ? 'Generate again' : 'Erneut erzeugen',
        regenerateFailed: locale === 'en'
          ? 'The presentation could not be regenerated. Please try again.'
          : 'Die Präsentation konnte nicht erneut erzeugt werden. Bitte erneut versuchen.',
        nativePptxOnly: locale === 'en'
          ? 'PowerPoint file using your template’s layouts. PDF and slide images are currently unavailable; the outline shows the content.'
          : 'PowerPoint-Datei mit den Layouts Ihrer Vorlage. PDF und Folienbilder sind derzeit nicht verfügbar; die Gliederung zeigt den Inhalt.',
      })
      const viewer = renderWithIntl(
        <ChartViewer params={artifactParams()} read={presentationRead(['Only slide'])} />,
        locale
      )
      expect(screen.getByRole('region', { name: labels.textPreview })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(
        locale === 'en' ? 'Slide 1 of 1' : 'Folie 1 von 1'
      )
      expect(screen.getByRole('button', { name: labels.previousSlide })).toBeDisabled()
      expect(screen.getByRole('button', { name: labels.nextSlide })).toBeDisabled()
      viewer.rerender(<ChartViewer params={artifactParams()} read={presentationRead([])} />)
      expect(screen.getByRole('status')).toHaveTextContent(labels.emptyPreview)
      expect(within(screen.getByRole('region', { name: labels.textPreview })).queryByRole('button')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Persisted deck' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Only slide' })).not.toBeInTheDocument()
    }
  )

  it('keeps queued document outputs honest: state text, no download control', () => {
    withData(
      { schema: 'document.v1', spec: { title: 'Report', blocks: [] } },
      {
        ...READY_RECEIPT,
        state: 'queued',
        outputs: [
          { format: 'pdf', state: 'queued', output_ref: null },
          { format: 'docx', state: 'queued', output_ref: null },
        ],
      }
    )
    renderViewer()
    expect(screen.getByText('PDF')).toBeInTheDocument()
    expect(screen.getByText('Word')).toBeInTheDocument()
    expect(screen.getAllByText(EN.state.queued)).toHaveLength(3)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('downloads a sealed ready output through the artifact-outputs port only', async () => {
    const outputRef = 'b1a2c3d4-0000-4000-8000-000000000001'
    withData(
      { schema: 'document.v1', spec: { title: 'Report', blocks: [] } },
      {
        ...READY_RECEIPT,
        outputs: [{ format: 'pdf', state: 'ready', output_ref: outputRef }],
      }
    )
    renderViewer()
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
    await waitFor(() => expect(outputs.calls).toEqual([{ ref: outputRef, format: 'pdf' }]))
  })

  it.each([
    { kind: 'chart', source: VALID_SOURCE },
    { kind: 'diagram', source: { mermaid: 'flowchart TD\n  A[Start] --> B[Finish]' } },
  ])('downloads only sealed ready $kind outputs after an explicit click', async ({ source }) => {
    const svgRef = 'b1a2c3d4-0000-4000-8000-000000000001'
    const pngRef = 'b1a2c3d4-0000-4000-8000-000000000002'
    withData(source, {
      ...READY_RECEIPT,
      state: 'partial',
      outputs: [
        { format: 'svg', state: 'ready', output_ref: svgRef },
        { format: 'png', state: 'ready', output_ref: pngRef },
        { format: 'svg', state: 'queued', output_ref: 'b1a2c3d4-0000-4000-8000-000000000003' },
        { format: 'png', state: 'failed', output_ref: 'b1a2c3d4-0000-4000-8000-000000000004' },
        { format: 'svg', state: 'ready', output_ref: null },
      ],
    })
    const viewer = renderViewer()

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(outputs.calls).toEqual([])
    expect(screen.getAllByRole('button', { name: /^Download (SVG|PNG)$/ })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Download SVG' }))
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }))
    await waitFor(() =>
      expect(outputs.calls).toEqual([
        { ref: svgRef, format: 'svg' },
        { ref: pngRef, format: 'png' },
      ])
    )
  })

  it('surfaces a failed download without hiding the receipt', async () => {
    outputs.error = new Error('stream closed')
    withData(
      { schema: 'document.v1', spec: { title: 'Report', blocks: [] } },
      {
        ...READY_RECEIPT,
        outputs: [
          { format: 'pdf', state: 'ready', output_ref: 'b1a2c3d4-0000-4000-8000-000000000001' },
        ],
      }
    )
    renderViewer()
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(EN.download.failed))
    outputs.error = null
  })

  it('refuses a malformed document envelope with a document-specific alert', () => {
    withData({ schema: 'document.v1', spec: 'not-an-object' })
    renderViewer()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(EN.document.policyBlocked)
    expect(alert).not.toHaveTextContent(EN.chart.policyBlocked)
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('links persisted Pages to their private revision viewer without loading a renderer', () => {
    withData({
      schema: 'page.v1',
      template: 'custom',
      title: 'Private page',
      sections: [{ kind: 'text', text: 'Visible content' }],
    })
    const viewer = renderViewer()

    expect(screen.getByRole('link', { name: EN.page.open })).toHaveAttribute(
      'href',
      `/pages/${VALID_REVISION_REF}`
    )
    expect(viewer.container.querySelector('figure')).not.toBeInTheDocument()
    expect(runtime.embedCalls).toHaveLength(0)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })
  it('renders Page text with the sanitized chat Markdown renderer', () => {
    const source = [
      '# Fake 2025 Umsatz-Report',
      '',
      'Alle Zahlen sind **frei erfunden**.',
      '',
      '| Kennzahl | Wert |',
      '| --- | --- |',
      '| Gesamtumsatz 2025 | 971.100 EUR |',
      '',
      '<script>globalThis.pwned = true</script>',
    ].join('\n')

    const viewer = renderWithIntl(
      <PageSection section={{ kind: 'text', text: source }} title="Private page" />
    )

    expect(screen.getByRole('heading', { name: 'Fake 2025 Umsatz-Report' })).toBeInTheDocument()
    expect(screen.getByText('frei erfunden', { exact: false }).tagName).toBe('STRONG')
    const table = screen.getByRole('table')
    expect(table).toHaveTextContent('Gesamtumsatz 2025')
    expect(table).toHaveTextContent('971.100 EUR')
    expect(table).not.toHaveTextContent('| --- | --- |')
    expect(viewer.container.querySelector('script')).not.toBeInTheDocument()
  })
  it('accepts pinned presentation sections in the private Page source guard', () => {
    const page = readPageSpec({
      schema: 'page.v1',
      template: 'custom',
      title: 'Private deck review',
      sections: [
        {
          kind: 'presentation',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        },
      ],
    })

    expect(page?.sections).toEqual([
      {
        kind: 'presentation',
        artifact_ref: VALID_ARTIFACT_REF,
        revision_ref: VALID_REVISION_REF,
      },
    ])
  })

  it('renders a pinned diagram inside a Page section from its persisted revision', async () => {
    const source = 'flowchart TD\n  A[Start] --> B[Finish]'
    withData({ mermaid: source })

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'diagram',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Private page"
      />
    )

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    expect(viewer.container.querySelector('[data-artifact-revision]')).toHaveAttribute(
      'data-artifact-revision',
      VALID_REVISION_REF
    )
    expect(query.refs).toEqual([VALID_REVISION_REF, null])
    expect(runtime.mermaidCalls[0].source).toBe(source)
  })
  it('renders a pinned presentation section with honest PDF/PPTX readiness and download', async () => {
    const pdfRef = 'b1a2c3d4-0000-4000-8000-000000000001'
    withData(
      { schema: 'presentation.v1', spec: { title: 'Quarterly deck', slides: [] } },
      {
        ...READY_RECEIPT,
        state: 'partial',
        outputs: [
          { format: 'pdf', state: 'ready', output_ref: pdfRef },
          { format: 'pptx', state: 'queued', output_ref: null },
        ],
      }
    )

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'presentation',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Quarterly deck"
      />
    )

    expect(viewer.container.querySelector('[data-artifact-kind="presentation"]')).toHaveAttribute(
      'data-artifact-revision',
      VALID_REVISION_REF
    )
    expect(screen.getByText('PDF')).toBeInTheDocument()
    expect(screen.getByText('PowerPoint')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download', exact: true }))
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download PowerPoint' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }))
    await waitFor(() => expect(outputs.calls).toEqual([{ ref: pdfRef, format: 'pdf' }]))
  })

  it('renders a pinned Page asset from the exact ready image output slot', () => {
    const assetOutputRef = 'b1a2c3d4-0000-4000-8000-000000000002'
    withData(VALID_SOURCE, {
      ...READY_RECEIPT,
      outputs: [{ format: 'png', state: 'ready', output_ref: assetOutputRef }],
    })

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'asset',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
          text: 'Signed invoice',
        }}
        title="Private page"
      />
    )

    expect(viewer.container.querySelector('[data-asset-preview-state="ready"]')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Signed invoice' })).toHaveAttribute(
      'src',
      'blob:authorized-output'
    )
    expect(outputBlob.refs).toEqual([assetOutputRef])
    expect(query.refs).toContain(VALID_REVISION_REF)
  })

  it('shows actual linked-document output readiness without mislabeling DOCX as PDF', () => {
    const docxRef = 'b1a2c3d4-0000-4000-8000-000000000003'
    withData(
      { schema: 'document.v1' },
      {
        ...READY_RECEIPT,
        state: 'partial',
        outputs: [
          { format: 'pdf', state: 'queued', output_ref: null },
          { format: 'docx', state: 'ready', output_ref: docxRef },
        ],
      }
    )

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'document',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Private page"
      />
    )

    expect(
      viewer.container.querySelector('[data-document-render-state="queued"]')
    ).toBeInTheDocument()
    expect(screen.getByText('PDF export queued.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download DOCX' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download PDF' })).not.toBeInTheDocument()
    expect(viewer.container.querySelector('iframe')).not.toBeInTheDocument()
  })

  it('embeds a linked document PDF only after its exact output slot is ready', () => {
    const pdfRef = 'b1a2c3d4-0000-4000-8000-000000000004'
    withData(
      { schema: 'document.v1' },
      {
        ...READY_RECEIPT,
        outputs: [{ format: 'pdf', state: 'ready', output_ref: pdfRef }],
      }
    )

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'document',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Private page"
      />
    )

    expect(
      viewer.container.querySelector('[data-document-render-state="ready"]')
    ).toBeInTheDocument()
    expect(screen.getByTitle('Private page PDF preview')).toHaveAttribute(
      'src',
      'blob:authorized-output'
    )
    expect(outputBlob.refs).toEqual([pdfRef])
    expect(screen.getByRole('button', { name: 'Download PDF' })).toBeInTheDocument()
  })

  it('refuses a revision read that does not match both exact section refs', () => {
    withData(
      { schema: 'document.v1' },
      { ...READY_RECEIPT, artifact_ref: 'art_other0000000000000000000' }
    )

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'asset',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Private page"
      />
    )

    expect(screen.getByText('Content not available.')).toBeInTheDocument()
    expect(outputBlob.refs).toEqual([])
    expect(
      viewer.container.querySelector('[data-asset-preview-state="ready"]')
    ).not.toBeInTheDocument()
  })

  it('does not label a ready slot without an output_ref as rendered', () => {
    withData(
      { schema: 'document.v1' },
      {
        ...READY_RECEIPT,
        outputs: [{ format: 'pdf', state: 'ready', output_ref: null }],
      }
    )

    const viewer = renderWithIntl(
      <PageSection
        section={{
          kind: 'document',
          artifact_ref: VALID_ARTIFACT_REF,
          revision_ref: VALID_REVISION_REF,
        }}
        title="Private page"
      />
    )

    expect(
      viewer.container.querySelector('[data-document-render-state="unavailable"]')
    ).toBeInTheDocument()
    expect(screen.getByText('PDF output unavailable.')).toBeInTheDocument()
    expect(screen.queryByTitle('Private page PDF preview')).not.toBeInTheDocument()
  })

  it.each([
    ['LF', '---\nconfig:\n  themeCSS: ".node { opacity: 0 }"\n---\nflowchart TD\n  A --> B'],
    [
      'BOM, whitespace and CRLF',
      '\uFEFF \t---\r\nconfig:\r\n  themeCSS: ".node { opacity: 0 }"\r\n \t---\r\nflowchart TD\r\n  A --> B',
    ],
  ])('rejects Mermaid frontmatter with %s before loading its renderer', (_variant, source) => {
    withData({ mermaid: source })
    renderViewer()

    expect(screen.getByRole('alert')).toHaveTextContent(EN.diagram.policyBlocked)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('allows ordinary Mermaid labels containing three dashes', async () => {
    const source = 'flowchart TD\n  A[---] --> B[Done]'
    withData({ mermaid: source })
    renderViewer()

    await waitFor(() => expect(runtime.mermaidCalls).toHaveLength(1))
    expect(runtime.mermaidCalls[0].source).toBe(source)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('rejects Mermaid directives and resource-bearing source before loading its renderer', () => {
    withData({ mermaid: 'sequenceDiagram\n%%{init: {"securityLevel":"loose"}}%%' })
    renderViewer()

    expect(screen.getByRole('alert')).toHaveTextContent(EN.diagram.policyBlocked)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('does not load Mermaid for a sequence source containing an external target', () => {
    withData({ mermaid: 'sequenceDiagram\n  Alice->>Bob: https://example.invalid/resource.svg' })
    renderViewer()

    expect(screen.getByRole('alert')).toHaveTextContent(EN.diagram.policyBlocked)
    expect(runtime.mermaidCalls).toHaveLength(0)
  })

  it('hands the runtime a loader whose data and resource reads both reject', async () => {
    withData(VALID_SOURCE)
    renderViewer()
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))

    const loader = runtime.embedCalls[0].options.loader as {
      load: (uri: string) => Promise<string>
      sanitize: (uri: string) => Promise<string>
    }
    await expect(loader.load('https://evil.example/data.csv')).rejects.toThrow(
      'External chart data is disabled'
    )
    await expect(loader.sanitize('https://evil.example/image.png')).rejects.toThrow(
      'External chart data is disabled'
    )
  })

  it('hides redundant ready labels while retaining the output format and warning', async () => {
    withData(VALID_SOURCE)
    const viewer = renderViewer(undefined, <button type="button">Revenue schließen</button>)

    await waitFor(() => expect(viewer.container.querySelector('svg')).toBeInTheDocument())
    const figure = viewer.container.querySelector('figure')!
    const chart = figure.querySelector('svg')!
    const close = screen.getByRole('button', { name: 'Revenue schließen' })
    const receipt = figure.querySelector('figcaption')!

    expect(screen.queryByText(EN.state.ready)).toBeNull()
    expect(screen.getByText('SVG')).toBeInTheDocument()
    expect(screen.getByText('ROUNDING: Totals are rounded to whole orders.')).toBeInTheDocument()
    expect(chart.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(close.parentElement).toBe(figure)
    expect(close.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('labels the figure from the source description, then persisted artifact title', () => {
    withData(VALID_SOURCE)
    const labeled = renderViewer()
    expect(labeled.container.querySelector('figure')).toHaveAccessibleName('Orders by month')

    withData({ ...VALID_SOURCE, description: undefined })
    const bare = renderViewer()
    expect(bare.container.querySelector('figure')).toHaveAccessibleName(ARTIFACT_TITLE)
  })

  it('finalizes the view when the viewer unmounts', async () => {
    withData(VALID_SOURCE)
    const viewer = renderViewer()
    await waitFor(() => expect(runtime.embedCalls).toHaveLength(1))

    viewer.unmount()
    await waitFor(() => expect(runtime.finalized).toBe(true))
  })

  it('takes an already-loaded revision from props and issues no second read', () => {
    const read: ArtifactRevisionRead = {
      receipt: READY_RECEIPT,
      source_json: VALID_SOURCE,
      instance: { title: ARTIFACT_TITLE },
    }
    renderViewer(read)
    expect(query.refs).toEqual([null])
    expect(screen.queryByText(EN.state.ready)).toBeNull()
  })
})

describe('denyLoaderNetwork', () => {
  const fakeLoader = {
    marker: 'kept',
    load: async () => 'loaded',
    sanitize: async () => 'sanitized',
  }

  it('rejects load and sanitize while the rest of the surface passes through', async () => {
    const denied = denyLoaderNetwork(fakeLoader as unknown as EmbedLoader) as unknown as {
      load: (uri: string) => Promise<string>
      sanitize: (uri: string) => Promise<string>
      marker: string
    }
    await expect(denied.load('x')).rejects.toThrow('External chart data is disabled')
    await expect(denied.sanitize('x')).rejects.toThrow('External chart data is disabled')
    expect(denied.marker).toBe('kept')
  })
})

const PPW603_FIXTURE: {
  pageRef: string
  reads: Record<string, ArtifactRevisionRead>
  outputs: Record<string, string>
} = {
  pageRef: 'aaaaaaaa-0000-4000-8000-000000000001',
  reads: {
    'aaaaaaaa-0000-4000-8000-000000000001': {
      receipt: {
        artifact_ref: 'art_aaaaaaaaaaaaaaaaaaaaaa',
        revision_ref: 'aaaaaaaa-0000-4000-8000-000000000001',
        operation_ref: null,
        state: 'ready',
        outputs: [],
        warnings: [],
      },
      source_json: {
        schema: 'page.v1',
        template: 'custom',
        title: 'PPW603 composed review',
        sections: [
          {
            kind: 'text',
            text: '## Composed private review\n\nExact pinned source.',
          },
          {
            kind: 'chart',
            artifact_ref: 'art_bbbbbbbbbbbbbbbbbbbbbb',
            revision_ref: 'aaaaaaaa-0000-4000-8000-000000000002',
          },
          {
            kind: 'diagram',
            artifact_ref: 'art_cccccccccccccccccccccc',
            revision_ref: 'aaaaaaaa-0000-4000-8000-000000000003',
          },
          {
            kind: 'document',
            artifact_ref: 'art_dddddddddddddddddddddd',
            revision_ref: 'aaaaaaaa-0000-4000-8000-000000000004',
          },
          {
            kind: 'presentation',
            artifact_ref: 'art_eeeeeeeeeeeeeeeeeeeeee',
            revision_ref: 'aaaaaaaa-0000-4000-8000-000000000005',
          },
          {
            kind: 'asset',
            artifact_ref: 'art_bbbbbbbbbbbbbbbbbbbbbb',
            revision_ref: 'aaaaaaaa-0000-4000-8000-000000000002',
            text: 'Pinned chart image',
          },
        ],
      },
      instance: {
        title: 'PPW603 composed review',
      },
    },
    'aaaaaaaa-0000-4000-8000-000000000002': {
      receipt: {
        artifact_ref: 'art_bbbbbbbbbbbbbbbbbbbbbb',
        revision_ref: 'aaaaaaaa-0000-4000-8000-000000000002',
        operation_ref: null,
        state: 'ready',
        outputs: [
          {
            format: 'png',
            state: 'ready',
            output_ref: 'bbbbbbbb-0000-4000-8000-000000000001',
          },
        ],
        warnings: [],
      },
      source_json: {
        data: {
          values: [
            {
              quarter: 'Q1',
              amount: 12,
            },
            {
              quarter: 'Q2',
              amount: 18,
            },
          ],
        },
        mark: 'bar',
        encoding: {
          x: {
            field: 'quarter',
            type: 'ordinal',
          },
          y: {
            field: 'amount',
            type: 'quantitative',
          },
        },
      },
      instance: {
        title: 'Pinned chart',
      },
    },
    'aaaaaaaa-0000-4000-8000-000000000003': {
      receipt: {
        artifact_ref: 'art_cccccccccccccccccccccc',
        revision_ref: 'aaaaaaaa-0000-4000-8000-000000000003',
        operation_ref: null,
        state: 'ready',
        outputs: [],
        warnings: [],
      },
      source_json: {
        mermaid: 'flowchart LR\n  A[Buyer] --> B[Seller]',
      },
      instance: {
        title: 'Pinned diagram',
      },
    },
    'aaaaaaaa-0000-4000-8000-000000000004': {
      receipt: {
        artifact_ref: 'art_dddddddddddddddddddddd',
        revision_ref: 'aaaaaaaa-0000-4000-8000-000000000004',
        operation_ref: null,
        state: 'ready',
        outputs: [
          {
            format: 'pdf',
            state: 'ready',
            output_ref: 'bbbbbbbb-0000-4000-8000-000000000002',
          },
          {
            format: 'docx',
            state: 'ready',
            output_ref: 'bbbbbbbb-0000-4000-8000-000000000003',
          },
        ],
        warnings: [],
      },
      source_json: {
        schema: 'document.v1',
        spec: {
          title: 'Pinned document',
          blocks: [],
        },
      },
      instance: {
        title: 'Pinned document',
      },
    },
    'aaaaaaaa-0000-4000-8000-000000000005': {
      receipt: {
        artifact_ref: 'art_eeeeeeeeeeeeeeeeeeeeee',
        revision_ref: 'aaaaaaaa-0000-4000-8000-000000000005',
        operation_ref: null,
        state: 'ready',
        outputs: [
          {
            format: 'pdf',
            state: 'ready',
            output_ref: 'bbbbbbbb-0000-4000-8000-000000000004',
          },
          {
            format: 'pptx',
            state: 'ready',
            output_ref: 'bbbbbbbb-0000-4000-8000-000000000005',
          },
        ],
        warnings: [],
      },
      source_json: {
        schema: 'presentation.v1',
        spec: {
          title: 'Pinned deck',
          slides: [
            {
              layout: 'title',
              title: 'Deck first',
              body: 'Exact first slide',
            },
            {
              layout: 'table',
              title: 'Deck last',
              headers: ['Region', 'Revenue', 'Forecast', 'Variance', 'Notes', 'Owner'],
              rows: [
                ['North', '120000 EUR', '130000 EUR', '10000 EUR', 'Complete figures', 'Owner A'],
                ['South', '90000 EUR', '100000 EUR', '10000 EUR', 'Complete figures', 'Owner B'],
              ],
            },
          ],
        },
      },
      instance: {
        title: 'Pinned deck',
      },
    },
  },
  outputs: {
    image: 'bbbbbbbb-0000-4000-8000-000000000001',
    pdf: 'bbbbbbbb-0000-4000-8000-000000000002',
    docx: 'bbbbbbbb-0000-4000-8000-000000000003',
    deckpdf: 'bbbbbbbb-0000-4000-8000-000000000004',
    pptx: 'bbbbbbbb-0000-4000-8000-000000000005',
  },
}

describe('PPW-603 composed private Page', () => {
  it('keeps all six exact sections and document/deck output identities while deck keys select slides', async () => {
    query.state = 'data'
    query.byRef = PPW603_FIXTURE.reads
    const sourceBefore = JSON.stringify(PPW603_FIXTURE.reads)
    const viewer = renderWithIntl(<PageView pageRef={PPW603_FIXTURE.pageRef} />)
    await waitFor(() => expect(viewer.container.querySelectorAll('svg[role="img"]')).toHaveLength(2))
    expect(screen.getByRole('heading', { name: 'PPW603 composed review' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Composed private review' })).toBeInTheDocument()
    expect(viewer.container.querySelector('article > div')?.children).toHaveLength(6)
    expect(new Set(query.refs.filter(Boolean))).toEqual(new Set(Object.keys(PPW603_FIXTURE.reads)))
    expect(screen.getByRole('img', { name: 'Pinned chart image' })).toBeInTheDocument()
    expect(screen.getByTitle('PPW603 composed review PDF preview')).toBeInTheDocument()
    const deck = screen.getByRole('region', { name: EN.deck.textPreview })
    fireEvent.keyDown(deck, { key: 'End' })
    expect(within(deck).getByRole('heading', { name: 'Deck last' })).toBeInTheDocument()
    const tableRegion = viewer.container.querySelector('[data-presentation-table-scroll]')!
    fireEvent.keyDown(tableRegion, { key: 'ArrowLeft' })
    expect(within(deck).getByRole('heading', { name: 'Deck last' })).toBeInTheDocument()
    fireEvent.keyDown(deck, { key: 'Home' })
    expect(within(deck).getByRole('heading', { name: 'Deck first' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download', exact: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Download PowerPoint' }))
    await waitFor(() =>
      expect(outputs.calls).toEqual([{ ref: PPW603_FIXTURE.outputs.pptx, format: 'pptx' }])
    )
    const fetchBytes = vi
      .fn()
      .mockResolvedValue({ ok: true, blob: async () => new Blob(['controlled DOCX bytes']) })
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchBytes)
    const originalURL = globalThis.URL
    vi.stubGlobal(
      'URL',
      class extends originalURL {
        static createObjectURL() {
          return 'blob:composed-download'
        }
        static revokeObjectURL() {}
      }
    )
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Download DOCX' }))
    await waitFor(() => expect(fetchBytes).toHaveBeenCalledTimes(1))
    expect(String(fetchBytes.mock.calls[0][0])).toContain(
      `/api/artifact-outputs/${PPW603_FIXTURE.outputs.docx}/content`
    )
    expect(JSON.stringify(PPW603_FIXTURE.reads)).toBe(sourceBefore)
    vi.stubGlobal('URL', originalURL)
  })
})
