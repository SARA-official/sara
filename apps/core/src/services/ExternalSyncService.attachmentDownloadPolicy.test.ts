import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: null as any, ingest: vi.fn(), register: vi.fn() }))
vi.mock('../config/database', () => ({ getDatabase: () => new Proxy({}, { get: (_target, key) => {
  const value = state.db?.[key]; return typeof value === 'function' ? value.bind(state.db) : value
} }) }))
vi.mock('../config/env', async () => ({ ...(await import('../config/env-loader')),
  env: { SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: '2026-10-01T00:00:00Z' } }))
vi.mock('./AssetService', () => ({ assetService: { prepareEmailAttachmentIngest: state.ingest } }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: { registerEmailDerivedAssetById: state.register } }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('./IntegrationSyncProfileService', () => ({ CALENDAR_SYNC_FORWARD_MONTHS: 24, integrationSyncProfileService: {} }))

import { ExternalSyncService } from './ExternalSyncService'

const TENANT = 'tenant-a', USER = 'user-a', ACCOUNT = 'account-a', MESSAGE = 'message-a', ATTACHMENT = 'attachment-a'
const databases: Kysely<any>[] = []
afterEach(async () => { for (const db of databases.splice(0)) await db.destroy() })
beforeEach(() => {
  vi.clearAllMocks()
  state.ingest.mockResolvedValue({ asset_id: 'asset-a', asset_version_id: 'version-a' })
  state.register.mockResolvedValue(undefined)
})
function fixture() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('from "email_message" as "message"')) return { rows: [{ id: MESSAGE }] }
    if (query.sql.startsWith('insert into "email_attachment"')) return { rows: [{ id: ATTACHMENT }] }
    return { rows: [], numAffectedRows: 1n }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  state.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(state.db)
  return { service: new ExternalSyncService(), queries }
}
const attachment = { sourceObjectId: 'selected-attachment', filename: 'selected.txt', mimeType: 'text/plain',
  sizeBytes: 12, isInline: false, contentId: null, disposition: 'attachment', providerPartId: null,
  providerAttachmentId: 'provider-selected-attachment', fetchHint: {}, raw: {} }

describe('sync-touched attachment download policy', () => {
  it.each([
    { label: 'old explicit download', date: '2026-09-01T00:00:00Z', download: true, queued: 1, registered: 0 },
    { label: 'old default download', date: '2026-09-01T00:00:00Z', download: undefined, queued: 1, registered: 0 },
    { label: 'explicit download opt-out', date: '2026-09-01T00:00:00Z', download: false, queued: 0, registered: 0 },
    { label: 'new explicit download', date: '2026-10-20T00:00:00Z', download: true, queued: 1, registered: 1 },
  ])('honors $label without walking other mail', async ({ date, download, queued, registered }) => {
    const { service, queries } = fixture()
    const result = await (service as any).syncEmailAttachments({ tenantId: TENANT, userId: USER,
      provider: 'google', sourceAccountId: ACCOUNT, emailMessageId: MESSAGE, providerMessageId: 'provider-message-a',
      sourceArrivedAt: new Date(date), downloadFiles: download, attachments: [attachment] })
    expect(result).toEqual({ metadataCount: 1, ingestQueued: queued, skippedFiles: queued ? 0 : 1, failedFiles: 0 })
    expect(state.ingest).toHaveBeenCalledTimes(queued)
    expect(state.register).toHaveBeenCalledTimes(registered)
    if (queued) expect(state.ingest).toHaveBeenCalledWith(expect.objectContaining({
      tenant_id: TENANT, user_id: USER, email_attachment_id: ATTACHMENT, email_message_id: MESSAGE,
      source_account_id: ACCOUNT, source_object_id: 'selected-attachment', provider_attachment_id: 'provider-selected-attachment',
    }))
    // The only read is this exact touched message; no account-wide mail/attachment enumeration.
    const reads = queries.filter(query => query.sql.startsWith('select'))
    expect(reads).toHaveLength(1)
    expect(reads[0].parameters).toEqual(expect.arrayContaining([TENANT, USER, ACCOUNT, MESSAGE]))
    expect(reads[0].sql).toContain('"message"."id" = $')
    expect(queries.filter(query => query.sql.startsWith('insert into "email_attachment"'))).toHaveLength(1)
  })
})
