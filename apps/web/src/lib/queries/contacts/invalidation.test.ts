import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead, ContactsV2ListRead } from '@/lib/api/contacts'

vi.mock('@/lib/api/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/contacts')>()),
  restoreContactsV2: vi.fn(async (id: string) => ({ id, record_version: 3 })),
}))

import {
  CONTACTS_V2_MUTATION_KINDS,
  contactsV2Keys,
  invalidateContactsReview,
  invalidateContactsV2,
  invalidateContactsV2Personal,
  restoreContactsV2TrashItem,
  type ContactsV2MutationKind,
} from './index'
import { invalidateContactRelationships } from '@/lib/queries/contacts-relations'
import { invalidateReviewNames } from '@/features/contacts/review/review-queries'

const A = '00000000-0000-4000-8000-0000000000a1'
const B = '00000000-0000-4000-8000-0000000000b2'
const identity = { userId: 'user', activeTenantId: 'tenant' }

const read = {
  scope: {
    tenant_id: 'tenant',
    principal_id: 'user',
    workspace_id: 'workspace',
    permission_revision: 'revision-1',
    account_ids: ['mail-a'],
  },
} as unknown as ContactsV2ListRead
const scope = contactsV2Keys.scope(read)

/**
 * One seeded cache entry per read the contacts surface keeps. The matrix below names, for every
 * mutation helper, exactly which of them a mutation makes stale — so a helper that forgets one
 * fails here instead of leaving a stale number on screen.
 */
const SEEDS: Record<string, readonly unknown[]> = {
  list: contactsV2Keys.list(read, { page: 1 }),
  facets: contactsV2Keys.facetSearch(read, { facet: 'company' }),
  detailA: contactsV2Keys.detail(read, A),
  detailB: contactsV2Keys.detail(read, B),
  trash: [...scope, 'trash', 1, 25],
  overviewA: contactsV2Keys.overview(read, A),
  overviewB: contactsV2Keys.overview(read, B),
  communicationA: contactsV2Keys.communication(read, A),
  wikiA: contactsV2Keys.wiki(read, A),
  draftA: contactsV2Keys.draft(read, A),
  outbound: contactsV2Keys.outbound(read),
  candidates: contactsV2Keys.candidates(read),
  importJobs: contactsV2Keys.importJobs(read),
  relationshipsA: [...scope, 'relations', 'relationships', A, null],
  workA: [...scope, 'relations', 'work', A, { source: 'company' }],
  historyA: [...scope, 'relations', 'history', A, null],
  dossierPeopleA: [...scope, 'relations', 'dossier-people', A, 'en'],
  channelsA: [...scope, 'relations', 'channels', A, null],
  activityA: [...scope, 'activity', 'calendar', A, null],
  labels: contactsV2Keys.labels(identity),
  preferences: contactsV2Keys.preferences(identity),
  favouriteA: contactsV2Keys.favourite(identity, A),
  bulkJob: contactsV2Keys.bulkJob(identity, 'job-1'),
  bulkCapabilities: contactsV2Keys.bulkCapabilities(identity),
  facetNames: contactsV2Keys.facetNames(identity, 'company', ['key']),
  mailboxLabels: ['contacts-v2', 'mailbox-labels', 'user', 'tenant'],
  commCountA: ['contacts-v2-communication-count', 'user', 'tenant', A, 'messages', {}],
  commMetricsA: ['contacts-v2-communication-metrics', 'user', 'tenant', A, {}],
  commCountB: ['contacts-v2-communication-count', 'user', 'tenant', B, 'messages', {}],
  reviewUnmatched: ['contacts-review', 'unmatched', 'count', 'tenant'],
  reviewDuplicates: ['contacts-review', 'duplicates', 'list', 'scope', 1],
  reviewHatCandidates: ['contacts-review', 'hat-candidates', 'list', 'scope', 'pending', '', 1],
  reviewImportJob: ['contacts-review', 'import-job', 'job-1'],
  reviewNamesA: ['contacts-review-names', 'scope', A],
  reviewNamesB: ['contacts-review-names', 'scope', B],
}

const RELATIONS_A = ['relationshipsA', 'workA', 'historyA', 'dossierPeopleA', 'channelsA']
const REVIEW_QUEUES = ['reviewUnmatched', 'reviewDuplicates', 'reviewHatCandidates']
const UNDER_CONTACTS_V2 = [
  'list',
  'facets',
  'detailA',
  'detailB',
  'trash',
  'overviewA',
  'overviewB',
  'communicationA',
  'wikiA',
  'draftA',
  'outbound',
  'candidates',
  'importJobs',
  ...RELATIONS_A,
  'activityA',
  'labels',
  'preferences',
  'favouriteA',
  'bulkJob',
  'bulkCapabilities',
  'facetNames',
  'mailboxLabels',
]

function seeded() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  for (const [name, key] of Object.entries(SEEDS)) client.setQueryData(key, { name })
  return client
}

function invalidated(client: QueryClient): string[] {
  return Object.entries(SEEDS)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
    .map(([name]) => name)
    .sort()
}

/** What each mutation kind must make stale, written out rather than derived from the code. */
const MATRIX: Record<ContactsV2MutationKind, string[]> = {
  identity: [
    'list',
    'facets',
    'detailA',
    'detailB',
    'overviewA',
    'communicationA',
    ...RELATIONS_A,
    'activityA',
    'commCountA',
    'commMetricsA',
    'reviewNamesA',
    ...REVIEW_QUEUES,
  ],
  filing: ['list', 'facets', 'detailA', 'detailB', 'overviewA', ...RELATIONS_A],
  candidate: [
    'list',
    'facets',
    'detailA',
    'detailB',
    'overviewA',
    'communicationA',
    'candidates',
    'importJobs',
    ...RELATIONS_A,
    'activityA',
    'commCountA',
    'commMetricsA',
    ...REVIEW_QUEUES,
  ],
  merge: [
    'list',
    'facets',
    'detailA',
    'detailB',
    'overviewA',
    'communicationA',
    'wikiA',
    'candidates',
    'importJobs',
    ...RELATIONS_A,
    'activityA',
    'commCountA',
    'commMetricsA',
    'reviewNamesA',
    ...REVIEW_QUEUES,
  ],
  lifecycle: [
    'list',
    'facets',
    'detailA',
    'detailB',
    'trash',
    'overviewA',
    ...RELATIONS_A,
    'reviewNamesA',
    ...REVIEW_QUEUES,
  ],
  wiki: ['overviewA', 'wikiA', ...RELATIONS_A],
  draft: ['outbound', 'overviewA', 'draftA', 'communicationA'],
  label: ['list', 'facets', 'detailA', 'detailB', 'overviewA', 'communicationA'],
  favourite: ['list', 'facets', 'detailA', 'detailB', 'overviewA', 'communicationA'],
  preference: ['list', 'facets', 'overviewA'],
  bulk: ['list', 'facets', 'detailA', 'detailB', 'trash', 'overviewA', ...RELATIONS_A, ...REVIEW_QUEUES],
}

describe('C069 contacts invalidation matrix', () => {
  let client: QueryClient
  beforeEach(() => {
    client = seeded()
  })

  it('covers every mutation kind the query layer offers', () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...CONTACTS_V2_MUTATION_KINDS].sort())
  })

  for (const kind of CONTACTS_V2_MUTATION_KINDS) {
    it(`invalidates exactly the reads a ${kind} mutation changes`, async () => {
      await invalidateContactsV2(client, read, kind, [A])
      expect(invalidated(client)).toEqual([...MATRIX[kind]].sort())
    })
  }

  it('never invalidates another contact’s communication figures or review name', async () => {
    await invalidateContactsV2(client, read, 'merge', [A])
    const stale = invalidated(client)
    expect(stale).not.toContain('commCountB')
    expect(stale).not.toContain('reviewNamesB')
  })

  it('keeps a personal label, preference or favourite write inside the contacts scope', async () => {
    await invalidateContactsV2Personal(client, identity, 'labels')
    expect(invalidated(client)).toEqual([...UNDER_CONTACTS_V2].sort())
  })

  it('lets a bulk change refresh the review queues it can empty', async () => {
    await invalidateContactsV2Personal(client, identity, 'bulk', 'job-1')
    expect(invalidated(client)).toEqual([...UNDER_CONTACTS_V2, ...REVIEW_QUEUES].sort())
  })

  it('refreshes every contacts read and every review queue after a review decision', async () => {
    await invalidateContactsReview(client)
    expect(invalidated(client)).toEqual(
      [
        ...UNDER_CONTACTS_V2,
        ...REVIEW_QUEUES,
        'reviewImportJob',
        'commCountA',
        'commCountB',
        'commMetricsA',
      ].sort()
    )
  })

  it('refreshes both sides of a relationship write, and the reads that name a contact’s work', async () => {
    await invalidateContactRelationships(client, read as unknown as ContactsV2DetailRead, [A])
    expect(invalidated(client)).toEqual([...MATRIX.filing].sort())
  })

  it('treats a restored contact as a lifecycle change', async () => {
    const trashItem = { id: A, record_version: 2 } as never
    const result = await restoreContactsV2TrashItem(client, read as never, trashItem)
    expect(result.status).toBe('restored')
    expect(invalidated(client)).toEqual([...MATRIX.lifecycle].sort())
  })

  it('refreshes only the named contact’s review name', async () => {
    await invalidateReviewNames(client, [A])
    expect(invalidated(client)).toEqual(['reviewNamesA'])
  })
})
