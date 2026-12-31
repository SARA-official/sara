import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import {
  resolveAuthorizedContactScope,
  type AuthorizedContactScope,
} from '../read/scope/AuthorizedContactScope'
import { NO_MAIL_ACCOUNT_COVERAGE, mailCoverageWire } from '../read/scope/MailCoverage'
import {
  ContactDocumentsReadService,
  ContactEmailDocumentsReader,
  mergeDocumentPages,
  presentEmailAttachment,
} from './ContactDocumentsReadService'

vi.mock('../read/scope/AuthorizedContactScope', () => ({
  resolveAuthorizedContactScope: vi.fn(),
}))
const mailboxAccess = vi.hoisted(() => ({
  resolve: vi.fn(async (_db: unknown, input: { tenantId: string; userId: unknown }) => ({
    tenantId: input.tenantId,
    mailboxOwnerUserId: String(input.userId),
    hasActiveMailbox: true,
  })),
}))
vi.mock('../../prepared-metadata/PreparedObjectReadService', () => ({
  resolvePreparedObjectMailboxAccess: mailboxAccess.resolve,
}))

const firstId = '00000000-0000-4000-8000-000000000002'
const secondId = '00000000-0000-4000-8000-000000000003'
const contactId = '00000000-0000-4000-8000-000000000001'
const initiativeId = '00000000-0000-4000-8000-000000000004'
const tenantId = '00000000-0000-4000-8000-000000000005'
const principalId = '00000000-0000-4000-8000-000000000006'
const asset = (id: string, day: number) => ({
  id,
  created_at: new Date(`2026-09-${String(day).padStart(2, '0')}T00:00:00Z`),
  title: 'A document',
  original_filename: 'file.pdf',
  mime: 'application/pdf',
  status: 'processing',
  current_version: 1,
})

describe('contact document collection', () => {
  it('deduplicates a DAM asset linked to Contact and Initiative while retaining both links', () => {
    const result = mergeDocumentPages(
      [
        {
          source: { type: 'contact', id: contactId },
          page: { items: [asset(firstId, 17)], next_cursor: null },
        },
        {
          source: { type: 'initiative', id: initiativeId },
          page: { items: [asset(firstId, 17)], next_cursor: null },
        },
      ],
      25
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      id: firstId,
      status: 'processing',
      href: `/dam?asset=${firstId}`,
      linked_scopes: [
        { type: 'contact', id: contactId },
        { type: 'initiative', id: initiativeId },
      ],
    })
    expect(result.count).toEqual({ value: 1, relation: 'exact' })
    expect(result.next_cursor).toBeNull()
  })

  it('keeps a real continuation and lower-bound count when more DAM rows exist', () => {
    const result = mergeDocumentPages(
      [
        {
          source: { type: 'contact', id: contactId },
          page: {
            items: [asset(firstId, 18), asset(secondId, 17)],
            next_cursor: 'dam-next',
          },
        },
      ],
      1
    )
    expect(result.items.map((item) => item.id)).toEqual([firstId])
    expect(result.count).toEqual({ value: 2, relation: 'lower_bound' })
    expect(result.coverage).toBe('partial')
    expect(
      JSON.parse(Buffer.from(result.next_cursor!, 'base64url').toString('utf8'))
    ).toMatchObject({ id: firstId })
  })

  it('uses the authorized tenant and actor, and refuses an unlinked initiative', async () => {
    const request = { tenantId, user: { id: principalId } } as never
    vi.mocked(resolveAuthorizedContactScope).mockResolvedValue({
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
      mailCoverage: NO_MAIL_ACCOUNT_COVERAGE,
      fingerprint: 'scope-1',
    })
    const where = vi.fn().mockReturnThis()
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where,
      execute: vi.fn().mockResolvedValue([{ id: initiativeId }]),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(query) } as never
    const assets = {
      list: vi.fn().mockResolvedValue({
        items: [asset(firstId, 18)],
        next_cursor: null,
      }),
    }
    const reader = new ContactDocumentsReadService(db, assets)
    const result = await reader.read(request, contactId, {
      scope: 'initiative',
      initiativeId,
    })
    expect(resolveAuthorizedContactScope).toHaveBeenCalledWith(db, request, contactId)
    expect(where).toHaveBeenCalledWith('s.person_id', '=', contactId)
    expect(where).toHaveBeenCalledWith('i.tenant_id', '=', tenantId)
    expect(assets.list).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        entity_type: 'initiative',
        entity_id: initiativeId,
        // #1294: the principal's own mailbox scope, so another member's mail attachment that its
        // owner linked here is not listed.
        mailbox_access: { tenantId, mailboxOwnerUserId: principalId, hasActiveMailbox: true },
      })
    )
    expect(mailboxAccess.resolve).toHaveBeenCalledWith(db, { tenantId, userId: principalId })
    expect(result.scope).toMatchObject({ tenant_id: tenantId, principal_id: principalId })

    assets.list.mockClear()
    await expect(
      reader.read(request, contactId, {
        scope: 'initiative',
        initiativeId: firstId,
      })
    ).rejects.toThrow('initiative_not_linked')
    expect(assets.list).not.toHaveBeenCalled()
  })
})

describe('contact documents from e-mail', () => {
  const accountId = '00000000-0000-4000-8000-000000000007'
  const messageId = '00000000-0000-4000-8000-000000000008'
  const request = { tenantId, user: { id: principalId } } as never
  const mailScope = (overrides: Partial<AuthorizedContactScope> = {}): AuthorizedContactScope => ({
    tenantId,
    principalId,
    contactId,
    perspective: 'personal',
    accountIds: [accountId],
    addresses: ['ada@example.test'],
    permissionRevision: 'permission-1',
    sourceKnown: true,
    sourceCoverage: 'partial',
    sourceWatermark: null,
    mailCoverage: NO_MAIL_ACCOUNT_COVERAGE,
    fingerprint: 'scope-1',
    ...overrides,
  })

  function fakeDb(listed: number, inline: number, rows: unknown[]) {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          if (query.sql.includes('AS listed'))
            return { rows: [{ listed: String(listed), inline: String(inline) }] }
          if (query.sql.includes('AS sort_key FROM attachments')) return { rows }
          return { rows: [] }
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
    return { db, statements }
  }

  const attachment = (n: number, overrides: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-8000-00000000010${n}`,
    filename: `offer-${n}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: '2048',
    is_inline: false,
    dam_status: 'ready',
    asset_id: firstId,
    message_id: messageId,
    subject: 'The offer',
    occurred_at: new Date('2026-09-10T08:00:00Z'),
    direction: 'inbound',
    sort_key: '2026-09-10T08:00:00.000000Z',
    ...overrides,
  })

  it('says why it cannot know without a mailbox or an address, and reads nothing', async () => {
    const { db, statements } = fakeDb(0, 0, [])
    vi.mocked(resolveAuthorizedContactScope).mockResolvedValue(
      mailScope({ accountIds: [], sourceKnown: false, sourceCoverage: 'unknown' })
    )
    const page = await new ContactEmailDocumentsReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: null, relation: 'unknown' })
    expect(page.coverage).toEqual({
      quality: 'unknown',
      reason_codes: ['no_mailbox'],
      mail: mailCoverageWire(NO_MAIL_ACCOUNT_COVERAGE),
    })
    expect(page.inline_count).toBeNull()
    expect(statements).toHaveLength(0)
  })

  it('reads the Communication tab’s mailbox scope, counts inline images apart and pages on', async () => {
    const { db, statements } = fakeDb(3, 5, [attachment(1), attachment(2), attachment(3)])
    vi.mocked(resolveAuthorizedContactScope).mockResolvedValue(mailScope())
    const page = await new ContactEmailDocumentsReader(db).read(request, contactId, { limit: 2 })
    // No window, so the number stays a bound: this scope's mailbox has never synced.
    expect(page.count).toEqual({ value: 3, relation: 'lower_bound' })
    expect(page.coverage).toEqual({
      // No mailbox has ever synced here, so SARA cannot say what is missing -- but the rows it
      // did read still count as a lower bound.
      quality: 'unknown',
      reason_codes: ['source_sync_incomplete'],
      mail: mailCoverageWire(NO_MAIL_ACCOUNT_COVERAGE),
    })
    expect(page.inline_count).toBe(5)
    expect(page.inline).toBe('exclude')
    expect(page.items).toHaveLength(2)
    expect(page.items[0]).toMatchObject({
      filename: 'offer-1.pdf',
      size_bytes: 2048,
      asset_href: `/dam?asset=${firstId}`,
      message: { id: messageId, direction: 'inbound', href: `/emails?message=${messageId}` },
    })
    expect(page.next_cursor).not.toBeNull()
    const rows = statements.find((query) => query.sql.includes('AS sort_key FROM attachments'))!
    expect(rows.sql).toContain('em.user_id = $')
    expect(rows.sql).toContain('em.source_account_id in ($')
    expect(rows.sql).toContain('ea.user_id = $')
    expect(rows.sql).toContain('NOT coalesce(is_inline, false)')
    expect(rows.parameters).toEqual(expect.arrayContaining([accountId, 'ada@example.test']))
  })

  it('is exact for the window the mailbox is complete for, and lists inline images on request', async () => {
    const { db, statements } = fakeDb(1, 0, [attachment(1, { is_inline: true })])
    vi.mocked(resolveAuthorizedContactScope).mockResolvedValue(
      mailScope({
        sourceCoverage: 'complete',
        mailCoverage: {
          quality: 'complete_since',
          since: '2024-04-21T00:00:00.000Z',
          reasonCode: null,
          accounts: [],
        },
      })
    )
    const page = await new ContactEmailDocumentsReader(db).read(request, contactId, {
      inline: 'include',
    })
    // No mailbox is ever wholly synced (decision D2), but it is complete for a window, and the
    // card prints that window beside the number -- so the number may be exact for it.
    expect(page.count).toEqual({ value: 1, relation: 'exact' })
    expect(page.coverage.quality).toBe('complete')
    // Complete for a window is not an incomplete source, so the note goes with the bound.
    expect(page.coverage.reason_codes).toEqual([])
    expect(page.coverage.mail?.since).toBe('2024-04-21T00:00:00.000Z')
    expect(
      statements.find((query) => query.sql.includes('AS sort_key FROM attachments'))!.sql
    ).not.toContain('NOT coalesce(is_inline, false)')
  })

  it('offers no DAM link for a file that was not stored', () => {
    expect(
      presentEmailAttachment({
        ...attachment(1),
        asset_id: null,
        dam_status: 'skipped',
        direction: 'unknown',
      } as never)
    ).toMatchObject({ asset_href: null, dam_status: 'skipped', message: { direction: 'other' } })
  })
})
