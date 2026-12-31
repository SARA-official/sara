// Saving a contact no longer looks through the whole mailbox. The mail sweep finds the mails his address changes: only
// those after the cutoff, without a model, and again after a crash, because the stored verdict is the work list.
import { randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const { judged, prepared } = vi.hoisted(() => ({ judged: vi.fn(), prepared: vi.fn() }))
vi.mock('./EmailIndexClassifier', async original => ({ ...await original<object>(), judgeEmailIndex: judged, judgeOversizedMail: judged }))
// Which sources a workspace admits, and the preparation behind it, have tests of their own.
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', async original => ({ ...await original<object>(), createSemanticSourceAdmissionService: () => ({
  read: async () => ({ admitted: true }), admitsUnregisteredEmailMessage: async () => true, readEmailMessagePolicyIdentity: async () => ({ hash: 'a'.repeat(64) }) }) }))
vi.mock('../prepared-work/PreparedRetrievalPipelineService', async original => ({ ...await original<object>(), PreparedRetrievalPipelineService: class { ensureArrival = prepared } }))
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { ContactService } from '../ContactService'
import { contactChannelWriter } from '../contacts/channels/writer'
import { refreshContactMailAdmissions } from './ContactMailAdmission'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const [owner, account] = [randomUUID(), randomUUID()]
const cutoff = new Date('2026-10-01T00:00:00Z'), after = '2026-12-01T10:00:00Z', before = '2026-06-01T10:00:00Z'
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const as = <T>(tenantRole: string, work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole, isPlatformAdmin: false } as never, work)
const sweep = () => as('worker', () => refreshContactMailAdmissions(getDatabase(), { tenantId, userId: owner }, cutoff))
const verdicts = async () => Object.fromEntries((await sql<{ subject: string; admission: string; reason: string }>`
  SELECT m.subject, v.admission, v.admission_reason reason FROM email_message m JOIN email_index_classification v ON v.email_message_id=m.id
  WHERE m.user_id=${owner}::uuid`.execute(admin!)).rows.map(row => [row.subject, row.admission + ' ' + row.reason]))

/** A mail that was judged when its sender was unknown. */
async function mail(subject: string, from: string, at: string, relay: string | null = null) {
  const id = randomUUID(), revision = randomUUID()
  await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,from_email_norm,body_text,direction,received_at,gate_state,gate_processed_at,
      message_kind,provider_state,is_auto_generated,reply_to_addrs,email_index_source_revision)
    VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${id},${subject},${from},'TEST text','inbound',${at}::timestamptz,'done',now(),'received','active',
      ${relay !== null},${JSON.stringify(relay ? [{ email: relay }] : [])}::jsonb,${revision}::uuid)`)
  await exec(sql`UPDATE email_message SET email_index_source_revision=${revision}::uuid WHERE id=${id}::uuid`)
  await exec(sql`INSERT INTO email_index_classification(tenant_id,email_message_id,user_id,sender_kind,source_hash,source_revision,admission,admission_reason,decided_stage,stage_facts,relay_sender)
    VALUES (${tenantId}::uuid,${id}::uuid,${owner}::uuid,'unknown',${randomBytes(32).toString('hex')},${revision}::uuid,'noise','bulk_band',1,'{"sender_contact":false,"bulk_band":true}'::jsonb,${relay})`)
}

describe.skipIf(!url)('mail of a person who became a contact', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${owner}::uuid,'authenticated','authenticated',${owner + '@test.example.com'},'x')`)
    await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${owner}::uuid,${owner}::uuid,${owner + '@test.example.com'},'Mail',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${owner}::uuid,'user') ON CONFLICT DO NOTHING`)
    await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,account_email,provider,provider_account_id,status) VALUES (${account}::uuid,${tenantId}::uuid,${owner}::uuid,'Mail','own@example.com','google',${account},'active')`)
    await exec(sql`SET session_replication_role=replica`)
    await mail('new mail', 'ada@example.com', after)
    await mail('old mail', 'ada@example.com', before)
    await mail('new form', 'form@example.com', after, 'ada@example.com')
    await mail('second address', 'ada.private@example.com', after)
    await mail('somebody else', 'bob@example.com', after)
    await exec(sql`SET session_replication_role=origin`)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  it('the sweep judges his mails after the cutoff anew, without a model, and leaves every other mail alone', async () => {
    expect(await sweep()).toEqual({ selected: 0, refreshed: 0 })
    const contact = await as('user', () => new ContactService().create({ tenant_id: tenantId, first_name: 'TEST Ada', last_name: 'Holler', contacts: { email: 'Ada@Example.com' } } as never))
    // Saving has not touched a mail. A process that ends here loses nothing.
    expect(new Set(Object.values(await verdicts()))).toEqual(new Set(['noise bulk_band']))
    expect(await sweep()).toEqual({ selected: 2, refreshed: 2 })
    const first = { 'new mail': 'relevant sender_contact', 'new form': 'relevant sender_contact', 'old mail': 'noise bulk_band', 'somebody else': 'noise bulk_band', 'second address': 'noise bulk_band' }
    expect(await verdicts()).toEqual(first)
    // A judged mail has left the list.
    expect(await sweep()).toEqual({ selected: 0, refreshed: 0 })
    const { rows: [row] } = await sql<{ version: number }>`SELECT record_version version FROM contact WHERE id=${contact.id}::uuid`.execute(admin!)
    await as('user', () => contactChannelWriter.addChannel({ tenantId, principalId: owner, actor: { tenantId, actorType: 'user', actorId: owner, source: 'test', traceId: randomUUID() } } as never,
      contact.id, { type: 'email', value_raw: 'ada.private@example.com', expected_version: row!.version } as never))
    expect(await sweep()).toEqual({ selected: 1, refreshed: 1 })
    expect(await verdicts()).toEqual({ ...first, 'second address': 'relevant sender_contact' })
    expect(judged).not.toHaveBeenCalled()
    // Only what was judged anew is prepared for the search. The mail from before the cutoff never is.
    expect(prepared).toHaveBeenCalledTimes(3)
    const { rows: [old] } = await sql<{ id: string }>`SELECT id FROM email_message WHERE subject='old mail' AND user_id=${owner}::uuid`.execute(admin!)
    expect(prepared.mock.calls.map(([arrival]) => arrival.objectId)).not.toContain(old!.id)
  }, 300_000)
})
