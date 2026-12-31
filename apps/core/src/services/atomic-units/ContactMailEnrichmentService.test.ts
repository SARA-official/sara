import { createHash } from 'node:crypto'
import { Client } from 'pg'
import {
  Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type Driver, type Transaction,
} from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import {
  ContactMailEnrichmentService, assertContactMailCandidateAuthorized,
  type ContactMailEvidenceContext, type ContactMailFieldCandidate, type ContactMailFieldSelection, type ContactMailCanonicalFillPort,
} from './ContactMailEnrichmentService'

// These effects are outside source validation. No provider, queue or registration runs here.
vi.mock('../KnowledgeJobService', () => ({getKnowledgeJobService: () => ({enqueueEntityRefresh: vi.fn(async () => {})})}))
vi.mock('../prepared-metadata', () => ({preparedObjectRegistrationService: {registerContactById: vi.fn()}}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const OWNER = '10000000-0000-4000-8000-000000000001'
const READER = '10000000-0000-4000-8000-000000000002'
const THIRD = '10000000-0000-4000-8000-000000000003'
const ACCOUNT = '20000000-0000-4000-8000-000000000001'
const MAIL = '30000000-0000-4000-8000-000000000001'
const REF = '40000000-0000-4000-8000-000000000001'
const CONTACT = '50000000-0000-4000-8000-000000000001'
const BODY = 'Kurt Example\nLandessekretär\nTelefon ' + '+43 1 234'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const columns = {
  email_message: 'id uuid, tenant_id uuid, user_id uuid, thread_id uuid, source_provider public.provider_enum, source_account_id uuid, source_object_id text, provider_message_id text, from_email_norm text, from_name text, to_emails_norm jsonb, cc_emails_norm jsonb, bcc_emails_norm jsonb, subject text, body_hash text, body_text text, body_clean_text text, body_html text, in_reply_to text, "references" text[], direction text, received_at timestamptz, sent_at timestamptz, ingested_at timestamptz, updated_at timestamptz, deleted_at timestamptz, sync_state text, message_kind text, provider_state text, flags jsonb, raw jsonb, folder_role text, superseded_by_message_id uuid',
  email_thread: 'id uuid, tenant_id uuid, deleted_at timestamptz',
  object_ref: 'id uuid, tenant_id uuid, object_type text, object_id uuid, source_account_id uuid, source_hash text, source_version integer, deleted_at timestamptz, no_ai_usage boolean',
  integration_account: 'id uuid, tenant_id uuid, user_id uuid, status text, account_email text, provider text, deleted_at timestamptz',
  tenant_settings: 'tenant_id uuid, key text, value jsonb',
  user_profiles: 'user_id uuid, tenant_id uuid',
  email_message_container: 'email_message_id uuid, external_container_id uuid',
  external_container: 'id uuid, tenant_id uuid, source_account_id uuid, product text, deleted_at timestamptz',
  mailbox_identity_profile: 'tenant_id uuid, source_account_id uuid, identity_email_norm text, is_owned_reply_identity boolean',
  contact_channel_link: 'tenant_id uuid, person_id uuid, contact_point_id uuid, type text, valid_to timestamptz',
  contact_point: 'tenant_id uuid, id uuid, value_norm text',
} as const
type Fixture = Record<keyof typeof columns, Array<Record<string, unknown>>>
function fixture(): Fixture {
  return {
    email_message: [{id: MAIL, tenant_id: TENANT, user_id: OWNER, thread_id: MAIL,
      source_provider: 'microsoft', source_account_id: ACCOUNT, source_object_id: 'synthetic-source',
      provider_message_id: 'synthetic-provider-id', from_email_norm: 'kurt@example.invalid',
      to_emails_norm: ['owner@example.invalid'], cc_emails_norm: [], bcc_emails_norm: [],
      subject: 'Synthetic mail', body_hash: hash(BODY), body_text: 'Viele Grüße\n' + BODY, body_clean_text: BODY,
      direction: 'inbound', received_at: '2026-10-13T11:23:53Z', sent_at: '2026-10-13T11:23:32Z',
      ingested_at: '2026-10-13T11:24:00Z', updated_at: '2026-10-17T18:00:00Z', deleted_at: null, sync_state: 'synced'}],
    email_thread: [{id: MAIL, tenant_id: TENANT, deleted_at: null}],
    object_ref: [{id: REF, tenant_id: TENANT, object_type: 'email_message', object_id: MAIL,
      source_account_id: ACCOUNT, source_hash: 'a'.repeat(64), source_version: 7, deleted_at: null, no_ai_usage: false}],
    integration_account: [{id: ACCOUNT, tenant_id: TENANT, user_id: OWNER, status: 'active', provider: 'microsoft', account_email: 'owner@example.invalid'}],
    tenant_settings: [{tenant_id: TENANT, key: 'mailbox_read_grants', value: {owners: {[OWNER]: [READER]}}}],
    user_profiles: [OWNER, READER, THIRD].map(user_id => ({user_id, tenant_id: TENANT})),
    email_message_container: [], external_container: [], mailbox_identity_profile: [],
    contact_channel_link: [], contact_point: [],
  }
}
const role = (overrides: Partial<ContactMailFieldSelection> = {}): ContactMailFieldSelection => ({
  field: 'role', value: 'Landessekretär', sourceMailId: MAIL, excerpt: BODY,
  proof: 'Literal person signature', kind: 'person_signature', ...overrides,
})

// Same existing isolated read-only PostgreSQL identity used by MailboxReadAccess.test.ts.
// Each production SELECT sees JSON CTE fixtures only. No schema/data setup or mutation occurs.
const isolatedUrl = process.env.SARA_MAILBOX_GRANT_SQL_TEST_URL
if (!isolatedUrl) it.skip('fresh source SQL proof requires SARA_MAILBOX_GRANT_SQL_TEST_URL; skipped is not PASS', () => {})
describe.skipIf(!isolatedUrl)('on-demand contact enrichment — current authorized source SQL', () => {
  let client: Client
  beforeAll(async () => {
    const url = new URL(isolatedUrl!)
    if (url.hostname !== '127.0.0.1' || url.port !== '25432' || !/^\/sara_test_(?:base|run_[a-z0-9_]+)$/.test(url.pathname))
      throw new Error('Only the existing isolated PostgreSQL test instance is permitted')
    client = new Client({connectionString: isolatedUrl, options: '-c default_transaction_read_only=on'})
    await client.connect()
    const identity = await client.query("SELECT current_database() AS db, current_setting('transaction_read_only') AS readonly, identity FROM public.sara_test_server_identity WHERE singleton")
    expect(identity.rows).toEqual([{db: url.pathname.slice(1), readonly: 'on', identity: 'sara-local-postgres-test-v1'}])
  })
  afterAll(async () => { await client?.end() })
  beforeEach(() => {
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      originals: [], addressRoles: new Map([['owner@example.invalid', 'own']]),
    })
  })
  afterEach(() => vi.restoreAllMocks())

  function setup(state = fixture(), beforeMailRead?: (count: number, state: Fixture) => void) {
    let mailReads = 0
    const statements: CompiledQuery[] = []
    const person = {id: CONTACT, contacts: {email: 'kurt@example.invalid', phone: 'existing phone'}, metadata: {}}
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery) {
        statements.push(query)
        if (/from "email_message" as "message"/i.test(query.sql) && query.sql.includes('body_text')) beforeMailRead?.(++mailReads, state)
        // Contact visibility/row locking and contact persistence are unchanged, separately owned
        // contracts. This source test uses a fixed existing contact and never writes it.
        if (query.sql.includes('SELECT p.id, p.contacts, p.metadata')) return {rows: [person] as R[]}
        // JSON CTEs prove live predicate/binding behavior, not PostgreSQL row-lock concurrency.
        // Keep original statements for lock assertions; remove locks only in this fixture transport.
        let statement = query.sql.replace(/ for (?:update|share)(?: of (?:(?:"[^"]+"|\w+)(?:, )?)+)?/gi, '')
        if (!/^\s*(?:SELECT|WITH)\b/i.test(statement) || /\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(statement))
          throw new Error('Only fixture SELECT statements are permitted')
        const parameters = [...query.parameters]
        const ctes = Object.entries(columns).map(([table, schema]) => {
          statement = statement.replace(new RegExp(`public\\.${table}\\b`, 'g'), `"fixture_${table}"`)
            .replaceAll(`"${table}"`, `"fixture_${table}"`)
            .replace(new RegExp(`\\b(FROM|JOIN)\\s+${table}\\b`, 'gi'), `$1 "fixture_${table}"`)
          parameters.push(JSON.stringify(state[table as keyof Fixture]))
          return `"fixture_${table}" AS (SELECT * FROM jsonb_to_recordset($${parameters.length}::jsonb) AS r(${schema}))`
        })
        // Only reviewed pure mail-metadata functions and the existing enum may resolve in public;
        // every business relation still has to be rewritten to a synthetic CTE.
        const unmapped = statement.replace(/\bpublic\.(?:email_message_effective_kind_v1(?=\s*\()|email_message_effective_provider_state_v1(?=\s*\()|provider_enum\b)/g, '')
        if (/\bpublic\./i.test(unmapped)) throw new Error('Unmapped real relation in source fixture')
        const result = await client.query(`WITH ${ctes.join(', ')} ${statement}`, parameters)
        return {rows: result.rows as R[]}
      },
      async *streamQuery() { throw new Error('No fixture streaming') },
    }
    const driver: Driver = {
      async init() {}, async acquireConnection() { return connection }, async beginTransaction() {},
      async commitTransaction() {}, async rollbackTransaction() {}, async releaseConnection() {}, async destroy() {},
    }
    const db = new Kysely<Database>({dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
    }})
    const accepted: ContactMailFieldCandidate[] = []
    const fillMissingFields = vi.fn(async (input: Parameters<ContactMailCanonicalFillPort['fillMissingFields']>[0], trx?: Transaction<Database>) => {
      if (!trx) throw new Error('Expected owning writer transaction')
      for (const candidate of input.candidates) {
        assertContactMailCandidateAuthorized(candidate, trx, input.tenantId, input.contactId, input.actorContext.principalUserId)
        accepted.push(candidate)
      }
      return {contactId: CONTACT, filled: input.candidates.filter(c => c.field !== 'phone').map(c => ({field: c.field, value: c.value})),
        skipped: input.candidates.filter(c => c.field === 'phone').map(c => ({field: c.field, reason: 'already_present'}))}
    })
    const evidenceContext: ContactMailEvidenceContext = {threadId: 'test-chat', runId: 'test-run', references: new Map()}
    const contactSentRecency = vi.fn(async (_input: unknown) => ({messages: state.email_message.map(row => ({message_id: row.id})),
      coverage: {has_more: false, continuation: {cursor: null}}, limitations: []}))
    const service = new ContactMailEnrichmentService(db, {fillMissingFields}, {contactSentRecency} as never)
    const run = (selections = [role()], actor = OWNER, options: {evidenceContext?: ContactMailEvidenceContext; formalityCursor?: string} = {}) => runWithDatabaseTenantContext({tenantId: TENANT, userId: actor},
      () => service.enrichContact({tenantId: TENANT, contactId: CONTACT, actorContext: {
        tenantId: TENANT, actorType: 'user', actorId: actor, principalUserId: actor, traceId: 'synthetic-source-test', source: 'test.contact_mail_enrichment',
      }, selections, ...options}))
    return {db, state, statements, accepted, fillMissingFields, run, person, evidenceContext, contactSentRecency}
  }

  it('accepts current readable evidence despite a genuinely stale object_ref, deriving canonical hash/version without registration', async () => {
    const test = setup()
    const identity = await new KyselyEmailMessageSemanticSourceRepository(test.db).readCurrentIdentity({tenantId: TENANT, sourceObjectId: MAIL})
    expect(identity!.sourceHash).not.toBe(test.state.object_ref[0]!.source_hash)
    const result = await test.run()
    expect(result.filled).toEqual([{field: 'role', value: 'Landessekretär'}])
    expect(test.accepted[0]!.source).toMatchObject({sourceHash: identity!.sourceHash, sourceVersion: '8', objectRefId: REF, excerpt: BODY})
    expect(test.state.object_ref[0]).toMatchObject({source_hash: 'a'.repeat(64), source_version: 7})
    expect(test.statements.some(q => q.sql.includes('for update of "message" for share of "object", "account"'))).toBe(true)
    expect(test.statements.some(q => /semantic_source_admission|\b(?:INSERT|DELETE)\b/i.test(q.sql))).toBe(false)
  })

  it('accepts unchanged evidence when background registration catches up to the same current generation', async () => {
    const state = fixture()
    const baseline = setup(state)
    const identity = await new KyselyEmailMessageSemanticSourceRepository(baseline.db).readCurrentIdentity({tenantId: TENANT, sourceObjectId: MAIL})
    const test = setup(state, (count, live) => {
      if (count === 2) Object.assign(live.object_ref[0]!, {source_hash: identity!.sourceHash, source_version: 8})
    })
    expect((await test.run()).filled).toHaveLength(1)
    expect(test.accepted[0]!.source).toMatchObject({sourceHash: identity!.sourceHash, sourceVersion: '8'})
  })

  it('refuses a stale excerpt from updated current content while keeping independently valid fields', async () => {
    const test = setup()
    test.state.email_message[0]!.body_text = 'Viele Grüße\nKurt Example\nGeschäftsführer\nTelefon ' + '+43 1 234'
    test.state.email_message[0]!.body_hash = hash(String(test.state.email_message[0]!.body_text))
    const result = await test.run([role(), role({field: 'company', value: 'Kurt Example', excerpt: 'Kurt Example'})])
    expect(result.filled).toEqual([{field: 'company', value: 'Kurt Example'}])
    expect(result.skipped).toEqual([expect.objectContaining({field: 'role', reason: expect.stringContaining('excerpt_not_in_current_source')})])
    expect(test.accepted.map(c => c.field)).toEqual(['company'])
  })

  it('refuses a source version or canonical-row update between fresh binding and guarded write', async () => {
    for (const change of [
      (state: Fixture) => { state.email_message[0]!.body_hash = hash('changed body') },
      (state: Fixture) => { state.email_message[0]!.updated_at = '2026-10-17T18:01:00Z' },
    ]) {
      const test = setup(fixture(), (count, state) => { if (count === 2) change(state) })
      expect((await test.run()).skipped).toEqual([{field: 'role', reason: 'source_changed'}])
      expect(test.fillMissingFields).not.toHaveBeenCalled()
    }
  })

  it('rechecks a grant and denies evidence after revocation between binding and validation', async () => {
    const test = setup(fixture(), (count, state) => { if (count === 2) state.tenant_settings[0]!.value = {owners: {}} })
    expect((await test.run([role()], READER)).skipped).toEqual([{field: 'role', reason: 'source_unavailable'}])
    expect(test.fillMissingFields).not.toHaveBeenCalled()
    expect(test.statements.some(q => q.sql.includes('from "tenant_settings"') && q.sql.endsWith('for share'))).toBe(true)
    expect(test.statements.some(q => q.sql.includes('from public.user_profiles') && q.sql.endsWith('for share'))).toBe(true)
  })

  it('denies deleted, tombstoned, no-AI, other-tenant, other-owner and mismatched-account sources', async () => {
    const changes = [
      (s: Fixture) => { s.email_message[0]!.deleted_at = '2026-10-17T18:00:00Z' },
      (s: Fixture) => { s.email_message[0]!.sync_state = 'tombstoned' },
      (s: Fixture) => { s.object_ref[0]!.deleted_at = '2026-10-17T18:00:00Z' },
      (s: Fixture) => { s.object_ref[0]!.no_ai_usage = true },
      (s: Fixture) => { s.email_message[0]!.tenant_id = OTHER_TENANT },
      (s: Fixture) => { s.email_message[0]!.user_id = THIRD },
      (s: Fixture) => { s.integration_account[0]!.tenant_id = OTHER_TENANT },
      (s: Fixture) => { s.integration_account[0]!.status = 'paused' },
    ]
    for (const change of changes) {
      const test = setup(); change(test.state)
      expect((await test.run()).skipped).toEqual([{field: 'role', reason: 'source_unavailable'}])
      expect(test.fillMissingFields).not.toHaveBeenCalled()
    }
    const third = setup()
    expect((await third.run([role()], THIRD)).skipped).toEqual([{field: 'role', reason: 'source_unavailable'}])
  })

  it.each(['parent_no_ai', 'parent_deleted', 'mailbox_deleted'] as const)('checks current speaker source scope: %s with unchanged mail hash', async change => {
    const test = setup()
    const initialHash = test.state.email_message[0]!.body_hash
    const repository = new KyselyEmailMessageSemanticSourceRepository(test.db)
    const initialIdentity = await repository.readCurrentIdentity({tenantId: TENANT, sourceObjectId: MAIL})
    if (change === 'parent_no_ai') test.state.object_ref.push({
      id: '40000000-0000-4000-8000-000000000002', tenant_id: TENANT,
      object_type: 'email_thread', object_id: MAIL, source_account_id: ACCOUNT,
      source_hash: 'b'.repeat(64), source_version: 1, deleted_at: null, no_ai_usage: true,
    })
    if (change === 'parent_deleted') test.state.email_thread[0]!.deleted_at = '2026-11-04T04:50:00Z'
    if (change === 'mailbox_deleted') test.state.integration_account[0]!.deleted_at = '2026-11-04T04:50:00Z'
    const result = await test.run()
    expect(result.filled).toEqual([])
    expect(result.skipped).toEqual([{field: 'role', reason: 'speaker_source_policy_denied'}])
    expect(test.fillMissingFields).not.toHaveBeenCalled()
    expect(test.state.email_message[0]!.body_hash).toBe(initialHash)
    const currentIdentity = await repository.readCurrentIdentity({tenantId: TENANT, sourceObjectId: MAIL})
    expect(currentIdentity?.sourceHash).toBe(initialIdentity?.sourceHash)
  })

  it('preserves owner-sent-only formality while allowing grant-readable signature evidence', async () => {
    expect((await setup().run([role()], READER)).filled).toHaveLength(1)
    const state = fixture()
    Object.assign(state.email_message[0]!, {direction: 'outbound', from_email_norm: 'owner@example.invalid',
      to_emails_norm: ['kurt@example.invalid'], body_text: 'Hallo Kurt, kannst du kommen?', body_hash: hash('owner sent')})
    const selection = role({field: 'formality', value: 'du', kind: 'owner_sent_formality', excerpt: 'Hallo Kurt, kannst du kommen?'})
    const owner = setup(state)
    const discovery = await owner.run([], OWNER, {evidenceContext: owner.evidenceContext})
    const evidenceRef = discovery.formalityEvidence!.sources[0]!.evidenceRef
    expect((await owner.run([{...selection, evidenceRef}], OWNER, {evidenceContext: owner.evidenceContext})).filled)
      .toEqual([{field: 'formality', value: 'du'}])
    const reader = setup(state)
    expect((await reader.run([selection], READER)).skipped).toEqual([{field: 'formality', reason: 'formality_evidence_ref_invalid_or_changed: re-read current evidence with selections=[] and no cursor'}])
    expect(reader.fillMissingFields).not.toHaveBeenCalled()
  })

  it('retains literal whitespace and per-field skip results from the canonical fill port', async () => {
    const test = setup()
    const result = await test.run([role({excerpt: 'Kurt Example Landessekretär Telefon ' + '+43 1 234'}),
      role({field: 'phone', value: '+43 1 234', excerpt: 'Telefon ' + '+43 1 234'}),
      role({field: 'company', value: 'Fabricated', excerpt: 'Kurt Example'})])
    expect(test.accepted[0]!.source.excerpt).toBe(BODY)
    expect(result.filled).toEqual([{field: 'role', value: 'Landessekretär'}])
    expect(result.skipped).toEqual(expect.arrayContaining([
      {field: 'phone', reason: 'already_present'}, expect.objectContaining({field: 'company', reason: expect.stringContaining('invalid_evidence')}),
    ]))
    expect(test.person.contacts.phone).toBe('existing phone')
  })
  it('executes the real gateway To/owner/alias/privacy predicate and lossless latest-Sent pagination against SQL fixtures', async () => {
    const state = sentFixture()
    const SECOND_ACCOUNT = '20000000-0000-4000-8000-000000000002'
    const FOREIGN_ACCOUNT = '20000000-0000-4000-8000-000000000003'
    state.integration_account.push({id: SECOND_ACCOUNT, tenant_id: TENANT, user_id: OWNER,
      status: 'active', provider: 'microsoft', account_email: 'second-owner@example.invalid'},
      {id: FOREIGN_ACCOUNT, tenant_id: TENANT, user_id: THIRD, status: 'active', provider: 'microsoft', account_email: 'third@example.invalid'})
    state.tenant_settings[0]!.value = {owners: {[OWNER]: [READER], [THIRD]: [OWNER]}}
    state.mailbox_identity_profile.push({tenant_id: TENANT, source_account_id: SECOND_ACCOUNT,
      identity_email_norm: 'alias@example.invalid', is_owned_reply_identity: true})
    const base = {...state.email_message[0]!}
    const baseRef = {...state.object_ref[0]!}
    state.email_message = []; state.object_ref = []
    for (let index = 1; index <= 9; index++) {
      const id = '30000000-0000-4000-8000-' + String(index).padStart(12, '0')
      const refId = '40000000-0000-4000-8000-' + String(index).padStart(12, '0')
      const message = {...base, id, sent_at: '2026-10-' + String(10 + index).padStart(2, '0') + 'T11:23:32Z'}
      const ref = {...baseRef, id: refId, object_id: id}
      if (index === 4) Object.assign(message, {source_account_id: SECOND_ACCOUNT,
        from_email_norm: 'alias@example.invalid', to_emails_norm: ['second-kurt@example.invalid', 'rainer@example.invalid']})
      if (index === 5) message.to_emails_norm = ['someone-else@example.invalid']
      if (index === 6) Object.assign(message, {direction: 'inbound', from_email_norm: 'kurt@example.invalid'})
      if (index === 7) Object.assign(message, {user_id: THIRD, source_account_id: FOREIGN_ACCOUNT, from_email_norm: 'third@example.invalid'})
      if (index === 8) ref.no_ai_usage = true
      if (index === 9) message.tenant_id = OTHER_TENANT
      state.email_message.push(message); state.object_ref.push(ref)
    }
    const test = setup(state)
    const reader = new EmailRetrievalGatewayService(test.db)
    const first = await reader.contactSentRecency({tenantId: TENANT, userId: OWNER,
      recipientAddresses: ['kurt@example.invalid', 'second-kurt@example.invalid'], count: 3})
    expect(first.messages.map(row => row.message_id)).toEqual(state.email_message.slice(1, 4).reverse().map(row => row.id))
    expect(first.coverage.has_more).toBe(true)
    expect(first.mailbox_scope.active_mailbox_count).toBe(2)
    const second = await reader.contactSentRecency({tenantId: TENANT, userId: OWNER,
      recipientAddresses: ['kurt@example.invalid', 'second-kurt@example.invalid'], count: 3,
      cursor: first.coverage.continuation.cursor})
    expect(second.messages.map(row => row.message_id)).toEqual([MAIL])
    expect(second.coverage.predicate_exhausted).toBe(true)
    expect(second.coverage.has_more).toBe(false)
    expect(first.limitations.join(' ')).not.toContain('Message metadata only:')
    expect(first.limitations.join(' ')).not.toContain('email_cursor')
  })

  it('maps address separator formatting to the exact current double/triple-space span and rejects changed words/numbers', async () => {
    const actual = 'ASMÖ-Niederösterreich  Dr. Th. Lindenstraße 64   2999 Musdorf'
    const test = setup()
    test.state.email_message[0]!.body_text = 'Viele Grüße\n' + actual
    const selected = role({field: 'address', value: 'ASMÖ-Niederösterreich, Dr. Th. Lindenstraße 64, 2999 Musdorf',
      excerpt: 'ASMÖ-Niederösterreich Dr. Th. Lindenstraße 64 2999 Musdorf'})
    expect((await test.run([selected])).filled).toEqual([{field: 'address', value: actual}])
    expect(test.accepted[0]!.source.excerpt).toBe(actual)
    for (const wrong of ['ASMÖ-Niederösterreich Dr. Th. Lindenstraße 65 2999 Musdorf',
      'ASMÖ-Niederösterreich Dr. Th. Lindengasse 64 2999 Musdorf']) {
      expect((await setup(test.state).run([{...selected, value: wrong}])).filled).toEqual([])
      expect((await setup(test.state).run([{...selected, value: wrong, excerpt: wrong}])).filled).toEqual([])
    }
    const company = await test.run([role({field: 'company', value: 'ASMÖ – Landesverband Niederösterreich', excerpt: actual})])
    expect(company.filled).toEqual([])
    expect(company.skipped[0]!.reason).toContain('invalid_evidence')
  })

  function sentFixture(body = 'Hallo Kurt & Rainer,\nwie besprochen schicke ich euch die Infos.') {
    const state = fixture()
    Object.assign(state.email_message[0]!, {direction: 'outbound', from_email_norm: 'owner@example.invalid',
      to_emails_norm: ['kurt@example.invalid', 'rainer@example.invalid'], body_text: body, body_hash: hash(body)})
    return state
  }

  it.each(['du', 'Sie'])('fetches own multi-To Sent evidence, leaves %s pending, then accepts only the model selection with its server reference', async value => {
    const test = setup(sentFixture())
    const initial = await test.run([], OWNER, {evidenceContext: test.evidenceContext})
    expect(initial.filled).toEqual([])
    expect(test.fillMissingFields).not.toHaveBeenCalled()
    expect(test.contactSentRecency).toHaveBeenCalledWith({tenantId: TENANT, userId: OWNER,
      recipientAddresses: ['kurt@example.invalid'], count: 3, cursor: undefined})
    expect(initial.formalityEvidence!.status).toBe('formality selection pending')
    const source = initial.formalityEvidence!.sources[0]!
    expect(source.recipientAddresses).toEqual(['kurt@example.invalid', 'rainer@example.invalid'])
    expect(source.excerptIsBounded).toBe(true)
    expect(source.completeBodyRef).toBe('email_message:' + MAIL)
    expect(source.evidenceRef).toMatch(/^email_message:.*#8:[a-f0-9]{64}$/)
    const selected = role({field: 'formality', kind: 'owner_sent_formality', value,
      excerpt: source.excerpt, proof: 'Model interpretation for the selected person', evidenceRef: source.evidenceRef})
    const final = await test.run([selected], OWNER, {evidenceContext: test.evidenceContext})
    expect(final.filled).toEqual([{field: 'formality', value}])
    expect(final.formalityEvidence!.status).toBe('already_known')
  })

  it('rejects fabricated, foreign-scope, stale-generation and nonliteral formality references', async () => {
    const changes = [
      (test: ReturnType<typeof setup>, _selection: ContactMailFieldSelection) => { test.evidenceContext.references.clear() },
      (test: ReturnType<typeof setup>) => { for (const ref of test.evidenceContext.references.values()) ref.actorId = READER },
      (test: ReturnType<typeof setup>) => { for (const ref of test.evidenceContext.references.values()) ref.tenantId = OTHER_TENANT },
      (test: ReturnType<typeof setup>) => { for (const ref of test.evidenceContext.references.values()) ref.contactId = MAIL },
      (test: ReturnType<typeof setup>) => { test.evidenceContext.threadId = 'other-thread' },
      (test: ReturnType<typeof setup>) => { test.evidenceContext.runId = 'other-run' },
      (test: ReturnType<typeof setup>) => { test.state.email_message[0]!.body_hash = hash('changed') },
      (test: ReturnType<typeof setup>) => { test.state.email_message[0]!.updated_at = '2026-10-18T00:00:00Z' },
      (_test: ReturnType<typeof setup>, selection: ContactMailFieldSelection) => { selection.excerpt = selection.excerpt.replace('\n', ' ') },
    ]
    for (const change of changes) {
      const test = setup(sentFixture())
      const initial = await test.run([], OWNER, {evidenceContext: test.evidenceContext})
      const source = initial.formalityEvidence!.sources[0]!
      const selection = role({field: 'formality', value: 'du', kind: 'owner_sent_formality', excerpt: source.excerpt,
        evidenceRef: source.evidenceRef})
      change(test, selection)
      const result = await test.run([selection], OWNER, {evidenceContext: test.evidenceContext})
      expect(result.filled).toEqual([])
      expect(result.skipped).toContainEqual({field: 'formality', reason: 'formality_evidence_ref_invalid_or_changed: re-read current evidence with selections=[] and no cursor'})
      expect(test.fillMissingFields).not.toHaveBeenCalled()
    }
  })

  it('withholds evidence for unreadable, incoming, foreign-owner, wrong-recipient, tenant and no-AI sources', async () => {
    const changes = [
      (s: Fixture) => { s.email_message[0]!.direction = 'inbound' },
      (s: Fixture) => { s.email_message[0]!.user_id = THIRD },
      (s: Fixture) => { s.email_message[0]!.to_emails_norm = ['other@example.invalid'] },
      (s: Fixture) => { s.email_message[0]!.tenant_id = OTHER_TENANT },
      (s: Fixture) => { s.object_ref[0]!.no_ai_usage = true },
      (s: Fixture) => { s.integration_account[0]!.status = 'paused' },
      (s: Fixture) => { s.email_message[0]!.from_email_norm = 'unowned@example.invalid' },
    ]
    for (const change of changes) {
      const state = sentFixture(); change(state)
      const test = setup(state)
      const result = await test.run([], OWNER, {evidenceContext: test.evidenceContext})
      expect(result.formalityEvidence!.sources).toEqual([])
      expect(test.fillMissingFields).not.toHaveBeenCalled()
    }
    const reader = setup(sentFixture())
    const result = await reader.run([], READER, {evidenceContext: reader.evidenceContext})
    expect(result.formalityEvidence!.sources).toEqual([])
  })

  it('honors an owned alias and exposes bounded text with full access plus scoped continuation', async () => {
    const test = setup(sentFixture('Hallo Kurt,\n' + 'x'.repeat(2000)))
    test.state.email_message[0]!.from_email_norm = 'alias@example.invalid'
    test.state.mailbox_identity_profile.push({tenant_id: TENANT, source_account_id: ACCOUNT,
      identity_email_norm: 'alias@example.invalid', is_owned_reply_identity: true})
    test.contactSentRecency.mockResolvedValue({messages: [{message_id: MAIL}], coverage: {has_more: true,
      continuation: {cursor: {id: MAIL, effective_at: '2026-10-13T11:23:32Z'}}}, limitations: []} as never)
    const result = await test.run([], OWNER, {evidenceContext: test.evidenceContext})
    expect(result.formalityEvidence!.sources[0]!.excerpt).toHaveLength(1000)
    expect(result.formalityEvidence!.sources[0]!.closingExcerpt).toHaveLength(600)
    expect(result.formalityEvidence!.sources[0]!.omittedBodyCharacters).toBe(412)
    expect(result.formalityEvidence!.sources[0]!.hasMoreBody).toBe(true)
    expect(result.formalityEvidence!.hasMore).toBe(true)
    const formalityCursor = result.formalityEvidence!.nextCursor!
    await test.run([], OWNER, {evidenceContext: test.evidenceContext, formalityCursor})
    expect(test.contactSentRecency.mock.calls.at(-1)![0]).toMatchObject({cursor: {id: MAIL, effective_at: '2026-10-13T11:23:32Z'}})
    test.evidenceContext.threadId = 'different'
    expect((await test.run([], OWNER, {evidenceContext: test.evidenceContext, formalityCursor})).formalityEvidence)
      .toMatchObject({status: 'unavailable', limitations: expect.arrayContaining(['formality_cursor_invalid_or_expired'])})
  })

  it('preserves committed field receipts when subsequent evidence discovery or continuation becomes unavailable', async () => {
    const test = setup()
    test.contactSentRecency.mockRejectedValueOnce(new Error('synthetic read failure'))
    const result = await test.run([role()], OWNER, {evidenceContext: test.evidenceContext})
    expect(result.filled).toEqual([{field: 'role', value: 'Landessekretär'}])
    expect(result.formalityEvidence).toMatchObject({status: 'unavailable', sources: [],
      limitations: expect.arrayContaining(['formality_evidence_read_unavailable'])})
    expect(test.fillMissingFields).toHaveBeenCalledOnce()
    const cursor = await test.run([role()], OWNER, {evidenceContext: test.evidenceContext, formalityCursor: 'invented'})
    expect(cursor.filled).toEqual([{field: 'role', value: 'Landessekretär'}])
    expect(cursor.formalityEvidence!.limitations).toContain('formality_cursor_invalid_or_expired')
  })

  it('rechecks source no-AI, deletion, active account and target recipient after evidence discovery before model selection', async () => {
    for (const change of [
      (s: Fixture) => { s.object_ref[0]!.no_ai_usage = true },
      (s: Fixture) => { s.email_message[0]!.deleted_at = '2026-10-18T00:00:00Z' },
      (s: Fixture) => { s.integration_account[0]!.status = 'revoked' },
      (s: Fixture) => { s.email_message[0]!.to_emails_norm = ['someone-else@example.invalid'] },
    ]) {
      const test = setup(sentFixture())
      const initial = await test.run([], OWNER, {evidenceContext: test.evidenceContext})
      const source = initial.formalityEvidence!.sources[0]!
      change(test.state)
      const result = await test.run([role({field: 'formality', value: 'du', kind: 'owner_sent_formality',
        excerpt: source.excerpt, evidenceRef: source.evidenceRef})], OWNER, {evidenceContext: test.evidenceContext})
      expect(result.filled).toEqual([])
      expect(result.formalityEvidence!.sources).toEqual([])
      expect(test.fillMissingFields).not.toHaveBeenCalled()
    }
  })

})
