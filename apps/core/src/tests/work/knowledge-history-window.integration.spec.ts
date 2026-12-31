import { randomBytes, randomUUID } from 'node:crypto'
import type { WorkRuleMatch } from '@sara/contracts'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { readSearchOriginals } from '../../db/operations/knowledgeOriginals'
import { createAtomicContextService } from '../../services/atomic-units/AtomicContextService'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { readReceiptQuoteOmissions } from '../../services/atomic-units/KnowledgeRetractionService'
import { KyselyObjectWikiCachedSourceAdmission } from '../../services/atomic-units/ObjectWikiProjectionRuntime'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { KnowledgeAtomicReadGateway } from '../../services/read-adapters/KnowledgeAtomicReadGateway'
import { createSemanticSourceAdmissionService } from '../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { createEmailMessage, createIntegrationAccount, createTestDb, scopedFixtureWrite } from '../heartbeat/test-fixtures'
import { admin, insert, newApp, newPerson, newTenant, sourceRef, unit, type Person, type Source, type Tenant } from './work-fixture'

/**
 * The start date of the mail setting says which mail SARA processes. What she already knows from older
 * mail stays readable for its owner. Real schema, roles and readers.
 */
const START = '2026-10-01T00:00:00Z'
const OLD = '2026-08-02T09:00:00Z'
let http: Awaited<ReturnType<typeof newApp>>
let owner: Tenant
let colleague: Person
let account: string
const db = createTestDb()

const as = <T>(person: Person, work: () => Promise<T>) => runWithDatabaseTenantContext(
  { tenantId: person.tenantId, userId: person.userId, tenantRole: 'admin', isPlatformAdmin: false }, work)

async function mailbox(person: Person) {
  return createIntegrationAccount(db, { tenantId: owner.tenantId, userId: person.userId, provider: 'google' as never })
}

/** A received mail with its reference, as the mail sync leaves them. */
async function mail(at: string, person: Person = owner, box = account): Promise<Source & { id: string }> {
  const id = await scopedFixtureWrite(db, owner.tenantId, async (trx) => {
    const key = await createEmailMessage(trx, { tenantId: owner.tenantId, userId: person.userId, accountId: box })
    await sql`UPDATE email_message SET message_kind = 'received', direction = 'inbound', received_at = ${at}::timestamptz,
      sent_at = ${at}::timestamptz, from_email_norm = 'sender@example.com' WHERE id = ${key}::uuid`.execute(trx)
    return key
  })
  const source = await sourceRef(owner, 'email_message', id)
  await admin.query('UPDATE object_ref SET source_provider = $2, source_account_id = $3, owner_user_id = $4 WHERE id = $1', [source.ref, 'google', box, person.userId])
  return { ...source, id }
}

/** Replaces the rules of the tenant. The immutable history of the rule table does not matter here. */
async function rules(...values: { enabled?: boolean; action?: 'include' | 'exclude'; start?: string | null; end?: string | null; account?: string; sender?: string }[]) {
  await db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${owner.tenantId},true)`.execute(trx)
    await sql`SET LOCAL session_replication_role=replica`.execute(trx)
    await sql`DELETE FROM semantic_source_admission_rule WHERE tenant_id = ${owner.tenantId}::uuid`.execute(trx)
    for (const { enabled = true, action = 'include', start = START, end = null, account = null, sender = null } of values) {
      await sql`INSERT INTO semantic_source_admission_rule(tenant_id,scope_kind,rule_key,revision,is_current,enabled,source_family,source_account_id,party_role,
          party_match_type,party_match_value_norm,direction,admission_action,processing_policy,history_start_at,history_end_at,include_thread_context,
          include_attachments,selector_hash,operation_id,created_by)
        VALUES (${owner.tenantId}::uuid,'tenant',${'rule.sha256:' + randomBytes(32).toString('hex')},1,true,${enabled},'email_message',${account}::uuid,
          ${sender ? 'sender' : 'any'},${sender ? 'exact_email' : null},${sender},'inbound',${action},'remote_allowed',${start}::timestamptz,${end}::timestamptz,
          true,false,${randomBytes(32).toString('hex')},gen_random_uuid(),${owner.userId}::uuid)`.execute(trx)
    }
  })
}

const refOf = (id: string) => `atomic_unit:${id}`
const refs = (page: { records: Array<Record<string, unknown>> } | null) => (page?.records ?? []).filter((record) => !record.lifecycle_notice).map((record) => record.ref)
const scope = (person: Person) => ({ tenantId: person.tenantId, userId: person.userId })

/** Every way the owner meets a stored entry. Each says whether the entry is shown. */
async function shown(person: Person, id: string, word: string, contact: { id: string; ref: string }) {
  const gateway = () => new KnowledgeAtomicReadGateway(getDatabase())
  return as(person, async () => {
    const found = await http.call<{ items: WorkRuleMatch[] }>(person, 'GET', `/api/work/rules?q=${word}`)
    const context = async (options?: { ignoreHistoryWindow: boolean }) => (await createAtomicContextService(getDatabase(), undefined, options).readV2({
      tenant_id: person.tenantId, user_id: person.userId, object_ref_id: contact.ref, profile: 'current', limit: 100,
    }))?.current.units.some((entry) => entry.assertion.unit_id === id) ?? false
    const originals = await executeReadOnlyDatabaseTransaction(getDatabase(), (trx) => readSearchOriginals(trx,
      { ...scope(person), workspace: TENANT_WORKSPACE_KEY, area: 'knowledge' }, [id]), 'repeatable read')
    return {
      search: refs(await gateway().read({ ...scope(person), question: word })).includes(refOf(id)),
      detail: refs(await gateway().readUnitVersions({ ...scope(person), unitRefs: [refOf(id)] })).includes(refOf(id)),
      object: refs(await gateway().read({ ...scope(person), objectType: 'contact', objectId: contact.id })).includes(refOf(id)),
      rules: found.items.some((rule) => rule.id === id),
      chatSearch: originals?.has(id) ?? false,
      context: await context({ ignoreHistoryWindow: true }),
      contextForProcessing: await context(),
    }
  })
}
const everywhere = { search: true, detail: true, object: true, rules: true, chatSearch: true, context: true }
const nowhere = { search: false, detail: false, object: false, rules: false, chatSearch: false, context: false }

async function contact() {
  const row = await insert('contact', { tenant_id: owner.tenantId, first_name: 'Test', last_name: `Contact ${randomUUID()}` })
  return { id: row.id, ref: (await sourceRef(owner, 'contact', row.id)).ref }
}
/** An entry about a contact of its own, from one mail. */
async function entry(source: Source) {
  const word = `Quarz${randomBytes(4).toString('hex')}`
  const about = await contact()
  return { word, about, id: await unit(owner, 'constraint', `${word} gilt`, source, true, { ref: about.ref, hash: source.hash }) }
}

beforeAll(async () => {
  http = await newApp()
  owner = await newTenant('TEST history window')
  colleague = await newPerson(owner.tenantId, 'Test Colleague', 'admin')
  account = await mailbox(owner)
}, 120_000)
beforeEach(() => rules({}))
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await db.destroy()
  await admin.end()
})

describe('finished knowledge from mail before the start date', () => {
  it('is shown to its owner like knowledge from newer mail', async () => {
    const newer = await entry(await mail(new Date().toISOString()))
    expect(await shown(owner, newer.id, newer.word, newer.about)).toEqual({ ...everywhere, contextForProcessing: true })
    const older = await entry(await mail(OLD))
    expect(await shown(owner, older.id, older.word, older.about)).toEqual({ ...everywhere, contextForProcessing: false })
  })

  it('is shown after the end date of a rule as well', async () => {
    await rules({ start: null, end: '2026-07-01T00:00:00Z' })
    const late = await entry(await mail(OLD))
    expect(await shown(owner, late.id, late.word, late.about)).toEqual({ ...everywhere, contextForProcessing: false })
  })

  it('keeps the quote of its source', async () => {
    const source = await mail(OLD)
    const omitted = () => as(owner, () => readReceiptQuoteOmissions(getDatabase(), scope(owner), [{ type: 'email_message', id: source.id }]))
    expect([...await omitted()]).toEqual([])
    await admin.query('UPDATE object_ref SET no_ai_usage = true WHERE id = $1', [source.ref])
    expect([...await omitted()]).toEqual([[`email_message:${source.id}`, 'NO_AI']])
  })

  it('stays out of processing and of the pages SARA writes', async () => {
    const at = new Date().toISOString()
    const [older, newer] = [await mail(OLD), await mail(at)]
    const processed = (source: { ref: string; id: string }) => as(owner, async () => {
      const admission = createSemanticSourceAdmissionService(getDatabase())
      return [
        (await admission.read({ tenantId: owner.tenantId, objectRefId: source.ref }))?.admitted,
        await admission.admitsUnregisteredEmailMessage({ tenantId: owner.tenantId, messageId: source.id }),
        (await new KyselyObjectWikiCachedSourceAdmission(getDatabase()).certifySourceRefs({ ...scope(owner), sourceObjectRefIds: [source.ref] })).admitted,
      ]
    })
    expect(await processed(newer)).toEqual([true, true, true])
    expect(await processed(older)).toEqual([false, false, false])
    await rules({ start: null, end: '2026-09-01T00:00:00Z' })
    expect(await processed(newer)).toEqual([false, false, false])
    expect(await processed(older)).toEqual([true, true, true])
  })
})

describe('everything else that hides an entry still does', () => {
  const hidden = async (source: Source, person: Person = owner) => {
    const { id, word, about } = await entry(source)
    return shown(person, id, word, about)
  }

  it('NoAI, a deleted mail and a source that changed since', async () => {
    const noAi = await mail(OLD)
    const deleted = await mail(OLD)
    const deletedNewer = await mail(new Date().toISOString())
    const changed = await mail(OLD)
    const entries = [await entry(noAi), await entry(deleted), await entry(changed), await entry(deletedNewer)]
    await admin.query('UPDATE object_ref SET no_ai_usage = true WHERE id = $1', [noAi.ref])
    await scopedFixtureWrite(db, owner.tenantId, (trx) => sql`UPDATE email_message SET deleted_at = now() WHERE id IN (${deleted.id}::uuid, ${deletedNewer.id}::uuid)`.execute(trx))
    await admin.query('UPDATE object_ref SET source_hash = $2 WHERE id = $1', [changed.ref, randomBytes(32).toString('hex')])
    expect(await shown(owner, entries[0]!.id, entries[0]!.word, entries[0]!.about)).toMatchObject(nowhere)
    expect(await shown(owner, entries[2]!.id, entries[2]!.word, entries[2]!.about)).toMatchObject(nowhere)
    const older = await shown(owner, entries[1]!.id, entries[1]!.word, entries[1]!.about)
    expect(older).toMatchObject(nowhere)
    // The age makes no difference once the mail is gone.
    expect(older).toEqual(await shown(owner, entries[3]!.id, entries[3]!.word, entries[3]!.about))
  })

  it('the mailbox of somebody else', async () => {
    const box = await mailbox(colleague)
    expect(await hidden(await mail(OLD, colleague, box))).toMatchObject(nowhere)
    expect(await hidden(await mail(OLD), colleague)).toMatchObject(nowhere)
  })

  it('a rule that is switched off, excludes, or is about another mailbox', async () => {
    const source = await mail(OLD)
    await rules({ enabled: false })
    expect(await hidden(source)).toMatchObject(nowhere)
    await rules({}, { action: 'exclude', start: null, sender: 'sender@example.com' })
    expect(await hidden(source)).toMatchObject(nowhere)
    await rules({ account: await mailbox(owner) })
    expect(await hidden(source)).toMatchObject(nowhere)
    await rules()
    expect(await hidden(source)).toMatchObject(nowhere)
  })
})
