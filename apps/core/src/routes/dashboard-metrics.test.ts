import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DashboardMetricsQuerySchema } from './dashboard-metrics'

const dashboardMetricsSource = readFileSync(resolve(__dirname, 'dashboard-metrics.ts'), 'utf8')
const partitionExclusion = 'AND c.relispartition = false'

function assertDashboardMetricsExcludesPartitionChildren(source: string): void {
  const queryStart = source.indexOf('FROM pg_class c')
  const queryEnd = source.indexOf('ORDER BY c.relname ASC', queryStart)
  const tableMetadataQuery = source.slice(queryStart, queryEnd)

  expect(queryStart).toBeGreaterThanOrEqual(0)
  expect(queryEnd).toBeGreaterThan(queryStart)
  expect(tableMetadataQuery).toMatch(/^\s*AND c\.relispartition = false\s*$/m)
  expect(tableMetadataQuery).not.toMatch(/\bOR\b/)
}

describe('dashboard metrics request bounds', () => {
  it('defers table-wide aggregation unless explicitly requested', () => {
    expect(
      DashboardMetricsQuerySchema.parse({
        include_global: 'false',
        window_days: '30',
      })
    ).toMatchObject({
      include_global: false,
      include_table_metrics: false,
      window_days: 30,
    })

    expect(
      DashboardMetricsQuerySchema.parse({
        include_global: 'false',
        include_table_metrics: 'true',
        window_days: '30',
      }).include_table_metrics
    ).toBe(true)
  })

  it('keeps partition children out of catalog-driven table metrics', () => {
    assertDashboardMetricsExcludesPartitionChildren(dashboardMetricsSource)
  })

  it('fails closed if the partition-child exclusion is removed or relaxed', () => {
    const constructedWithoutExclusion = dashboardMetricsSource.replace(partitionExclusion, '')
    const constructedWithRelaxedExclusion = dashboardMetricsSource.replace(
      partitionExclusion,
      'AND c.relispartition IS NOT NULL'
    )

    expect(() =>
      assertDashboardMetricsExcludesPartitionChildren(constructedWithoutExclusion)
    ).toThrow()
    expect(() =>
      assertDashboardMetricsExcludesPartitionChildren(constructedWithRelaxedExclusion)
    ).toThrow()
  })
})
