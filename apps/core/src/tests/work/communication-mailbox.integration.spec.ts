import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { countRebuildThreads, selectRebuildThreads } from '../../db/repositories/emailMessage'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { ObjectIdentityResolverService } from '../../services/memory/ObjectIdentityResolverService'
import { SignatureStatusVerificationService } from '../../services/evidence/SignatureStatusVerificationService'
import { resolvePreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { readContactRelationships } from '../../services/read-adapters/ContactRelationshipReadGateway'
import { communicationRoutes } from '../../routes/communication'
import { admin, insert, newApp, newPerson, newTenant, type Person, type Tenant } from './work-fixture'

/**
 * /api/communication/* shows a member the mail of the mailboxes he may read, and nothing
 * derived from anybody else's: lists, details, participants, groups, graph and counts.
 */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
let owner: Person
let colleague: Person
let granted: Person
let without: Person

const SECRET = `secret-${randomUUID()}`
const OPEN = `open-${randomUUID()}`
const client = `client-${randomUUID()}@example.invalid`
const secretContact = `${SECRET}@example.invalid`
const mixedCohort = randomUUID()
const mixedWorkstream = randomUUID()
const ownerWorkstream = randomUUID()
let ownerThread: string
let ownerPausedThread: string
let colleagueThread: string

const day = (n: number) => new Date(Date.UTC(2026, 11, n))

/** Mail tables have triggers that ask for the tenant of the transaction. */
async function seed(rows: Array<[string, Record<string, unknown>]>) {
  const connection = await admin.connect()
  try {
    await connection.query('BEGIN')
    await connection.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    for (const [table, row] of rows) {
      const keys = Object.keys(row)
      await connection.query(
        `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row)
      )
    }
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK')
    throw error
  } finally {
    connection.release()
  }
}

async function mailbox(person: Person, status = 'active') {
  const id = randomUUID()
  await seed([['integration_account', {
    id, tenant_id: tenant.tenantId, user_id: person.userId, provider: 'imap', provider_account_id: id,
    account_label: 'TEST', status, enabled_products: '{}', capabilities: '{}',
  }]])
  return id
}

async function thread(person: Person, accountId: string, subject: string, at: Date, others: string[], contacts?: string[]) {
  const id = randomUUID()
  const own = { tenant_id: tenant.tenantId, user_id: person.userId, source_provider: 'imap', source_account_id: accountId }
  await seed([
    ['email_thread', { ...own, id, source_object_id: id, subject_norm: subject, subject_canonical: subject,
      ai_summary: `Topic: ${subject}`, message_count: 1, first_message_at: at, last_message_at: at, outbound_ratio: 0 }],
    ['email_message', { ...own, id: randomUUID(), source_object_id: `message-${id}`, thread_id: id, subject, subject_raw: subject,
      body_clean_text: subject, sent_at: at, received_at: at, direction: 'inbound' }],
    ...others.map((email, index): [string, Record<string, unknown>] => ['thread_participant', {
      id: randomUUID(), thread_id: id, email_norm: email, contact_id: contacts?.[index] ?? null, role: 'from', message_count: 1 }]),
  ])
  return id
}

const edge = (a: [string, string], b: [string, string], at: Date) => insert('participant_graph_edge', {
  tenant_id: tenant.tenantId, node_a_type: a[0], node_a_id: a[1], node_b_type: b[0], node_b_id: b[1],
  first_interaction_at: at, last_interaction_at: at, message_count: 1, thread_count: 1,
})

const get = (person: Person, path: string) =>
  http.app.inject({ method: 'GET', url: `/api/communication/${path}`, headers: person.headers })
async function read(person: Person, path: string) {
  const answer = await get(person, path)
  expect(answer.statusCode, answer.body).toBe(200)
  return answer.json()
}

beforeAll(async () => {
  tenant = await newTenant('TEST Communication')
  owner = tenant.member
  // The colleague administers the workspace: that is no right to read mail either.
  colleague = tenant
  granted = await newPerson(tenant.tenantId, 'Test Granted', 'user')
  without = await newPerson(tenant.tenantId, 'Test Without', 'user')
  await insert('tenant_settings', {
    tenant_id: tenant.tenantId, key: 'mailbox_read_grants',
    value: JSON.stringify({ owners: { [owner.userId]: [granted.userId] } }),
  })
  const box = await mailbox(owner)
  ownerThread = await thread(owner, box, SECRET, day(20), [client, secretContact])
  ownerPausedThread = await thread(owner, await mailbox(owner, 'paused'), `${SECRET} paused`, day(1), [secretContact])
  colleagueThread = await thread(colleague, await mailbox(colleague), OPEN, day(10), [client])

  const group = { tenant_id: tenant.tenantId, thread_ids: JSON.stringify([ownerThread, colleagueThread]), thread_count: 2, message_count: 2 }
  await insert('communication_cohort', { ...group, id: mixedCohort, cohort_key: `contact:${client}`, cohort_type: 'person',
    first_seen_at: day(10), last_seen_at: day(20), dominant_topics: JSON.stringify([SECRET]), relationship_strength: 50 })
  await insert('communication_workstream', { ...group, id: mixedWorkstream, workstream_key: `x:${SECRET}`, title: SECRET,
    purpose_label: SECRET, last_activity_at: day(20) })
  await insert('communication_workstream', { ...group, id: ownerWorkstream, workstream_key: `y:${SECRET}`, title: SECRET,
    purpose_label: SECRET, last_activity_at: day(20), thread_ids: JSON.stringify([ownerThread]), thread_count: 1, message_count: 1 })
  await edge(['email', client], ['internal_user', owner.userId], day(20))
  await edge(['email', secretContact], ['internal_user', owner.userId], day(20))
  await edge(['email', client], ['email', secretContact], day(20))
  await edge(['email', client], ['internal_user', colleague.userId], day(10))
  http = await newApp(async (app) => { await app.register(communicationRoutes) })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const LISTS = ['threads', 'cohorts', 'workstreams', 'graph']
const ids = (answer: { items: Array<{ id: string }> }) => answer.items.map((item) => item.id).sort()

it('refuses a colleague the threads and everything derived from them', async () => {
  for (const id of [ownerThread, ownerPausedThread]) {
    expect((await get(colleague, `threads/${id}`)).statusCode).toBe(404)
  }
  expect((await get(colleague, `workstreams/${ownerWorkstream}`)).statusCode).toBe(404)
  for (const path of [...LISTS, `cohorts/${mixedCohort}`, `workstreams/${mixedWorkstream}`]) {
    expect((await get(colleague, path)).body, path).not.toContain(SECRET)
    expect((await get(colleague, path)).body, path).not.toContain(ownerThread)
  }
})

it('shows a colleague his own mail, and his part of a shared group', async () => {
  const own = await read(colleague, `threads/${colleagueThread}`)
  expect(own.participants).toHaveLength(1)
  expect(own.messages).toHaveLength(1)
  expect(ids(await read(colleague, 'threads'))).toEqual([colleagueThread])
  const cohort = await read(colleague, `cohorts/${mixedCohort}`)
  expect(cohort.item).toMatchObject({ thread_ids: [colleagueThread], thread_count: 1, message_count: 1, dominant_topics: [OPEN],
    last_seen_at: day(10).toISOString() })
  expect(cohort.threads.map((row: { id: string }) => row.id)).toEqual([colleagueThread])
  const workstream = await read(colleague, `workstreams/${mixedWorkstream}`)
  expect(workstream.item).toMatchObject({ title: OPEN, purpose_label: OPEN, thread_count: 1 })
  expect(await read(colleague, 'overview')).toMatchObject({ initialized: true, total_emails: 1, threads: 1, participants: 1,
    unique_participant_emails: 1, graph_edges: 1, cohorts: 1, workstreams: 1 })
})

it('shows the owner all of his mail, also of a paused mailbox', async () => {
  expect(ids(await read(owner, 'threads'))).toEqual([ownerThread, ownerPausedThread].sort())
  const detail = await read(owner, `threads/${ownerThread}`)
  expect(detail.participants).toHaveLength(2)
  expect(detail.messages[0].body_clean_text).toBe(SECRET)
  expect((await read(owner, `threads/${ownerPausedThread}`)).messages).toHaveLength(1)
  expect(ids(await read(owner, 'workstreams'))).toEqual([mixedWorkstream, ownerWorkstream].sort())
  expect((await read(owner, 'graph')).items).toHaveLength(3)
  expect(await read(owner, 'overview')).toMatchObject({ initialized: true, total_emails: 2, threads: 2, participants: 3,
    unique_participant_emails: 2, graph_edges: 3, cohorts: 1, workstreams: 2 })
})

it('shows a granted reader the active mailbox only, and a member without a mailbox nothing', async () => {
  expect(ids(await read(granted, 'threads'))).toEqual([ownerThread])
  expect((await read(granted, `threads/${ownerThread}`)).messages).toHaveLength(1)
  expect((await get(granted, `threads/${ownerPausedThread}`)).statusCode).toBe(404)
  for (const path of LISTS) expect((await read(without, path)).items, path).toEqual([])
  expect((await get(without, `threads/${ownerThread}`)).statusCode).toBe(404)
  expect(await read(without, 'overview')).toMatchObject({ initialized: true, total_emails: 0, threads: 0, workstreams: 0 })
})

it('counts and resumes rebuilds only in the job owner’s mailboxes, even with a read grant', async () => {
  const check = (person: Person, expected: string[]) => runWithDatabaseTenantContext(
    { tenantId: person.tenantId, userId: person.userId, tenantRole: 'user' }, async () => {
      const scope = { tenantId: person.tenantId, userId: person.userId, trx: getDatabase() }
      expect(Number((await countRebuildThreads(scope))?.count)).toBe(expected.length)
      for (const previous of [[], [colleagueThread, ownerThread]]) {
        const page = await selectRebuildThreads(scope, { previous, offset: 0, processed: previous.length ? 1 : 0, limit: 10 })
        expect(page.ids.sort()).toEqual([...expected].sort())
        expect(page.processed).toBe(0)
      }
    })
  await check(owner, [ownerThread, ownerPausedThread])
  await check(colleague, [colleagueThread])
  await check(granted, [])
})

it('applies the same active mailbox grants to object lookup and prepared signature pages', async () => {
  const tenant_id = owner.tenantId
  const { rows: [message] } = await admin.query(
    'SELECT id, source_account_id FROM email_message WHERE tenant_id = $1 AND thread_id = $2', [tenant_id, ownerThread])
  const file = await insert('assets', { tenant_id, owner_id: owner.userId, original_filename: 'test.pdf',
    mime: 'application/pdf', current_version: 1, status: 'ready', size_bytes: 12 })
  const version = await insert('asset_versions', { asset_id: file.id, version_number: 1, storage_path: 'test/' + file.id,
    filename: 'test.pdf', mime: 'application/pdf', created_by: owner.userId, size_bytes: 12, status: 'ready' })
  await seed([['email_attachment', { tenant_id, user_id: owner.userId, email_message_id: message.id,
    source_account_id: message.source_account_id, source_provider: 'imap', source_object_id: randomUUID(),
    asset_id: file.id, asset_version_id: version.id }]])
  await insert('prepared_visual_evidence_page', { tenant_id, asset_id: file.id, asset_version_id: version.id,
    page_number: 1, render_profile_version: 'test', source_hash: 'test', status: 'available' })
  const ref = await insert('object_ref', { tenant_id, object_id: message.id, object_type: 'email_message',
    source_kind: 'provider_synced', source_provider: 'imap', source_external_id: randomUUID(), source_hash: 'test' })
  for (const person of [owner, granted, colleague, without]) {
    const expected = person === owner || person === granted ? 1 : 0
    const tenantId = tenant_id
    await runWithDatabaseTenantContext({ tenantId, userId: person.userId, tenantRole: 'user' }, async () => {
      const db = getDatabase()
      const mailboxAccess = await resolvePreparedObjectMailboxAccess(db, { tenantId, userId: person.userId, use: 'reading' })
      const matches = await new ObjectIdentityResolverService(db).resolve({
        tenantId, mailboxAccess, objectType: 'email_message', contextualCandidateRefs: [ref.id],
      })
      expect(matches.matches).toHaveLength(expected)
      const pages = await new SignatureStatusVerificationService(db).verify({
        tenantId, mailboxAccess, visualPageRefs: [`visual_evidence_page:${version.id}:1`],
      })
      expect(pages.coverage.resolved_page_count).toBe(expected)
    })
  }
})

it('dates the same contact pair separately for each mailbox, including partial grants and hidden mail', async () => {
  const tenant_id = tenant.tenantId
  const [a, b] = [randomUUID(), randomUUID()].sort() as [string, string]
  const pair = [a, b].map(id => `${id}@example.invalid`)
  for (const id of [a, b]) await insert('contact', { tenant_id, id, first_name: 'TEST', last_name: id })
  const sharedEdge = await insert('participant_graph_edge', {
    tenant_id, node_a_type: 'contact', node_a_id: a, node_b_type: 'contact', node_b_id: b,
    first_interaction_at: day(2), last_interaction_at: day(29), message_count: 7, thread_count: 4,
    last_topic_vector_ref: SECRET,
  })
  for (const [member, status, date] of [
    [owner, 'active', 20], [owner, 'paused', 2], [colleague, 'active', 10], [owner, 'active', 29],
  ] as const) {
    const threadId = await thread(member, await mailbox(member, status), member === owner ? SECRET : OPEN, day(date), pair, [a, b])
    if (date === 29) {
      const { rows } = await admin.query('SELECT id FROM email_message WHERE thread_id=$1 AND tenant_id=$2', [threadId, tenant_id])
      await seed([['object_ref', { tenant_id, object_type: 'email_message', object_id: rows[0].id,
        no_ai_usage: true, source_hash: 'test' }]])
    }
  }
  for (const [member, first, last] of [[owner, 2, 20], [colleague, 10, 10], [granted, 20, 20]] as const) {
    const graph = (await read(member, 'graph')).items.find((item: { id: string }) => item.id === sharedEdge.id)
    expect(graph).toMatchObject({ first_interaction_at: day(first).toISOString(),
      last_interaction_at: day(last).toISOString(), message_count: first === last ? 1 : 2 })
    expect(graph.last_topic_vector_ref).not.toBe(SECRET)
  }
  expect(ids(await read(without, 'graph'))).not.toContain(sharedEdge.id)
  // Contact knowledge follows the reading rule, too: the owner reads his own paused mailbox, a granted reader only the active one.
  for (const [member, first, last] of [[owner, 2, 20], [colleague, 10, 10], [granted, 20, 20], [without, null, null]] as const) {
    const actor = { tenantId: tenant_id, userId: member.userId }
    const result = await runWithDatabaseTenantContext({ ...actor, tenantRole: 'user' },
      () => readContactRelationships(getDatabase(), { ...actor, contactId: a }))
    expect(result).not.toBeNull()
    const interactions = result!.records.filter(row => row.target_ref === `person:${b}`)
    if (first === null) expect(interactions).toEqual([])
    else expect(interactions).toMatchObject([{ first_interaction_at: day(first), last_interaction_at: day(last) }])
  }
})

// Runs last: it adds mailboxes and threads of its own.
it('keeps stored mail of an own mailbox readable in every connection status, and nothing removed or of a granted broken one', async () => {
  const kept = await Promise.all(['error', 'revoked'].map(async (status) =>
    thread(owner, await mailbox(owner, status), `${SECRET} ${status}`, day(2), [secretContact])))
  const removedBox = await mailbox(owner, 'revoked')
  const removed = await thread(owner, removedBox, `${SECRET} removed`, day(3), [secretContact])
  await admin.query(`UPDATE integration_account SET capabilities = '{"mail_archive":{}}'::jsonb WHERE id = $1`, [removedBox])
  for (const id of kept) {
    expect((await read(owner, `threads/${id}`)).messages).toHaveLength(1)
    expect((await get(colleague, `threads/${id}`)).statusCode).toBe(404)
    expect((await get(granted, `threads/${id}`)).statusCode).toBe(404)
  }
  expect((await get(owner, `threads/${removed}`)).statusCode).toBe(404)
  expect(ids(await read(owner, 'threads'))).not.toContain(removed)
})

it('closes a deleted account to its owner and to a granted reader, also while it is still active', async () => {
  const account = await mailbox(owner)
  const id = await thread(owner, account, `${SECRET} deleted account`, day(4), [secretContact])
  expect((await read(granted, `threads/${id}`)).messages).toHaveLength(1)
  const connection = await admin.connect()
  try {
    await connection.query('BEGIN')
    await connection.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    await connection.query('UPDATE integration_account SET deleted_at = now() WHERE id = $1', [account])
    await connection.query('COMMIT')
  } finally {
    connection.release()
  }
  expect((await get(granted, `threads/${id}`)).statusCode).toBe(404)
  expect((await get(owner, `threads/${id}`)).statusCode).toBe(404)
  for (const person of [owner, granted]) expect(ids(await read(person, 'threads'))).not.toContain(id)
})
