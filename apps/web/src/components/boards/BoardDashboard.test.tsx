import { render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import type { BoardQueryMetricsSection } from '@sara/contracts'
import { BoardDashboard } from '@/features/boards/BoardDashboard'

const metrics: BoardQueryMetricsSection = {
  state: 'complete',
  as_of: '2026-10-04T08:00:00.000Z',
  data_epoch: '1',
  descriptors: [
    {
      key: 'date_view_total',
      operation: 'count_all',
      field: null,
      filtered: true,
      value_kind: 'count',
      unit: null,
    },
  ],
  grouping: null,
  groups_are_additive: true,
  global: {
    population_count: '314',
    results: [
      {
        key: 'date_view_total',
        state: 'complete',
        value: '314',
        empty: false,
        empty_reason: null,
        population_count: '314',
        value_count: '314',
        missing_count: '0',
      },
    ],
  },
  groups: [],
  group_total: null,
  hidden_group_count: null,
  groups_has_more: false,
}

describe('BoardDashboard date total', () => {
  it.each([
    ['en', 'Entries in this range', 'Saved view metrics'],
    ['de', 'Einträge im Zeitraum', 'Kennzahlen der gespeicherten Ansicht'],
  ] as const)(
    'labels the generated range count in %s without changing its value',
    (locale, label, metricsLabel) => {
      const messages = {
        boards: {
          dateView: {
            metrics: metricsLabel,
            totalMetric: label,
            metricState: { unavailable: locale === 'de' ? 'Nicht verfügbar' : 'Unavailable' },
          },
        },
      }
      const rendered = render(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <BoardDashboard metrics={metrics} fieldType="date" timeZone="Europe/Vienna" />
        </NextIntlClientProvider>
      )

      const metric = screen
        .getByTestId('board-dashboard')
        .querySelector('[data-metric-key="date_view_total"]')
      expect(metric).not.toBeNull()
      expect(within(metric as HTMLElement).getByText(label)).toBeInTheDocument()
      expect(within(metric as HTMLElement).getByText('314')).toBeInTheDocument()
      expect(metric).not.toHaveTextContent('date_view_total')

      rendered.rerender(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <BoardDashboard
            metrics={{
              ...metrics,
              descriptors: [
                {
                  ...metrics.descriptors[0]!,
                  operation: 'count_values',
                  field: {
                    field: { scope: 'object', field_id: '11111111-1111-4111-8111-111111111111' },
                    field_key: 'custom_total',
                    field_type: 'number',
                    name: 'Owner total',
                  },
                },
              ],
            }}
            fieldType="date"
            timeZone="Europe/Vienna"
          />
        </NextIntlClientProvider>
      )
      expect(within(metric as HTMLElement).getByText('Owner total')).toBeInTheDocument()
    }
  )
})
