import type { VisualizationSpec } from 'vega-embed/build/embed'

import { CHART_SCHEMA_PIN } from '../chart-policy'

export type ChartFixtureRow = Record<string, string | number | boolean | null>
export type ChartFixtureSource = Extract<VisualizationSpec, { mark: unknown }> &
  Record<string, unknown> & { data: { values: ChartFixtureRow[] } }

export interface AcceptedChartFixture {
  id:
    | 'bar'
    | 'line'
    | 'scatter'
    | 'selection'
    | 'empty'
    | 'null-zero'
    | 'long-category'
    | 'unicode'
    | 'narrow'
  title: string
  createSource: () => ChartFixtureSource
  hostWidth?: number
  selection?: { field: string; value: string }
}

function categories(
  rows: ChartFixtureRow[],
  mark: 'bar' | 'line' | 'point' = 'bar'
): ChartFixtureSource {
  return {
    $schema: CHART_SCHEMA_PIN,
    width: 640,
    height: 240,
    data: { values: rows },
    mark,
    encoding: {
      x: { field: 'category', type: 'nominal' },
      y: { field: 'value', type: 'quantitative' },
    },
  }
}

export const LONG_CHART_CATEGORY =
  'A complete category with a deliberately long name that must remain available in the chart data'

/** Constructors return fresh specs and mutable rows: Vega adds private tuple symbols to rows. */
export const acceptedChartFixtures: readonly AcceptedChartFixture[] = [
  {
    id: 'bar',
    title: 'Balken / bar',
    createSource: () =>
      categories([
        { category: 'A', value: 12 },
        { category: 'B', value: 0 },
      ]),
  },
  {
    id: 'line',
    title: 'Linie / line',
    createSource: () =>
      categories(
        [
          { category: '2025-01', value: 12 },
          { category: '2025-02', value: 8 },
          { category: '2025-03', value: 15 },
        ],
        'line'
      ),
  },
  {
    id: 'scatter',
    title: 'Punktwolke / scatter',
    createSource: () => ({
      $schema: CHART_SCHEMA_PIN,
      data: {
        values: [
          { x: 1, y: 4 },
          { x: 2, y: 1 },
          { x: 3, y: 8 },
        ],
      },
      mark: 'point',
      encoding: {
        x: { field: 'x', type: 'quantitative' },
        y: { field: 'y', type: 'quantitative' },
      },
    }),
  },
  {
    id: 'selection',
    title: 'Auswahl / point selection',
    selection: { field: 'category', value: 'B' },
    createSource: () => ({
      ...categories(
        [
          { category: 'A', value: 12 },
          { category: 'B', value: 8 },
        ],
        'point'
      ),
      params: [{ name: 'picked', select: { type: 'point', fields: ['category'] } }],
      encoding: {
        x: { field: 'category', type: 'nominal' },
        y: { field: 'value', type: 'quantitative' },
        color: { condition: { param: 'picked', value: 'green' }, value: 'gray' },
      },
    }),
  },
  { id: 'empty', title: 'Leere Daten / empty rows', createSource: () => categories([]) },
  {
    id: 'null-zero',
    title: 'Null gegen 0 / missing versus zero',
    createSource: () =>
      categories([
        { category: 'Missing', value: null },
        { category: 'Zero', value: 0 },
        { category: 'Positive', value: 5 },
      ]),
  },
  {
    id: 'long-category',
    title: 'Lange Kategorie / long category',
    createSource: () => categories([{ category: LONG_CHART_CATEGORY, value: 7 }]),
  },
  {
    id: 'unicode',
    title: 'Unicode categories',
    createSource: () =>
      categories([
        { category: 'Größe — Wien', value: 4 },
        { category: '東京', value: 6 },
        { category: '📊 café', value: 8 },
      ]),
  },
  {
    id: 'narrow',
    title: 'Schmale Breite / narrow host',
    hostWidth: 180,
    createSource: () =>
      categories([
        { category: 'A', value: 1 },
        { category: 'B', value: 2 },
        { category: 'C', value: 3 },
      ]),
  },
]

export const forgedUrlChartFixture = {
  id: 'forged-url',
  title: 'Gefälschte URL / forged remote data',
  createSource: (): Record<string, unknown> => ({
    $schema: CHART_SCHEMA_PIN,
    data: { url: 'https://forged.invalid/private-data.json' },
    mark: 'bar',
    encoding: { x: { field: 'category', type: 'nominal' } },
  }),
} as const
