import { describe, expect, it, vi } from 'vitest'
import type { ContactCommunicationMetricsService } from '../../metrics/communicationMetrics'
import type { ContactOverviewProjectionSnapshot } from '../ContactOverviewProjectionService'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../../config/database'
import {
  ContactOverviewReader,
  OpenDraftReader,
  readyCount,
  trafficRatioBps,
  type ContactOverviewReaderDependencies,
} from '../overview-reader'

const tenantId = '00000000-0000-4000-8000-000000000001'
const principalId = '00000000-0000-4000-8000-000000000002'
const contactId = '00000000-0000-4000-8000-000000000003'
const request = {
  tenantId,
  user: { id: principalId },
  log: { error: vi.fn() },
} as never

type ContactTrafficRead = Awaited<ReturnType<ContactCommunicationMetricsService['read']>>

function preparedSnapshot(
  overrides: Partial<ContactOverviewProjectionSnapshot> = {}
): ContactOverviewProjectionSnapshot {
  const storedTraffic: ContactTrafficRead = {
    scope: {
      tenantId,
      principalId,
      contactId,
      perspective: 'personal',
      accountIds: [],
      addresses: [],
      permissionRevision: 'permission-1',
      sourceKnown: true,
      sourceCoverage: 'complete',
      sourceWatermark: null,
      fingerprint: 'fingerprint-1',
      // The metrics service reads `scope.mailCoverage.since` for the window it prints.
      mailCoverage: {
        quality: 'complete_since',
        since: '2026-09-01T00:00:00.000Z',
        reasonCode: null,
        accounts: [],
      },
    },
    coverage: {
      quality: 'complete',
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-09-01T12:00:00.000Z',
      since: '2026-09-01T00:00:00.000Z',
      reasonCodes: [],
    },
    metrics: {
      policyVersion: 'contacts.communication-metrics.v1',
      inputVersion: 'metrics-1',
      coverage: {
        quality: 'complete',
        from: '2026-09-01T00:00:00.000Z',
        to: '2026-09-01T12:00:00.000Z',
        since: '2026-09-01T00:00:00.000Z',
        reasonCodes: [],
      },
      counts: { inbound: 2, outbound: 1, total: 3, relation: 'exact' },
      lastInboundAt: null,
      lastOutboundAt: null,
      lastSender: 'inbound',
      inBps: 667,
      outBps: 333,
      frequent: false,
      goneQuiet: false,
      neverAnsweredRecorded: false,
      windowDays: 90,
      frequentThreshold: 9,
      quietAfterDays: 30,
    },
  }
  return {
    state: 'ready',
    asOf: '2026-09-01T10:00:00.000Z',
    scope: storedTraffic.scope,
    attention: {
      source: 'contact_waiting_assessment',
      quality: 'complete',
      reasonCodes: [],
      generatedAt: '2026-09-01T10:00:00.000Z',
      sourceWatermark: null,
      projectionVersion: 'waiting-1',
      data: [],
    },
    traffic: {
      source: 'communication_metrics',
      quality: storedTraffic.coverage.quality,
      reasonCodes: storedTraffic.coverage.reasonCodes,
      generatedAt: '2026-09-01T10:00:00.000Z',
      sourceWatermark: null,
      projectionVersion: 'metrics-1',
      mailCoverage: storedTraffic.scope.mailCoverage,
      data: storedTraffic.metrics,
    },
    ...overrides,
  }
}

function dependencies(
  overrides: Partial<ContactOverviewReaderDependencies> = {}
): ContactOverviewReaderDependencies {
  const base: ContactOverviewReaderDependencies = {
    projection: { read: vi.fn(async () => preparedSnapshot()) },
    wiki: {
      read: vi.fn(async () => ({
        source: 'object_wiki',
        quality: 'complete' as const,
        reasonCodes: [],
        generatedAt: '2026-09-01T10:00:00.000Z',
        sourceWatermark: '2026-09-01T09:00:00.000Z',
        projectionVersion: 'projection-1:4',
        data: {
          statement: 'Canonical summary',
          generatedAt: '2026-09-01T10:00:00.000Z',
          sourceCount: 2,
          projectionVersion: 'projection-1:4',
          limitations: [],
        },
      })),
    },
    proposals: {
      read: vi.fn(async () => ({
        items: [],
        total: 0,
        quality: 'complete' as const,
      })),
    },
    tasks: {
      read: vi.fn(async () => ({
        items: [],
        total: 0,
        quality: 'complete' as const,
      })),
    },
    drafts: {
      read: vi.fn(async () => ({ items: [], total: 0, quality: 'complete' as const })),
    },
  }
  return { ...base, ...overrides }
}

describe('W03-A2 contact overview reader', () => {
  it('W09-A1-T01 rejects an inaccessible contact before reading its dependent sources', async () => {
    const denied = new Error('not_found')
    const deps = dependencies({
      projection: {
        read: vi.fn(async () => {
          throw denied
        }),
      },
    })

    await expect(
      new ContactOverviewReader(deps).read(request, contactId, 'request-denied')
    ).rejects.toBe(denied)
    expect([
      vi.mocked(deps.wiki!.read).mock.calls.length,
      vi.mocked(deps.proposals!.read).mock.calls.length,
      vi.mocked(deps.tasks!.read).mock.calls.length,
      vi.mocked(deps.drafts!.read).mock.calls.length,
    ]).toEqual([0, 0, 0, 0])
  })

  it('returns honest pending metadata and unknown attention/traffic counts on a cold snapshot', async () => {
    const deps = dependencies({
      projection: {
        read: vi.fn(async () => ({
          state: 'pending' as const,
          asOf: null,
          scope: null,
          attention: null,
          traffic: null,
        })),
      },
    })
    const result = await new ContactOverviewReader(deps).read(request, contactId, 'request-cold')
    expect(deps.projection!.read).toHaveBeenCalledWith({ tenantId, principalId, contactId })
    expect(result.data?.projection_state).toEqual({
      attention: { state: 'pending', as_of: null },
      traffic: { state: 'pending', as_of: null },
    })
    expect(result.data?.needs_you_count).toEqual({ value: null, relation: 'unknown' })
    expect(result.data?.traffic).toEqual({
      inbound: { value: null, relation: 'unknown' },
      outbound: { value: null, relation: 'unknown' },
      ratio_bps: null,
    })
    expect(result.freshness.generated_at).toBeNull()
    expect(result.coverage.reason_codes).toContain('overview_projection_pending')
  })

  it('W08-A1 returns action owner and target, ready detail, and real UI routes', async () => {
    const deps = dependencies({
      projection: {
        read: vi.fn(async () =>
          preparedSnapshot({
            attention: {
              source: 'contact_waiting_assessment',
              quality: 'complete' as const,
              reasonCodes: [],
              generatedAt: null,
              sourceWatermark: null,
              projectionVersion: 'waiting-1',
              data: [
                {
                  id: 'waiting-1',
                  code: 'waiting_for_us',
                  evidenceHref: '/api/evidence',
                  ownerRef: principalId,
                  action: {
                    code: 'review_waiting',
                    targetRef: `contact:${contactId}`,
                    href: `/contacts/${contactId}?tab=communication`,
                  },
                },
              ],
            },
          })
        ),
      },
      proposals: {
        read: vi.fn(async () => ({
          items: [
            {
              id: 'proposal-1',
              status: 'proposed',
              title: 'Review draft',
              originalText: 'Original source text',
              finalText: 'Edited text',
              actions: ['accept', 'reject'],
              sourceRefs: ['interaction:source-1'],
              type: 'draft_reply',
              authorAgentRef: 'agent-1',
              createdAt: '2026-09-01T10:00:00.000Z',
              updatedAt: '2026-09-01T11:00:00.000Z',
              acceptedAt: null,
              executedAt: null,
              version: '2026-09-01T11:00:00.000Z',
            },
          ] as never,
          total: 1,
          quality: 'complete' as const,
        })),
      },
      tasks: {
        read: vi.fn(async () => ({
          items: [
            { id: 'task-1', title: 'Call contact', nextAction: 'Schedule a call', ready: true },
          ] as never,
          total: 1,
          quality: 'complete' as const,
        })),
      },
    })
    const data = (await new ContactOverviewReader(deps).read(request, contactId, 'request-w08'))
      .data!
    expect(data.attention_items[0]).toMatchObject({
      owner_ref: principalId,
      action: { code: 'review_waiting', target_ref: `contact:${contactId}` },
    })
    expect(data.ready_items).toMatchObject([
      {
        title: 'Review draft',
        detail: 'Edited text',
        // The paged proposals list on the Data tab, at this proposal's row.
        href: `/contacts/${contactId}?tab=data#proposal-proposal-1`,
        actions: ['accept', 'reject'],
        proposal_id: 'proposal-1',
        author_agent_ref: 'agent-1',
        created_at: '2026-09-01T10:00:00.000Z',
        updated_at: '2026-09-01T11:00:00.000Z',
        accepted_at: null,
        executed_at: null,
        version: '2026-09-01T11:00:00.000Z',
        feed_item_id: null,
      },
      {
        title: 'Call contact',
        detail: 'Schedule a call',
        href: '/tasks?task=task-1',
        actions: ['inspect'],
      },
    ])
    // "See all" opens the contact's own paged lists, never the tenant-wide task list.
    expect(data.previews.map((item) => item.full_view_href)).toEqual([
      `/contacts/${contactId}?tab=data#contact-proposals`,
      `/contacts/${contactId}?tab=data#contact-tasks`,
      `/contacts/${contactId}?compose=new`,
    ])
  })

  it('D-2 offers the principal’s open drafts to this contact, ready to continue, counted exactly', async () => {
    const draftId = '00000000-0000-4000-8000-0000000000d1'
    const untitled = '00000000-0000-4000-8000-0000000000d2'
    const deps = dependencies({
      drafts: {
        read: vi.fn(async () => ({
          items: [
            {
              id: draftId,
              subject: 'Next steps',
              recipients: ['Ada Lovelace <ada@example.test>', 'bob@example.test'],
              createdAt: '2026-09-01T10:00:00.000Z',
              updatedAt: '2026-09-02T10:00:00.000Z',
            },
            {
              id: untitled,
              subject: '',
              recipients: [],
              createdAt: '2026-09-01T09:00:00.000Z',
              updatedAt: '2026-09-01T09:00:00.000Z',
            },
          ],
          total: 7,
          quality: 'complete' as const,
        })),
      },
      tasks: {
        read: vi.fn(async () => ({
          items: [{ id: 'task-1', title: 'Call', nextAction: null, ready: true }] as never,
          total: 12,
          quality: 'complete' as const,
        })),
      },
    })
    const data = (await new ContactOverviewReader(deps).read(request, contactId, 'request-d')).data!
    expect(deps.drafts!.read).toHaveBeenCalledWith(tenantId, principalId, contactId)
    expect(data.ready_items.slice(0, 2)).toEqual([
      {
        id: `draft:${draftId}`,
        code: 'outbound_draft',
        capability: 'ready',
        title: 'Next steps',
        detail: 'Ada Lovelace <ada@example.test>, bob@example.test',
        href: `/contacts/${contactId}?compose=${draftId}`,
        actions: ['continue'],
        created_at: '2026-09-01T10:00:00.000Z',
        updated_at: '2026-09-02T10:00:00.000Z',
      },
      {
        // No subject yet: no title (the page names it), and no recipients: no detail.
        id: `draft:${untitled}`,
        code: 'outbound_draft',
        capability: 'ready',
        detail: null,
        href: `/contacts/${contactId}?compose=${untitled}`,
        actions: ['continue'],
        created_at: '2026-09-01T09:00:00.000Z',
        updated_at: '2026-09-01T09:00:00.000Z',
      },
    ])
    expect(data.previews.find((item) => item.section === 'drafts')).toEqual({
      section: 'drafts',
      items: [],
      count: { value: 7, relation: 'exact' },
      full_view_href: `/contacts/${contactId}?compose=new`,
    })
    // Everything ready, not what is listed: 7 drafts + 12 tasks + 0 proposals.
    expect(data.ready_count).toEqual({ value: 19, relation: 'exact' })
  })

  it('D-2 never claims a complete ready list when the drafts could not be read', async () => {
    const deps = dependencies({
      drafts: {
        read: vi.fn(async () => {
          throw Object.assign(new Error('relation "outbound_draft" does not exist'), {
            code: '42P01',
          })
        }),
      },
      tasks: {
        read: vi.fn(async () => ({ items: [], total: 2, quality: 'complete' as const })),
      },
    })
    const result = await new ContactOverviewReader(deps).read(request, contactId, 'request-u')
    expect(result.coverage.sources.find((item) => item.source === 'contacts_work')?.quality).toBe(
      'unknown'
    )
    expect(result.data?.previews.find((item) => item.section === 'drafts')?.count).toEqual({
      value: null,
      relation: 'unknown',
    })
    expect(result.data?.ready_count).toEqual({ value: 2, relation: 'lower_bound' })
  })

  it('D-2 counts ready work exactly only from complete sources, never 0 for unknown', () => {
    const complete = (total: number) => ({ total, quality: 'complete' as const })
    expect(readyCount([complete(0), complete(0), complete(0)])).toEqual({
      value: 0,
      relation: 'exact',
    })
    expect(readyCount([complete(0), { total: 0, quality: 'unknown' }])).toEqual({
      value: null,
      relation: 'unknown',
    })
    expect(readyCount([complete(3), { total: 1, quality: 'partial' }])).toEqual({
      value: 4,
      relation: 'lower_bound',
    })
  })

  it('D-2 reads only the principal’s own unsent drafts to this contact, newest first', async () => {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          return {
            rows: [
              {
                total: '3',
                id: 'draft-1',
                subject: '  Hello ',
                to_addrs: [{ name: 'Ada', email: 'ada@example.test' }, { email: 'b@example.test' }],
                created_at: new Date('2026-09-01T10:00:00.000Z'),
                updated_at: new Date('2026-09-02T10:00:00.000Z'),
              },
            ],
          }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('not used')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const result = await new OpenDraftReader(db).read(tenantId, principalId, contactId)
    expect(result).toEqual({
      items: [
        {
          id: 'draft-1',
          subject: 'Hello',
          recipients: ['Ada <ada@example.test>', 'b@example.test'],
          createdAt: '2026-09-01T10:00:00.000Z',
          updatedAt: '2026-09-02T10:00:00.000Z',
        },
      ],
      total: 3,
      quality: 'complete',
    })
    // This overview read must keep count and preview in one database round trip.
    expect(statements).toHaveLength(1)
    for (const query of statements) {
      expect(query.sql).toContain('FROM public.outbound_draft')
      expect(query.sql).toContain("state = 'draft'")
      expect(query.parameters).toEqual(expect.arrayContaining([tenantId, principalId, contactId]))
    }
    expect(statements[0]?.sql).toContain('ORDER BY updated_at DESC, id DESC')
  })
  it('D-2 preserves the exact draft total when the preview is empty', async () => {
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async () => ({
          rows: [
            {
              total: '3',
              id: null,
              subject: null,
              to_addrs: null,
              created_at: null,
              updated_at: null,
            },
          ],
        }),
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('not used')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const result = await new OpenDraftReader(db, 0).read(tenantId, principalId, contactId)
    expect(result).toEqual({ items: [], total: 3, quality: 'complete' })
  })
  it('T01 keeps contact data available when the wiki source is unreadable', async () => {
    const deps = dependencies({
      wiki: {
        read: vi.fn(async () => ({
          source: 'object_wiki',
          quality: 'unknown' as const,
          reasonCodes: ['wiki_unavailable'],
          generatedAt: null,
          sourceWatermark: null,
          projectionVersion: null,
          data: null,
        })),
      },
    })
    const result = await new ContactOverviewReader(deps).read(request, contactId, 'request-1')
    expect(result.data?.summary).toBeNull()
    expect(result.data?.traffic).toEqual({
      inbound: { value: 2, relation: 'exact' },
      outbound: { value: 1, relation: 'exact' },
      // Core states the share; the Web only turns basis points into widths.
      ratio_bps: { inbound: 6667, outbound: 3333 },
    })
    expect(result.availability.state).toBe('degraded')
    expect(result.coverage.quality).toBe('unknown')
    expect(result.coverage.reason_codes).toContain('wiki_unavailable')
  })

  it('states the exchange share only from two exact counts with something exchanged', () => {
    const exact = (value: number) => ({ value, relation: 'exact' as const })
    // 1 of 32 in: rounded apart, the two shares would add up to 10001; Core keeps them at 10000.
    expect(trafficRatioBps(exact(1), exact(31))).toEqual({ inbound: 312, outbound: 9688 })
    expect(trafficRatioBps(exact(0), exact(0))).toBeNull()
    expect(trafficRatioBps({ value: 3, relation: 'lower_bound' }, exact(1))).toBeNull()
    expect(trafficRatioBps({ value: null, relation: 'unknown' }, exact(1))).toBeNull()
  })

  it('T03 uses the stored projection generation time, never the GET time', async () => {
    const result = await new ContactOverviewReader(dependencies()).read(
      request,
      contactId,
      'request-2'
    )
    expect(result.data?.summary).toBe('Canonical summary')
    expect(result.freshness.generated_at).toBe('2026-09-01T10:00:00.000Z')
    expect(result.server_now).not.toBe(result.freshness.generated_at)
    expect(result.data?.projection_state).toEqual({
      attention: { state: 'ready', as_of: '2026-09-01T10:00:00.000Z' },
      traffic: { state: 'ready', as_of: '2026-09-01T10:00:00.000Z' },
    })
  })

  it('T04 lists each source once even when multiple cards use it', async () => {
    const deps = dependencies({
      proposals: {
        read: vi.fn(async () => ({ items: [], total: 1, quality: 'complete' as const })),
      },
      tasks: {
        read: vi.fn(async () => ({ items: [], total: 2, quality: 'complete' as const })),
      },
    })
    const result = await new ContactOverviewReader(deps).read(request, contactId, 'request-3')
    expect(result.coverage.sources.map((source) => source.source)).toEqual([
      'contact_scope',
      'object_wiki',
      'contact_waiting_assessment',
      'communication_metrics',
      'contacts_work',
    ])
  })
})
