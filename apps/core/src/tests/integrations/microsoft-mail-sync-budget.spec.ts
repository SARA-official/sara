/**
 * Microsoft mail sync must be time-bounded and resumable.
 *
 * `/me/messages` was the last unbounded Microsoft sync path: it paged until Graph stopped
 * offering an `@odata.nextLink`, which for a first import of a large mailbox runs far past the
 * 120 s heartbeat connector lease and gets re-dispatched while still running.
 *
 * Mail could not copy the calendar fix 1:1, because its incremental watermark comes from a
 * `lastModifiedDateTime desc` walk: the newest value is known after the first page while the
 * oldest messages of the range are still unfetched. Committing it early raises the `$filter`
 * floor above mail that was never imported, and the floor only ever rises - the skip would be
 * permanent. So the committed frontier (`last_modified_since`) and the in-progress walk
 * (`walk`) are separate cursors, and only a walk that covered its whole range advances the
 * frontier.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const BASE_LINK_PREFIX = '/me/messages?'
const NOW = new Date('2026-08-12T10:00:00.000Z')

type GraphPage = {
  value: Record<string, any>[]
  '@odata.nextLink'?: string
}

const mockPrepareAttachment = vi.hoisted(() => vi.fn(async () => ({ asset_id: 'synthetic-asset' })))
vi.mock('../../services/AssetService', () => ({
  assetService: { prepareEmailAttachmentIngest: mockPrepareAttachment },
}))
vi.mock('../../services/prepared-metadata', () => ({
  preparedObjectRegistrationService: {
    registerEmailDerivedAssetById: vi.fn(),
    registerEmailMessageById: vi.fn(),
  },
}))

const fakes = vi.hoisted(() => {
  /**
   * Kysely builders are fluent, so the fake only has to answer "what does this chain resolve
   * to". Everything else returns the chain again; no method surface is enumerated, so this fake
   * cannot silently encode a query shape the service does not actually use.
   */
  const chainResolvingTo = (row: any): any => {
    const chain: any = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (prop === 'execute') return async () => (Array.isArray(row) ? row : [])
          if (prop === 'executeTakeFirst') return async () => row
          if (prop === 'executeTakeFirstOrThrow') return async () => row
          if (prop === 'then') return undefined
          return () => chain
        },
      }
    )
    return chain
  }

  let rowSeq = 0
  const db = {
    /** When true, every `email_message` upsert throws — the per-message failure mode. */
    failEmailMessageUpserts: false,
    exactParentId: undefined as string | undefined,
    insertedTables: [] as string[],
    insertInto: (table: string) => {
      db.insertedTables.push(table)
      rowSeq += 1
      if (table === 'external_container') return chainResolvingTo({ id: `container-${rowSeq}` })
      if (table === 'email_message') {
        if (db.failEmailMessageUpserts) throw new Error('deadlock detected')
        return chainResolvingTo({ id: `email-row-${rowSeq}` })
      }
      return chainResolvingTo({ id: `row-${rowSeq}` })
    },
    // No stored message matches, so every message counts as created.
    selectFrom: (table: string) =>
      chainResolvingTo(
        table === 'email_message' && db.exactParentId ? { id: db.exactParentId } : undefined
      ),
    updateTable: () => chainResolvingTo(undefined),
    deleteFrom: () => chainResolvingTo(undefined),
  }

  const graph = {
    /** Wall-clock cost charged for one page fetch. */
    pageMs: 0,
    fetchedLinks: [] as string[],
    respond: (_link: string): GraphPage => ({ value: [] }),
    api(link: string) {
      const chain: any = {
        select: () => chain,
        top: () => chain,
        header: () => chain,
        get: async () => {
          graph.fetchedLinks.push(link)
          if (link === '/me/mailFolders') {
            return { value: [{ id: 'folder-1', displayName: 'Inbox', parentFolderId: null }] }
          }
          if (link === '/me/mailFolders/deleteditems') return { id: 'deleted-folder' }
          if (
            link === 'deletion-delta-complete' ||
            link.startsWith('/me/mailFolders/deleteditems/messages/delta')
          )
            return { value: [], '@odata.deltaLink': 'deletion-delta-complete' }
          if (link === '/me/mailFolders/folder-1') return { id: 'folder-1', displayName: 'Inbox' }
          vi.setSystemTime(new Date(Date.now() + graph.pageMs))
          return graph.respond(link)
        },
      }
      return chain
    },
  }

  return { db, graph }
})

const mockStartSyncRun = vi.fn(async () => 'run-1')
const mockCompleteSyncRun = vi.fn(async () => undefined)
const mockUpdateDeltaCursor = vi.fn(async () => undefined)
const mockLogSyncItem = vi.fn(async () => undefined)
const mockUpdateSyncRunProgress = vi.fn(async () => undefined)

vi.mock('../../config/database', () => ({
  getDatabase: () => fakes.db,
}))

vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()),
  Client: {
    initWithMiddleware: () => fakes.graph,
  },
}))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    startSyncRun: (...args: any[]) => mockStartSyncRun(...(args as [])),
    completeSyncRun: (...args: any[]) => mockCompleteSyncRun(...(args as [])),
    updateDeltaCursor: (...args: any[]) => mockUpdateDeltaCursor(...(args as [])),
    createSyncItemBatch: (runId: string) => ({
      add: (...args: unknown[]) => mockLogSyncItem(...([runId, ...args] as [])),
      flush: async () => {},
    }),
    updateSyncRunProgress: (...args: any[]) => mockUpdateSyncRunProgress(...(args as [])),
  },
}))

let threadSeq = 0
vi.mock('../../services/EmailThreadingService', () => ({
  emailThreadingService: {
    resolveThread: async () => ({ id: `thread-${++threadSeq}` }),
    refreshThreadState: async () => undefined,
  },
}))

import { externalSyncService } from '../../services/ExternalSyncService'

function makeAccount(mailCursor: Record<string, any> | null): any {
  return {
    id: 'account-1',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    provider: 'microsoft',
    account_label: 'fabian@example.com',
    account_email: 'fabian@example.com',
    delta_cursor: mailCursor ? { mail: mailCursor } : {},
  }
}

function makeMessage(id: string, lastModifiedDateTime: string): Record<string, any> {
  return {
    id,
    conversationId: `conv-${id}`,
    subject: `Subject ${id}`,
    from: { emailAddress: { name: 'Sender', address: 'sender@example.com' } },
    toRecipients: [{ emailAddress: { name: 'Fabian', address: 'fabian@example.com' } }],
    ccRecipients: [],
    bccRecipients: [],
    replyTo: [],
    internetMessageId: `<${id}@example.com>`,
    body: { contentType: 'text', content: `Body ${id}` },
    bodyPreview: `Body ${id}`,
    receivedDateTime: lastModifiedDateTime,
    sentDateTime: lastModifiedDateTime,
    isRead: true,
    isDraft: false,
    categories: [],
    parentFolderId: 'folder-1',
    importance: 'normal',
    hasAttachments: false,
    lastModifiedDateTime,
    internetMessageHeaders: null,
    changeKey: `etag-${id}`,
  }
}

/**
 * A finite descending stream of `pageCount` pages. Finite so that the pre-fix sources, which
 * page until Graph stops, terminate instead of hanging the suite.
 */
function descendingStream(pageCount: number, perPage: number) {
  const startMs = Date.parse('2026-08-11T00:00:00.000Z')
  const messageAt = (index: number) => new Date(startMs - index * 60_000).toISOString()

  return (link: string): GraphPage => {
    const pageIndex = link.startsWith(BASE_LINK_PREFIX)
      ? 0
      : Number.parseInt(link.replace('page-', ''), 10)
    const value = Array.from({ length: perPage }, (_, slot) => {
      const index = pageIndex * perPage + slot
      return makeMessage(`m-${index}`, messageAt(index))
    })
    const page: GraphPage = { value }
    if (pageIndex + 1 < pageCount) page['@odata.nextLink'] = `page-${pageIndex + 1}`
    return page
  }
}

/** Graph query strings are URL-encoded; assert on the readable form. */
const decodedFilter = (link: string) => decodeURIComponent(link).replace(/\+/g, ' ')

function lastCursor(): Record<string, any> {
  const calls = mockUpdateDeltaCursor.mock.calls as unknown as [{ id: string; tenant_id: string }, string, any, string][]
  expect(calls.length).toBeGreaterThan(0)
  const [cursorAccount, product, cursor] = calls[calls.length - 1]
  expect(cursorAccount).toMatchObject({ id: 'account-1', tenant_id: 'tenant-1' })
  expect(product).toBe('mail')
  return cursor
}

function lastRunCompletion(): { status: string; counters: Record<string, any> } {
  const calls = mockCompleteSyncRun.mock.calls as unknown as [string, string, Record<string, any>][]
  expect(calls.length).toBeGreaterThan(0)
  const [, status, counters] = calls[calls.length - 1]
  return { status, counters }
}

const importedMessageIds = () =>
  (mockLogSyncItem.mock.calls as unknown as [string, string, string, string][])
    .filter((call) => call[3] === 'upsert')
    .map((call) => call[2])

describe('Microsoft mail sync budget and resumable walk', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartSyncRun.mockResolvedValue('run-1')
    fakes.db.exactParentId = undefined
    fakes.db.failEmailMessageUpserts = false
    fakes.graph.fetchedLinks = []
    fakes.graph.pageMs = 0
    fakes.graph.respond = () => ({ value: [] })
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops a long walk at the budget and completes the run as a resumable partial', async () => {
    fakes.graph.pageMs = 30_000
    fakes.graph.respond = descendingStream(60, 2)

    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    // The attempt terminates well before the 500 available pages.
    const messagePages = fakes.graph.fetchedLinks.filter(
      (link) => !link.startsWith('/me/mailFolders')
    )
    expect(messagePages.length).toBeGreaterThan(0)
    expect(messagePages.length).toBeLessThan(10)

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('partial')
    expect(counters.phase).toBe('budget_exhausted')
    expect(counters.resumable).toBe(true)

    // A budget stop is normal progress, not a provider failure: reporting it as a failure would
    // push the account into heartbeat retry/backoff and raise an integration issue.
    expect(response.success).toBe(true)
    expect(response.email?.errors).toEqual([])
  })

  it('holds the frontier and persists the tail cursor when the budget stops the walk', async () => {
    fakes.graph.pageMs = 30_000
    fakes.graph.respond = descendingStream(60, 2)

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const cursor = lastCursor()

    // The frontier must not move: the range below the interruption point is unfetched, and the
    // floor only ever rises, so advancing it here would skip that mail permanently.
    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')

    // The newest observed value is parked on the walk instead, to be committed later.
    expect(cursor.walk).toBeTruthy()
    expect(cursor.walk.pending_high).toBe('2026-08-11T00:00:00.000Z')
    expect(cursor.walk.frontier).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk.attempts).toBe(1)
    expect(cursor.walk.processed).toBeGreaterThan(0)

    // The tail is a real continuation link, not the base query: the next attempt resumes.
    expect(cursor.walk.next_link).toMatch(/^page-/)
  })

  it('resumes from the stored tail instead of restarting the walk', async () => {
    fakes.graph.respond = (link) =>
      link === 'page-41'
        ? { value: [makeMessage('m-tail', '2026-08-05T00:00:00.000Z')] }
        : { value: [], '@odata.nextLink': 'page-should-not-be-reached' }

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({
        strategy: 'watermark_v2',
        last_modified_since: '2026-08-01T00:00:00.000Z',
        walk: {
          next_link: 'page-41',
          frontier: '2026-08-01T00:00:00.000Z',
          filter_since: '2026-08-01T00:00:00.000Z',
          pending_high: '2026-08-11T00:00:00.000Z',
          used_filter: true,
          started_at: '2026-08-12T09:30:00.000Z',
          processed: 250,
          attempts: 2,
        },
      }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const messagePages = fakes.graph.fetchedLinks.filter(
      (link) => !link.startsWith('/me/mailFolders')
    )
    expect(messagePages[0]).toBe('page-41')
    expect(messagePages.some((link) => link.startsWith(BASE_LINK_PREFIX))).toBe(false)

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('success')
    expect(counters.phase).toBe('completed')
    // Work done by earlier attempts of the same walk is carried, not restarted.
    expect(counters.walk_processed).toBe(251)
    expect(counters.walk_attempt).toBe(3)

    const cursor = lastCursor()
    // The walk covered its range, so now - and only now - the frontier takes the parked value.
    expect(cursor.last_modified_since).toBe('2026-08-11T00:00:00.000Z')
    expect(cursor.walk).toBeNull()
  })

  it('makes forward progress across attempts and skips nothing between them', async () => {
    const totalPages = 6
    fakes.graph.respond = descendingStream(totalPages, 2)

    // Attempt 1: every page costs enough to exhaust the budget partway through.
    fakes.graph.pageMs = 30_000
    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const firstCursor = lastCursor()
    expect(firstCursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(firstCursor.walk).toBeTruthy()
    const firstPass = importedMessageIds()
    expect(firstPass.length).toBeGreaterThan(0)

    // Attempt 2: the heartbeat runs again with the cursor attempt 1 persisted.
    vi.setSystemTime(NOW)
    fakes.graph.pageMs = 0
    fakes.graph.fetchedLinks = []
    mockLogSyncItem.mockClear()
    mockUpdateDeltaCursor.mockClear()
    mockCompleteSyncRun.mockClear()

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount(firstCursor),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const secondPass = importedMessageIds()
    const covered = new Set([...firstPass, ...secondPass])

    // Convergence: the walk finishes, and the frontier finally advances.
    const { status, counters } = lastRunCompletion()
    expect(status).toBe('success')
    expect(counters.phase).toBe('completed')
    const secondCursor = lastCursor()
    expect(secondCursor.walk).toBeNull()
    expect(secondCursor.last_modified_since).toBe('2026-08-11T00:00:00.000Z')

    // No skip: every message of the range was imported by one of the two attempts.
    for (let index = 0; index < totalPages * 2; index += 1) {
      expect(covered.has(`m-${index}`)).toBe(true)
    }

    // Forward progress: attempt 2 resumed rather than redoing attempt 1's pages.
    expect(fakes.graph.fetchedLinks).not.toContain(
      fakes.graph.fetchedLinks.find((link) => link.startsWith(BASE_LINK_PREFIX))
    )
  })

  it('still imports one message per attempt when a single page fetch outlives the budget', async () => {
    // Pathological but reachable: one page costs more than the whole budget. The attempt must
    // not stop at zero progress, or the same page is re-fetched forever and nothing converges.
    fakes.graph.pageMs = 120_000
    fakes.graph.respond = descendingStream(60, 4)

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('partial')
    expect(counters.phase).toBe('budget_exhausted')
    expect(counters.fetched).toBe(1)
    expect(importedMessageIds()).toEqual(['m-0'])
    expect(lastCursor().walk).toBeTruthy()
  })

  /**
   * The zero-progress half of the budget rule. `partial` normally claims progress — a run with
   * errors and nothing moved is an `error` since #133 — but a budget stop truncates the attempt
   * *by design*, so "moved nothing" says nothing about the lane's health. It must stay a
   * resumable `partial`: `error` would raise an integration issue against a working sync, and
   * `success` would claim a walk covered a range it never reached.
   */
  it('keeps a budget stop that moved nothing a resumable partial', async () => {
    fakes.graph.pageMs = 30_000
    // Pages that cost wall-clock time and carry no messages: the budget truncates the walk
    // before a single row moves.
    fakes.graph.respond = (link) => ({ value: [], '@odata.nextLink': `page-after-${link}` })

    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('partial')
    expect(counters.phase).toBe('budget_exhausted')
    expect(counters.fetched).toBe(0)
    expect(counters.errors).toBe(0)
    expect(counters.resumable).toBe(true)

    expect(response.success).toBe(true)
    expect(lastCursor().walk?.next_link).toBeTruthy()
  })

  it('stops at the result cap and keeps the walk resumable instead of paging on', async () => {
    fakes.graph.respond = descendingStream(40, 5)

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', maxMailResults: 8, syncContext: { trigger: 'heartbeat' } }
    )

    // The cap must stop the paging loop, not only the per-message work.
    const messagePages = fakes.graph.fetchedLinks.filter(
      (link) => !link.startsWith('/me/mailFolders')
    )
    expect(messagePages.length).toBe(2)

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('partial')
    expect(counters.phase).toBe('result_cap_reached')
    expect(counters.fetched).toBe(8)

    const cursor = lastCursor()
    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk?.next_link).toBeTruthy()
  })

  it('behaves exactly as before for a small sync that finishes inside the budget', async () => {
    fakes.graph.respond = descendingStream(1, 3)

    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount(null),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    expect(response.success).toBe(true)
    expect(response.email?.created).toBe(3)

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('success')
    expect(counters.phase).toBe('completed')
    // This asserted `progress_percent === 100`, but that 100 was fabricated:
    // `expectedTotal` is never assigned in syncMicrosoftMail, so the completion branch returned a
    // hardcoded `walkComplete ? 100 : 99` with nothing behind it. Microsoft Graph gives no total
    // for a delta/list walk, so there is no honest denominator to compute.
    //
    // The key is now omitted when there is no denominator, and absence is the assertion — it is the
    // only encoding consumers already read as "unknown" (`Number(undefined)` is NaN, which the
    // wizard's isFinite gate rejects; `Number(null)` is 0, which would have drawn a 0% bar).
    // `expected_total` is still reported, honestly, as 0.
    expect(counters.progress_percent).toBeUndefined()
    expect(counters.expected_total).toBe(0)

    const cursor = lastCursor()
    expect(cursor.last_modified_since).toBe('2026-08-11T00:00:00.000Z')
    expect(cursor.walk).toBeNull()
  })

  /**
   * `processed` increments before each message's try/catch, so it counts a
   * message whose import *failed*. Feeding it into the run status as progress meant a completed
   * walk where every single message failed reported `partial` — the exact "broken lane looks
   * alive" dishonesty #133 removed from the google lane. Progress for the status verdict is
   * real row movement (created/updated/deleted/skipped), not ground merely walked past.
   */
  it('completes a walk where every message failed as error, not partial', async () => {
    fakes.graph.respond = descendingStream(1, 3)
    fakes.db.failEmailMessageUpserts = true

    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const { status, counters } = lastRunCompletion()
    // Walked past all 3 messages, moved zero rows: fetched is not progress.
    expect(counters.phase).toBe('completed')
    expect(counters.fetched).toBe(3)
    expect(counters.upserted).toBe(0)
    expect(counters.errors).toBe(3)
    expect(status).toBe('error')

    expect(response.success).toBe(false)
    expect(response.email?.errors).toHaveLength(3)
  })

  it('keeps a completed walk with errors partial while real rows moved', async () => {
    // Message 1 imports, then every later upsert fails: mixed outcome, honest `partial`.
    fakes.graph.respond = descendingStream(1, 3)
    let upserts = 0
    const originalInsertInto = fakes.db.insertInto
    fakes.db.insertInto = (table: string) => {
      if (table === 'email_message') {
        upserts += 1
        if (upserts > 1) throw new Error('deadlock detected')
      }
      return originalInsertInto(table)
    }
    try {
      await externalSyncService.syncMicrosoft(
        'tenant-1',
        'user-1',
        makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
        'access-token',
        'email',
        { window: 'all', syncContext: { trigger: 'heartbeat' } }
      )
    } finally {
      fakes.db.insertInto = originalInsertInto
    }

    const { status, counters } = lastRunCompletion()
    expect(counters.upserted).toBe(1)
    expect(counters.errors).toBe(2)
    expect(status).toBe('partial')
  })

  /**
   * The resumable-stop rule stays checked before the error rule (#135/#145): a budget stop
   * truncated the walk by design, so even an attempt whose every walked message failed is a
   * resumable `partial`, never an `error` verdict over a range that was never fully attempted.
   */
  it('keeps a budget stop whose walked messages all failed a resumable partial', async () => {
    fakes.graph.pageMs = 30_000
    fakes.graph.respond = descendingStream(60, 2)
    fakes.db.failEmailMessageUpserts = true

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const { status, counters } = lastRunCompletion()
    expect(counters.phase).toBe('budget_exhausted')
    expect(counters.errors).toBeGreaterThan(0)
    expect(counters.upserted).toBe(0)
    expect(counters.resumable).toBe(true)
    expect(status).toBe('partial')
    expect(lastCursor().walk?.next_link).toBeTruthy()
  })

  it('falls back to a full walk from the frontier when the stored tail link is dead', async () => {
    fakes.graph.respond = (link) => {
      if (link === 'page-expired') throw new Error('Graph error: skip token is no longer valid')
      return { value: [makeMessage('m-0', '2026-08-11T00:00:00.000Z')] }
    }

    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({
        strategy: 'watermark_v2',
        last_modified_since: '2026-08-01T00:00:00.000Z',
        walk: {
          next_link: 'page-expired',
          frontier: '2026-08-01T00:00:00.000Z',
          filter_since: '2026-08-01T00:00:00.000Z',
          pending_high: '2026-08-09T00:00:00.000Z',
          used_filter: true,
          started_at: '2026-08-12T09:30:00.000Z',
          processed: 10,
          attempts: 1,
        },
      }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    // Losing the tail costs a re-walk from the frontier, never a skip and never a failed run.
    expect(response.success).toBe(true)
    const messagePages = fakes.graph.fetchedLinks.filter(
      (link) => !link.startsWith('/me/mailFolders')
    )
    expect(messagePages[0]).toBe('page-expired')
    expect(decodedFilter(messagePages[1])).toContain(
      '$filter=lastModifiedDateTime ge 2026-08-01T00:00:00.000Z'
    )

    const { status } = lastRunCompletion()
    expect(status).toBe('success')
    expect(lastCursor().last_modified_since).toBe('2026-08-11T00:00:00.000Z')
  })

  it('ignores a stored walk that no longer describes the requested range', async () => {
    fakes.graph.respond = () => ({ value: [makeMessage('m-0', '2026-08-11T00:00:00.000Z')] })

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({
        strategy: 'watermark_v2',
        last_modified_since: '2026-08-01T00:00:00.000Z',
        walk: {
          next_link: 'page-from-another-range',
          frontier: '2026-07-01T00:00:00.000Z',
          filter_since: '2026-07-01T00:00:00.000Z',
          pending_high: '2026-08-09T00:00:00.000Z',
          used_filter: true,
          started_at: '2026-08-12T09:30:00.000Z',
          processed: 10,
          attempts: 1,
        },
      }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const messagePages = fakes.graph.fetchedLinks.filter(
      (link) => !link.startsWith('/me/mailFolders')
    )
    expect(decodedFilter(messagePages[0])).toContain(
      '$filter=lastModifiedDateTime ge 2026-08-01T00:00:00.000Z'
    )
    expect(messagePages).not.toContain('page-from-another-range')
  })

  it('keeps the frontier and the tail when the walk fails mid-flight', async () => {
    let pageCount = 0
    fakes.graph.respond = (link) => {
      pageCount += 1
      if (pageCount > 1) throw new Error('Graph error: request timed out')
      expect(link).toContain(BASE_LINK_PREFIX)
      return {
        value: [makeMessage('m-0', '2026-08-11T00:00:00.000Z')],
        '@odata.nextLink': 'page-1',
      }
    }

    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({ strategy: 'watermark_v2', last_modified_since: '2026-08-01T00:00:00.000Z' }),
      'access-token',
      'email',
      { window: 'all', syncContext: { trigger: 'heartbeat' } }
    )

    const cursor = lastCursor()
    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk?.next_link).toBe('page-1')

    const { status, counters } = lastRunCompletion()
    expect(status).toBe('partial')
    expect(counters.phase).toBe('failed')
    expect(counters.resumable).toBe(true)
  })
})

describe('exact Microsoft message acquisition through the existing sync owner', () => {
  const options = {
    exactMessage: {
      messageId: '00000000-0000-4000-8000-000000000011',
      sourceObjectId: 'target-message',
    },
    downloadAttachments: true,
    maxAttachmentBytes: 25 * 1024 * 1024,
    syncContext: { trigger: 'manual' as const },
  }
  const run = () =>
    externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount({
        last_modified_since: '2026-10-18T00:00:00Z',
        walk: { next_link: 'historical-tail' },
      }),
      'synthetic-token',
      'email',
      options
    )
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    fakes.db.exactParentId = options.exactMessage.messageId
    fakes.db.failEmailMessageUpserts = false
    fakes.db.insertedTables = []
    fakes.graph.fetchedLinks = []
    fakes.graph.pageMs = 0
    fakes.graph.respond = (link) => {
      if (link === '/me/messages/target-message')
        return {
          ...makeMessage('target-message', '2026-08-01T00:00:00Z'),
          hasAttachments: true,
        } as any
      if (link === '/me/messages/target-message/attachments')
        return {
          value: [{ id: 'attachment-a', name: 'first.pdf', size: 12 }],
          '@odata.nextLink':
            'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=empty',
        }
      if (
        link ===
        'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=empty'
      )
        return {
          value: [],
          '@odata.nextLink':
            'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=last',
        }
      if (
        link ===
        'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=last'
      )
        return { value: [{ id: 'attachment-b', name: 'second.pdf', size: 24 }] }
      throw new Error('Unexpected synthetic Graph request')
    }
  })
  afterEach(() => vi.useRealTimers())
  it('reaches an old exact parent, enumerates every attachment page and reuses descriptor/source/DAM without changing cursor', async () => {
    const response = await run()
    expect(response.success).toBe(true)
    expect(fakes.graph.fetchedLinks).toEqual([
      '/me/mailFolders/deleteditems',
      '/me/messages/target-message',
      '/me/mailFolders/folder-1',
      '/me/messages/target-message/attachments',
      'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=empty',
      'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=last',
    ])
    expect(fakes.db.insertedTables.filter((table) => table === 'email_attachment')).toHaveLength(2)
    expect(
      fakes.db.insertedTables.filter((table) => table === 'email_attachment_source')
    ).toHaveLength(2)
    expect(mockPrepareAttachment).toHaveBeenCalledTimes(2)
    expect(mockUpdateDeltaCursor).not.toHaveBeenCalled()
    expect(lastRunCompletion().counters).toMatchObject({
      scope: 'exact_message',
      account_wide_complete: false,
    })
  })
  it.each([
    { sourceFlag: false, inline: true, expectedSuccess: true },
    { sourceFlag: false, inline: false, expectedSuccess: true },
    { sourceFlag: true, inline: false, expectedSuccess: false },
  ])(
    'enumerates exact attachments independently of the provider flag: %j',
    async ({ sourceFlag, inline, expectedSuccess }) => {
      const respond = fakes.graph.respond
      fakes.graph.respond = (link) => {
        if (link === '/me/messages/target-message') {
          return {
            ...makeMessage('target-message', '2026-08-01T00:00:00Z'),
            hasAttachments: sourceFlag,
          } as any
        }
        if (link === '/me/messages/target-message/attachments') {
          return {
            value: inline
              ? [{ id: 'inline-a', name: 'signature.png', size: 12, isInline: true }]
              : [],
          }
        }
        return respond(link)
      }
      const response = await run()
      expect(fakes.graph.fetchedLinks).toContain('/me/messages/target-message/attachments')
      expect(response.success).toBe(expectedSuccess)
      expect(response.email?.acquisition?.enumeration).toBe(
        expectedSuccess ? 'complete' : 'incomplete'
      )
      expect(fakes.db.insertedTables.filter((table) => table === 'email_attachment')).toHaveLength(
        inline ? 1 : 0
      )
      expect(
        fakes.db.insertedTables.filter((table) => table === 'email_attachment_source')
      ).toHaveLength(inline ? 1 : 0)
      expect(mockPrepareAttachment).toHaveBeenCalledTimes(inline ? 1 : 0)
      expect(mockUpdateDeltaCursor).not.toHaveBeenCalled()
    }
  )

  it('does not persist partial attachment enumeration or claim completion when a later page fails', async () => {
    const respond = fakes.graph.respond
    fakes.graph.respond = (link) => {
      if (
        link ===
        'https://graph.microsoft.com/v1.0/me/messages/target-message/attachments?$skiptoken=last'
      )
        throw new Error('synthetic-provider-id-private')
      return respond(link)
    }
    const response = await run()
    expect(response.success).toBe(false)
    expect(response.errors.join(' ')).not.toContain('synthetic-provider-id-private')
    expect(fakes.db.insertedTables).not.toContain('email_attachment')
    expect(mockPrepareAttachment).not.toHaveBeenCalled()
    expect(mockUpdateDeltaCursor).not.toHaveBeenCalled()
  })
  it('reports a missing or provider-deleted source as unavailable without importing or scheduling', async () => {
    fakes.graph.respond = () => {
      throw new Error('404 source missing')
    }
    expect((await run()).success).toBe(false)
    expect(mockPrepareAttachment).not.toHaveBeenCalled()
    expect(mockUpdateDeltaCursor).not.toHaveBeenCalled()
  })
  it('rejects continuation drift before another provider page or attachment persistence', async () => {
    const respond = fakes.graph.respond
    fakes.graph.respond = (link) =>
      link === '/me/messages/target-message/attachments'
        ? {
            value: [],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages/other/attachments',
          }
        : respond(link)
    expect((await run()).success).toBe(false)
    expect(fakes.graph.fetchedLinks).not.toContain(
      'https://graph.microsoft.com/v1.0/me/messages/other/attachments'
    )
    expect(fakes.db.insertedTables).not.toContain('email_attachment')
  })
  it('rejects a changed local source identity before importing the parent or scheduling children', async () => {
    fakes.db.exactParentId = 'another-local-parent'
    expect((await run()).success).toBe(false)
    expect(fakes.db.insertedTables).not.toContain('email_message')
    expect(mockPrepareAttachment).not.toHaveBeenCalled()
  })
  it('keeps provider deletion and budget exhaustion explicit without importing attachments', async () => {
    const respond = fakes.graph.respond
    fakes.graph.respond = (link) =>
      link === '/me/messages/target-message'
        ? ({
            ...makeMessage('target-message', '2026-08-01T00:00:00Z'),
            parentFolderId: 'deleted-folder',
          } as any)
        : respond(link)
    expect((await run()).success).toBe(false)
    expect(fakes.db.insertedTables).not.toContain('email_message')
    fakes.graph.respond = respond
    fakes.graph.pageMs = 30_000
    expect((await run()).success).toBe(false)
    expect(fakes.db.insertedTables).not.toContain('email_attachment')
    expect(mockUpdateDeltaCursor).not.toHaveBeenCalled()
  })
  it('preserves configured attachment size skips without losing source descriptors', async () => {
    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount(null),
      'synthetic-token',
      'email',
      {
        ...options,
        maxAttachmentBytes: 16,
      }
    )
    expect(response.success).toBe(true)
    expect(fakes.db.insertedTables.filter((t) => t === 'email_attachment_source')).toHaveLength(2)
    expect(mockPrepareAttachment).toHaveBeenCalledTimes(1)
    expect(response.email?.acquisition?.content).toBe('scheduled_or_size_skipped')
  })
  it('retains size limits and metadata-only choice on the canonical attachment chain', async () => {
    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      makeAccount(null),
      'synthetic-token',
      'email',
      {
        ...options,
        downloadAttachments: false,
      }
    )
    expect(response.success).toBe(true)
    expect(fakes.db.insertedTables.filter((t) => t === 'email_attachment_source')).toHaveLength(2)
    expect(mockPrepareAttachment).not.toHaveBeenCalled()
  })
})
