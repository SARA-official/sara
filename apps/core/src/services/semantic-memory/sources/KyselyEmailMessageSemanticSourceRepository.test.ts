import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'
import { EmailMessageNormalizationService } from '../../EmailMessageNormalizationService'
import { KyselyEmailMessageSemanticSourceRepository } from './KyselyEmailMessageSemanticSourceRepository'

const tenantId = '11111111-1111-4111-8111-111111111111'
const sourceId = '22222222-2222-4222-8222-222222222222'
const now = new Date('2026-11-01T12:00:00Z')
const input = { tenantId, sourceFamily: 'email_message' as const, scanFloorAt: now,
  cursorAt: null, cursorSourceId: null, orderBy: 'coalesced_message_time_source_id_asc' as const, limit: 10 }
const policy = { revision: 'rules.sha256:' + 'a'.repeat(64), hash: 'a'.repeat(64),
  historyStartAt: null, historyEndAt: null, unboundedHistory: true }

function fixture(rows?: Record<string, unknown>[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows: [] } },
    streamQuery: async function* () { yield { rows: [] } },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const repository = new KyselyEmailMessageSemanticSourceRepository(db)
  vi.spyOn(repository, 'readCurrentEnabledIncludePolicy').mockResolvedValue(policy)
  if (rows) vi.spyOn(repository as any, 'readRows').mockResolvedValue(rows)
  return { db, repository, queries }
}

function row(bodyHtml: string | null, bodyText: string | null = null) {
  return { id: sourceId, tenant_id: tenantId, discovery_cursor_at: now, message_kind: 'received',
    direction: 'inbound', body_hash: null, body_html: bodyHtml, body_text: bodyText,
    provider_message_id: 'original', thread_id: sourceId, from_email_norm: 'test@example.invalid' }
}

describe('canonical email source readiness', () => {
  it.each(['<html><body></body></html>', '<p>&nbsp;</p>', '<p>Mit freundlichen Grüßen</p><p>Test Signature</p>',
    '<p>Bitte holen Sie Ihre SVS-Zustellung bis morgen ab.</p>', null])
    ('registers headers and raw-input identity without requiring a clean-body product: %s', async html => {
      const source = { ...row(html), user_id: sourceId, source_provider: 'imap', source_account_id: sourceId,
        source_object_id: 'provider-original', to_emails_norm: ['owner@example.invalid'], cc_emails_norm: [], bcc_emails_norm: [],
        subject: 'Zustellung', received_at: now, sent_at: null, ingested_at: now, updated_at: now,
        deleted_at: null, sync_state: 'synced', object_id: null }
      const { db, repository } = fixture([source])
      vi.spyOn(repository as any, 'readOne').mockResolvedValue(source)
      const [candidate] = await repository.readCurrentEnabledIncludeCandidates(input)
      expect(candidate).not.toHaveProperty('skipReason')
      expect(candidate.sourceHash).toMatch(/^[a-f0-9]{64}$/)
      const registered = await repository.readRegistrationSource({ tenantId, sourceObjectId: sourceId })
      expect(registered?.sourceHash).toBe(candidate.sourceHash)
      expect(registered?.ownerUserId).toBe(sourceId)
      await db.destroy()
    })

  it('does not admit bodyless outgoing copies through the assessment exception', async () => {
    const { db, repository } = fixture([{ ...row('<p>Sent copy</p>'), direction: 'outbound' }])
    const [candidate] = await repository.readCurrentEnabledIncludeCandidates(input)
    expect(candidate).toMatchObject({ skipReason: 'EMAIL_MESSAGE_BODY_NOT_PREPARED' })
    await db.destroy()
  })

  it('binds changed raw inputs to a new generation without running a second normalizer', async () => {
    const normalize = vi.spyOn(EmailMessageNormalizationService.prototype, 'normalize')
    const source = { ...row('<p></p>'), source_provider: 'imap', source_account_id: sourceId,
      source_object_id: 'original', subject: null, to_emails_norm: ['owner@example.invalid'], deleted_at: null,
      updated_at: now, received_at: now, sent_at: null, ingested_at: now }
    const { db, repository } = fixture([source, { ...source, body_html: '<p>changed</p>' }])
    try {
      const [first, second] = await repository.readCurrentEnabledIncludeCandidates(input)
      expect(first.sourceHash).not.toBe(second.sourceHash)
      expect(normalize).not.toHaveBeenCalled()
    } finally { normalize.mockRestore(); await db.destroy() }
  })

  it('uses the existing native-kind/direction policy and excludes drafts, deleted and no-AI sources before reading raw bodies', async () => {
    const { db, repository, queries } = fixture()
    await repository.readCurrentEnabledIncludeCandidates(input)
    const query = queries[0]
    expect(query.sql).toContain('public.email_message_effective_kind_v1(')
    expect(query.sql).toContain('public.email_message_effective_provider_state_v1(')
    expect(query.sql).toContain('as "message_kind"')
    expect(query.sql).toContain('as "direction"')
    expect(query.sql.toLowerCase()).toContain('"message"."deleted_at" is null')
    expect(query.sql.toLowerCase()).toContain('"message"."superseded_by_message_id" is null')
    expect(query.sql).not.toContain('OR message.message_kind IS NULL')
    expect(query.sql).toContain('object.no_ai_usage = false AND object.deleted_at IS NULL')
    expect(query.sql).toContain('COALESCE(object.no_ai_usage, false) = false')
    expect(query.sql).toContain("IN ('received', 'sent')")
    expect(query.parameters).toContain(tenantId)
    await db.destroy()
  })

  it.each([null, now])('guards the full page in the same statement with cursor %s', async cursorAt => {
    const { db, repository, queries } = fixture()
    const scanFloorAt = new Date(now.getTime() - 1)
    await repository.readCurrentEnabledIncludeCandidates({
      ...input, scanFloorAt, cursorAt, cursorSourceId: cursorAt === null ? null : sourceId,
    })

    expect(queries).toHaveLength(1)
    const [page, bounds] = queries[0].sql.split('limit CASE WHEN EXISTS')
    expect(page).toContain(`'UTC') END asc, "message"."id" asc`)
    expect(bounds).toMatch(/"message"\."tenant_id" = \$\d+ and "message"\."deleted_at" is null/)
    expect(bounds).toContain(`'UTC') END desc, "message"."id" desc limit 1`)
    expect(bounds).toMatch(/latest_message\.cursor_at >= \$\d+::timestamptz/)
    const exclusiveCursor = /\(latest_message\.cursor_at, latest_message\.id\) >\s+\(\$\d+::timestamptz, \$\d+::uuid\)/
    if (cursorAt === null) {
      expect(bounds).not.toMatch(exclusiveCursor)
    } else {
      expect(bounds).toMatch(exclusiveCursor)
      expect(queries[0].parameters).toContain(sourceId)
    }
    expect(bounds).toMatch(/THEN \$\d+::bigint ELSE 0 END$/)
    expect(queries[0].parameters.at(-1)).toBe(input.limit)
    await db.destroy()
  })

  it('can rediscover an existing mail when its admitted verdict is written later', async () => {
    const { db, repository, queries } = fixture()
    await repository.readCurrentEnabledIncludeCandidates({
      ...input, cursorAt: now, cursorSourceId: sourceId,
    })
    const [page, bounds] = queries[0].sql.split('limit CASE WHEN EXISTS')
    for (const sql of [page, bounds]) {
      expect(sql).toContain('public.email_index_classification')
      expect(sql).toContain('message.updated_at, "verdict"."updated_at"')
      expect(sql).toContain('public.semantic_source_outcome seen')
      expect(sql).toContain("seen.reason_code <> 'EMAIL_MESSAGE_GATE_PENDING'")
      expect(sql).toContain("interval '1 millisecond'")
      expect(sql).toContain('"verdict"."tenant_id" = "message"."tenant_id"')
      expect(sql).toContain('"verdict"."user_id" = "message"."user_id"')
      expect(sql).toMatch(/COALESCE\("verdict"\."admission" IN \(\$\d+, \$\d+\), FALSE\)/)
    }
    expect(queries[0].parameters).toEqual(expect.arrayContaining(['relevant', 'unclear']))
    await db.destroy()
  })

  it('applies the mailbox age window and latest hard refusal only to discovery', async () => {
    const { db, repository, queries } = fixture()
    await repository.readCurrentEnabledIncludeCandidates(input)
    await repository.readRegistrationSource({ tenantId, sourceObjectId: sourceId })
    await repository.readCurrentIdentity({ tenantId, sourceObjectId: sourceId })

    const [discovery, registration, identity] = queries
    const [page] = discovery.sql.split('limit CASE WHEN EXISTS')
    expect(page).toMatch(/COALESCE\(message.sent_at, message.received_at, message.ingested_at\) >=\s+now\(\) - LEAST\(7,/)
    expect(page).toContain('settings.tenant_id = message.tenant_id')
    expect(page).toContain('settings.user_id = message.user_id')
    expect(discovery.parameters).toContain('email_gate_lane_a')
    expect(page).toContain("WHEN message.direction IS DISTINCT FROM 'inbound' THEN true")
    expect(page).toContain("WHEN lower(message.flags->'triage_step_a'->>'route') = 'spam' THEN false")
    expect(page).toContain("WHEN message.gate_state = 'done' THEN COALESCE((")
    expect(page).toContain('qualification.tenant_id = message.tenant_id')
    expect(page).toContain('qualification.email_id = message.id')
    expect(page).toMatch(/ORDER BY qualification.processed_at DESC, qualification.created_at DESC\s+LIMIT 1\s+\) NOT IN \('drop', 'quarantine'\), true\)/)
    for (const exact of [registration, identity]) {
      expect(exact.sql).not.toContain('processing_lookback_days')
      expect(exact.sql).not.toContain("NOT IN ('drop', 'quarantine')")
    }
    await db.destroy()
  })
})
