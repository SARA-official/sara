import { describe, expect, it } from 'vitest'

import {
  portfolioCompletion,
  portfolioTotals,
  rollUpProject,
  type PortfolioFacetCounts,
  type ProjectSnapshot,
} from '../src/portfolio.js'
import type { SourceRef, WorkItem, WorkItemStatus } from '../src/index.js'

const T0 = Date.parse('2026-09-08T16:00:00.000Z')
const INSTALLATION = 'installation-a'
const FACETS: PortfolioFacetCounts = { sessions: 2, decisions: 1, blockers: 1, milestones: 3 }

const item = (
  id: string,
  status: WorkItemStatus,
  rawStatus = status,
  refs: readonly SourceRef[] = [{ source: 'sara', externalId: id }],
  title = id
): WorkItem => ({
  id,
  refs,
  title: { value: title, source: 'sara', observedAtMs: T0 },
  status: { value: status, source: 'sara', observedAtMs: T0 },
  rawStatus,
})

const project = (
  projectKey: string,
  items: readonly WorkItem[],
  overrides: Partial<ProjectSnapshot> = {}
): ProjectSnapshot => ({
  scope: { installationId: INSTALLATION, projectKey },
  read: true,
  observedAtMs: T0,
  maximumAgeMs: 60_000,
  health: 'healthy',
  facets: FACETS,
  sourceConflicts: [],
  items,
  ...overrides,
})

const totals = (
  snapshots: readonly ProjectSnapshot[],
  filter?: Parameters<typeof portfolioTotals>[1]['filter']
) => portfolioTotals(snapshots, { installationId: INSTALLATION, nowMs: T0 + 1_000, filter })

describe('project source state', () => {
  it('keeps scope, freshness, health and facets explicit', () => {
    expect(rollUpProject(project('sara', [item('s1', 'done')]), T0 + 1_000)).toMatchObject({
      scope: { installationId: INSTALLATION, projectKey: 'sara' },
      ageMs: 1_000,
      stale: false,
      health: 'healthy',
      facets: FACETS,
    })
  })

  it('excludes unread and stale data and refuses completion', () => {
    const result = totals([
      project('sara', [item('s1', 'done')]),
      project('quarterlo', [item('b1', 'done')], {
        read: false,
        unreadReason: 'source timed out',
      }),
      project('archive', [item('a1', 'done')], { observedAtMs: T0 - 120_000 }),
    ])
    expect(result.counted).toBe(1)
    expect(result.unreadProjects).toEqual(['quarterlo'])
    expect(result.staleProjects).toEqual(['archive'])
    expect(portfolioCompletion(result)).toMatchObject({
      ratio: null,
      blockedBy: expect.arrayContaining([
        expect.stringContaining('quarterlo'),
        expect.stringContaining('archive'),
      ]),
    })
  })

  it('denies foreign installation scope', () => {
    const result = totals([
      project('sara', [item('s1', 'done')]),
      project('foreign', [item('f1', 'done')], {
        scope: { installationId: 'installation-b', projectKey: 'foreign' },
      }),
    ])
    expect(result.counted).toBe(1)
    expect(result.scopeDenials).toEqual(['installation-b/foreign'])
    expect(portfolioCompletion(result).ratio).toBeNull()
  })

  it('surfaces unhealthy sources and adapter conflicts', () => {
    const result = totals([
      project('sara', [item('s1', 'done')], {
        health: 'degraded',
        sourceConflicts: [{ sourceKey: 'sara:2:s1', reason: 'DUPLICATE_SOURCE_KEY' }],
      }),
    ])
    expect(result.unhealthyProjects).toEqual(['sara'])
    expect(result.sourceConflicts).toEqual(['sara:sara:2:s1:DUPLICATE_SOURCE_KEY'])
    expect(portfolioCompletion(result).ratio).toBeNull()
  })
})

describe('cross-project identity', () => {
  it('counts a mirrored source identity once with duplicate evidence', () => {
    const shared = [{ source: 'github' as const, externalId: '42' }]
    const result = totals([
      project('sara', [item('sara-local', 'done', 'done', shared, 'Shared item')]),
      project('quarterlo', [item('quarterlo-local', 'done', 'done', shared, 'Shared item')]),
    ])
    expect(result.counted).toBe(1)
    expect(result.byStatus.done).toBe(1)
    expect(result.duplicates).toEqual([
      { identity: 'github:2:42', projects: ['quarterlo', 'sara'] },
    ])
    expect(portfolioCompletion(result)).toEqual({ ratio: 1, done: 1, counted: 1 })
  })

  it('excludes conflicting content and refuses completion', () => {
    const shared = [{ source: 'github' as const, externalId: '42' }]
    const result = totals([
      project('sara', [item('sara-local', 'done', 'done', shared, 'Shared item')]),
      project('quarterlo', [item('quarterlo-local', 'open', 'open', shared, 'Shared item')]),
    ])
    expect(result.counted).toBe(0)
    expect(result.byStatus.done).toBe(0)
    expect(result.identityConflicts).toEqual([
      {
        identity: 'github:2:42',
        projects: ['quarterlo', 'sara'],
        reason: 'SOURCE_IDENTITY_CONTENT_MISMATCH',
      },
    ])
    expect(portfolioCompletion(result).ratio).toBeNull()
  })

  it('does not join equal local ids without source identity', () => {
    const result = totals([
      project('sara', [item('same-local-id', 'done', 'done', [])]),
      project('quarterlo', [item('same-local-id', 'open', 'open', [])]),
    ])
    expect(result.counted).toBe(2)
    expect(result.duplicates).toEqual([])
  })
})

describe('filters and honest completion', () => {
  it('filters projects and health and totals selected facets', () => {
    const result = totals(
      [
        project('sara', [item('s1', 'done')]),
        project('quarterlo', [item('b1', 'open')], { health: 'degraded' }),
      ],
      { projectKeys: ['sara'], health: ['healthy'] }
    )
    expect(result.projects.map(({ scope }) => scope.projectKey)).toEqual(['sara'])
    expect(result.facets).toEqual(FACETS)
    expect(portfolioCompletion(result)).toEqual({ ratio: 1, done: 1, counted: 1 })
  })

  it('filters statuses without publishing a narrowed completion ratio', () => {
    const result = totals([project('sara', [item('s1', 'done'), item('s2', 'open')])], {
      statuses: ['done'],
    })
    expect(result.counted).toBe(1)
    expect(portfolioCompletion(result)).toMatchObject({
      ratio: null,
      blockedBy: expect.arrayContaining([expect.stringContaining('status filter')]),
    })
  })

  it('suppresses completion for unknown statuses and an empty portfolio', () => {
    const unknown = totals([project('sara', [item('s1', 'unknown', 'triage')])])
    expect(unknown.projects[0]?.unmappedRawStatuses).toEqual(['triage'])
    expect(portfolioCompletion(unknown).ratio).toBeNull()
    expect(portfolioCompletion(totals([]))).toEqual({
      ratio: null,
      blockedBy: ['nothing was counted'],
    })
  })
})
