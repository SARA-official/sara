import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const key = () => crypto.randomUUID().replaceAll('-', '').repeat(2)
  Object.assign(process.env, {
    SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE: 'true', API_KEY_ENCRYPTION_KEY: key(), ENCRYPTION_KEY: key(),
    AGENT_RUNTIME_DURABILITY_ENABLED: 'true', SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema', SARA_BOARD_MEMBERSHIP_MODE: 'membership',
  })
})

import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor'
import { canonicalAgentToolRegistryEntries } from '../../ai-employees/canonical/tools/registry'
import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { createServer } from '../../server'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { createDefaultReadAdapterRegistry } from '../../services/read-adapters/ReadAdapterRegistry'
import { admin, insert, newPerson, newTenant, type Person, type Tenant } from '../work/work-fixture'
import { id, kindsIn, marks, writeContent } from './member-privacy-fixture'

let app: FastifyInstance
let owner: Tenant
let member: Person

beforeAll(async () => {
  expect(env.DATABASE_URL).toContain('sara_app')
  console.log('MEMBER_TOOL_REGISTRY ' + JSON.stringify(canonicalAgentToolRegistryEntries.map(
    ({ name, scopes, aliases, handlerKind }) => ({ name, scopes, aliases, handlerKind }))))
  const workspace = await newTenant('TEST private actions')
  // Both callers have the ordinary user role. The workspace administrator never calls a route.
  owner = { ...workspace, ...await newPerson(workspace.tenantId, 'TEST content owner', 'user') }
  member = workspace.member
  await writeContent(owner)
  app = await createServer()
  await app.ready()
})
afterAll(async () => {
  await app?.close()
  await closeDatabase()
  await admin.end()
})

type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE'

// Compare persisted state even for endpoints which deliberately acknowledge a no-op with 200.
async function action(method: Method, url: string, payload: object | undefined, state: () => Promise<unknown>,
  expected: unknown, success = 200, denied = 404) {
  const before = await state()
  const reportAttachmentError = async (response: { statusCode: number; body: string }, person: Person) => {
    const attachment = /^\/api\/chat\/messages\/([a-f0-9-]+)\/attachments$/.exec(url)
    if (attachment && response.statusCode >= 500) {
      // Only diagnostic codes. Never print a chat response, an identifier or the journal payload.
      const { rows } = await admin.query(`SELECT status, result_json #>> '{errors,0,details,code}' AS code
        FROM action_log WHERE tenant_id = $1 AND actor_id = $2 AND source = 'chat'
        AND intent_json->>'intent' = 'chat.message.attach_run'
        AND intent_json #>> '{payload,message_id}' = $3`, [person.tenantId, person.userId, attachment[1]])
      const code = (v: unknown) => typeof v === 'string' && /^[A-Z0-9_]+$/.test(v) ? v : 'UNKNOWN'
      const phase = rows[0]?.status?.toUpperCase() ?? 'NO_LOG'
      console.log('PRIVACY_ATTACHMENT', response.statusCode, code(JSON.parse(response.body).error?.code),
        code(phase), code(rows[0]?.code))
    }
  }
  const other = await app.inject({ method, url, headers: member.headers, payload })
  expect(kindsIn(other.body)).toEqual([])
  await reportAttachmentError(other, member)
  expect(other.statusCode).toBe(denied)
  expect(await state()).toEqual(before)
  const own = await app.inject({ method, url, headers: owner.headers, payload })
  await reportAttachmentError(own, owner)
  expect(own.statusCode).toBe(success)
  const after = await state()
  expect(after).not.toEqual(before)
  expect(after).toEqual(expected)
}

async function chat() {
  const thread = await insert('chat_threads', {
    tenant_id: owner.tenantId, owner_user_id: owner.userId, visibility: 'private', title: marks.chat,
  })
  const message = await insert('chat_messages', {
    thread_id: thread.id, role: 'user', content: `${marks.chat} ${thread.id}`, ai_context_enabled: true,
  })
  const state = async () => (await admin.query(
    'SELECT title, visibility FROM chat_threads WHERE id = $1', [thread.id])).rows
  return { thread: thread.id, message: message.id, content: message.content, state }
}

it('only the owner can rename a private thread', async () => {
  const { thread, state } = await chat()
  await action('PATCH', `/api/chat/threads/${thread}`, { title: 'TEST renamed' }, state,
    [{ title: 'TEST renamed', visibility: 'private' }])
})

it('only the owner can share a private thread, after which a member can read it', async () => {
  const { thread, state } = await chat()
  const url = `/api/chat/threads/${thread}`
  await action('PUT', url + '/sharing', { visibility: 'tenant' }, state, [{ title: marks.chat, visibility: 'tenant' }])
  const shared = await app.inject({ method: 'GET', url, headers: member.headers })
  expect(shared.statusCode).toBe(200)
  expect(kindsIn(shared.body)).toContain('chat')
})

it('only a reader of the thread can pin it', async () => {
  const { thread } = await chat()
  await action('PUT', `/api/chat/threads/${thread}/reader-state`, { pinned: true }, async () =>
    (await admin.query('SELECT user_id, pinned_at IS NOT NULL AS pinned FROM chat_thread_reader_state WHERE thread_id = $1',
      [thread])).rows, [{ user_id: owner.userId, pinned: true }])
})

it.each(['branch', 'duplicate'] as const)('only a reader can make a private %s with the original content', async operation => {
  const { thread, message, content } = await chat()
  const payload = operation === 'branch' ? { until_message_id: message }
    : { title: 'TEST copy', idempotency_key: randomUUID() }
  await action('POST', `/api/chat/threads/${thread}/${operation}`, payload, async () =>
    (await admin.query(`SELECT t.owner_user_id, t.visibility FROM chat_threads t JOIN chat_messages m ON m.thread_id = t.id
      WHERE t.tenant_id = $1 AND t.id <> $2 AND m.content = $3`, [owner.tenantId, thread, content])).rows,
    [{ owner_user_id: owner.userId, visibility: 'private' }], 201)
})

it('keeps chat folder changes and restoration with the owner', async () => {
  const folder = await insert('chat_thread_folder', {
    tenant_id: owner.tenantId, owner_user_id: owner.userId, name: marks.chat, position: 1,
  })
  const url = `/api/chat/threads/folders/${folder.id}`
  const state = async () => (await admin.query(
    'SELECT name, deleted_at IS NOT NULL AS deleted FROM chat_thread_folder WHERE id = $1', [folder.id])).rows
  const name = `${marks.chat} renamed`
  await action('PATCH', url, { name }, state, [{ name, deleted: false }])
  await action('DELETE', url, undefined, state, [{ name, deleted: true }])
  await action('POST', url + '/restore', undefined, state, [{ name, deleted: false }])
})

it('only the owner can delete a private thread and its messages', async () => {
  const { thread, message, state } = await chat()
  await action('DELETE', `/api/chat/threads/${thread}`, undefined, async () => ({
    thread: await state(), messages: (await admin.query('SELECT id FROM chat_messages WHERE id = $1', [message])).rows,
  }), { thread: [], messages: [] }, 204)
})

it('only the owner can exclude a private message from AI context', async () => {
  const { message } = await chat()
  await action('PATCH', `/api/chat/messages/${message}/context`, { ai_context_enabled: false }, async () =>
    (await admin.query('SELECT ai_context_enabled, ai_context_toggled_by FROM chat_messages WHERE id = $1', [message])).rows,
  [{ ai_context_enabled: false, ai_context_toggled_by: owner.userId }])
})

it('only the owner can delete and restore a private message', async () => {
  const { message, content } = await chat()
  const url = `/api/chat/messages/${message}`
  const state = async () => (await admin.query(
    'SELECT deleted_at IS NOT NULL AS deleted, content FROM chat_messages WHERE id = $1', [message])).rows
  await action('DELETE', url, undefined, state, [{ deleted: true, content }], 204)
  await action('POST', url + '/restore', undefined, state, [{ deleted: false, content }], 204)
})

it('only the owner can attach a run to a private message', async () => {
  const { message } = await chat()
  await action('POST', `/api/chat/messages/${message}/attachments`, { type: 'run', run_id: id.agenticRun }, async () =>
    (await admin.query('SELECT type, ref_id FROM chat_message_attachments WHERE message_id = $1', [message])).rows,
  [{ type: 'run', ref_id: id.agenticRun }])
})

it('only the owner can cancel an unconsumed private chat upload', async () => {
  // Metadata only. There is no storage object or lifecycle entry to reclaim.
  const filename = `${marks.file}.txt`
  const asset = await insert('assets', {
    tenant_id: owner.tenantId, owner_id: owner.userId, original_filename: filename,
    title: marks.file, mime: 'text/plain', current_version: 1, status: 'ready',
  })
  const version = await insert('asset_versions', {
    asset_id: asset.id, version_number: 1, storage_path: `test/${asset.id}`, filename, mime: 'text/plain', created_by: owner.userId,
  })
  const draft = await insert('chat_upload_draft', {
    tenant_id: owner.tenantId, user_id: owner.userId, thread_id: id.chat, asset_id: asset.id, asset_version_id: version.id,
    original_filename: filename, mime_snapshot: 'text/plain', size_bytes: 1, checksum: 'a'.repeat(64), status: 'ready',
  })
  await action('DELETE', `/api/assets/chat-upload-drafts/${draft.id}`, undefined, async () =>
    (await admin.query('SELECT status, consumed_at FROM chat_upload_draft WHERE id = $1', [draft.id])).rows,
    [{ status: 'cancelled', consumed_at: null }])
})

it('keeps a personal capture with its owner through archive, trash and restoration', async () => {
  const url = `/api/work/captures/${id.capture}`
  const state = async () => (await admin.query(`SELECT archived_at IS NOT NULL AS archived, deleted_at IS NOT NULL AS trashed
    FROM work_capture WHERE id = $1`, [id.capture])).rows
  await action('POST', url + '/archive', undefined, state, [{ archived: true, trashed: false }])
  await action('POST', url + '/unarchive', undefined, state, [{ archived: false, trashed: false }])
  await action('DELETE', url, undefined, state, [{ archived: false, trashed: true }])
  await action('POST', url + '/restore', undefined, state, [{ archived: false, trashed: false }])
})

it('only the owner can retire a personal artifact', async () => {
  await action('DELETE', `/api/artifacts/${id.artifact}`, undefined, async () =>
    (await admin.query('SELECT deleted_at IS NOT NULL AS retired FROM artifact_instance WHERE id = $1', [id.artifact])).rows,
    [{ retired: true }])
})

it('leaves a private notification unchanged even when acknowledging a read or unread request', async () => {
  const url = `/api/user/notifications/${id.notification}`
  const state = async () => (await admin.query('SELECT read_at IS NOT NULL AS seen FROM user_notification WHERE id = $1',
    [id.notification])).rows
  await action('PATCH', url + '/read', undefined, state, [{ seen: true }], 200, 200)
  await action('PATCH', url + '/unread', undefined, state, [{ seen: false }], 200, 200)
})

it('only the owner can change a personal calendar setting', async () => {
  const version = (await admin.query(`SELECT to_char(updated_at AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version FROM external_container WHERE id = $1`, [id.calendar])).rows[0].version
  await action('PATCH', `/api/calendar/calendars/${id.calendar}/settings`,
    { expected_version: version, patch: { display_name: 'TEST calendar' } }, async () =>
      (await admin.query('SELECT owner_settings FROM external_container WHERE id = $1', [id.calendar])).rows,
    [{ owner_settings: expect.objectContaining({ display_name: 'TEST calendar' }) }])
})

async function localEvent() {
  // Use a separate stored occurrence so that the prepared-object test still reads the original.
  return insert('calendar_event', {
    tenant_id: owner.tenantId, user_id: owner.userId, calendar_container_id: id.calendar,
    source_provider: 'google', source_account_id: id.account, source_object_id: randomUUID(),
    title: marks.event, description: marks.event, start_time: new Date(), end_time: new Date(Date.now() + 3_600_000),
  })
}

it('only the owner can edit and tombstone a stored calendar event', async () => {
  const event = await localEvent()
  const url = `/api/calendar/events/${event.id}`
  const state = async () => (await admin.query(
    'SELECT title, deleted_at IS NOT NULL AS deleted FROM calendar_event WHERE id = $1', [event.id])).rows
  const title = `${marks.event} edited`
  await action('PUT', url, { title }, state, [{ title, deleted: false }])
  await action('DELETE', url, undefined, state, [{ title, deleted: true }], 204)
})

it('keeps the stored attendee list with the event owner', async () => {
  const event = await localEvent()
  const url = `/api/calendar/events/${event.id}/attendees`
  const state = async () => (await admin.query(
    'SELECT response_status FROM calendar_attendee WHERE calendar_event_id = $1', [event.id])).rows
  await action('POST', url, { email: 'test@fixture.invalid', response_status: 'tentative' }, state,
    [{ response_status: 'tentative' }], 201)
  const attendee = (await admin.query('SELECT id FROM calendar_attendee WHERE calendar_event_id = $1', [event.id])).rows[0]
  await action('PUT', `${url}/${attendee.id}`, { response_status: 'accepted' }, state, [{ response_status: 'accepted' }])
  await action('DELETE', `${url}/${attendee.id}`, undefined, state, [], 204)
})

it('allows only the account owner to set the local mail signature', async () => {
  const url = `/api/integrations/accounts/${id.account}/signature`
  const initial = await app.inject({ method: 'PUT', url, headers: owner.headers,
    payload: { expected_revision: 1, body_html: marks.mail } })
  expect(initial.statusCode).toBe(200)
  expect(kindsIn(initial.body)).toContain('mail')
  await action('PUT', url, { expected_revision: 2, body_html: 'TEST signature' }, async () =>
    (await admin.query(`SELECT user_id, value->>'body_text' AS body, value->>'revision' AS revision FROM user_settings
      WHERE tenant_id = $1 AND key = $2`, [owner.tenantId, `outbound.account-signature.v1:${id.account}`])).rows,
  [{ user_id: owner.userId, body: 'TEST signature', revision: '3' }])
})

it.each(['patch', 'discard'] as const)('only the owner can %s a local draft without a mailbox copy', async operation => {
  const draft = await insert('outbound_draft', {
    tenant_id: owner.tenantId, user_id: owner.userId, subject: marks.mail, body_text: marks.mail,
  })
  const patch = operation === 'patch'
  const payload = { expected_version: draft.version, request_id: randomUUID(), ...(patch ? { subject: 'TEST edit' } : {}) }
  await action(patch ? 'PATCH' : 'POST', `/api/outbound/drafts/${draft.id}${patch ? '' : '/discard'}`, payload, async () =>
    (await admin.query(`SELECT state, version, subject, body_text,
       (SELECT count(*)::int FROM outbound_draft_request WHERE draft_id = $1) AS receipts,
       (SELECT count(*)::int FROM outbound_send WHERE draft_id = $1) AS sends FROM outbound_draft WHERE id = $1`,
    [draft.id])).rows, [{ state: patch ? 'draft' : 'discarded', version: draft.version + 1,
    subject: patch ? 'TEST edit' : marks.mail, body_text: marks.mail, receipts: 1, sends: 0 }])
})

async function runningBrokerJob() {
  return insert('tool_broker_run', {
    tenant_id: owner.tenantId, requested_by: owner.userId, idempotency_key: randomUUID(),
    capability_id: 'workspace.read', capability_version: '2.0.0', normalized_schema_version: '1',
    status: 'executing', status_message: marks.run,
  })
}
const jobState = async (run: string) => (await admin.query(
  'SELECT status, cancel_requested_at IS NOT NULL AS cancelled FROM tool_broker_run WHERE id = $1', [run])).rows

it('only the requester of these two members can cancel the broker job over HTTP', async () => {
  const run = await runningBrokerJob()
  await action('POST', `/api/tool-broker/runs/${run.id}/cancel`, undefined, () => jobState(run.id),
    [{ status: 'cancel_requested', cancelled: true }])
})

function asMember<T>(person: Person, run: () => Promise<T>) {
  const { tenantId, userId } = person
  return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, run)
}

function tool(person: Person, toolName: CanonicalAgentExecutorInput['toolName'], payload: object) {
  return asMember(person, () => executeCanonicalAgentTool({
    tenantId: person.tenantId, userId: person.userId, agentId: owner.agents.sara, toolName, payload,
  }))
}

// Exercise the exact workspace_read adapters without starting a model, scheduler or connector.
it('keeps a private transcript with its owner and omits the excluded message even for the owner', async () => {
  const { thread, content } = await chat()
  const hidden = `TEST hidden ${randomUUID()}`
  await insert('chat_messages', { thread_id: thread, role: 'user', content: hidden, ai_context_enabled: false })
  const read = (person: Person) => asMember(person, () => createDefaultReadAdapterRegistry(getDatabase()).chat.read({
    domain: 'chat', readMode: 'transcript', recordRef: `chat_thread:${thread}`, answerContract: 'list',
    count: 2, tenantId: person.tenantId, userId: person.userId,
  }))
  await expect(read(member)).rejects.toMatchObject({ code: 'not_found' })
  const own = JSON.stringify(await read(owner))
  expect(own).toContain(content)
  expect(own).not.toContain(hidden)
})

it('shows a completed routine result to its signoff user', async () => {
  const read = (person: Person) => asMember(person, () => createDefaultReadAdapterRegistry(getDatabase()).routine.read({
    domain: 'routine', readMode: 'detail', recordRef: `automation_run:${id.automationRun}`, answerContract: 'fact',
    count: 1, tenantId: person.tenantId, userId: person.userId,
  }))
  await expect(read(member)).rejects.toMatchObject({ code: 'not_found' })
  const own = await read(owner)
  expect(own.records[0]).toMatchObject({ result_state: 'available', result: expect.stringContaining(marks.run) })
})

it.each([
  ['email_messageRef', 'mail'], ['email_threadRef', 'mail'], ['assetRef', 'file'], ['calendar_eventRef', 'event'],
] as const)('limits prepared lookup of %s to the member with source access', async (ref, kind) => {
  const payload = { selector: { object_ref_id: id[ref] } }
  const other = await tool(member, 'known_item_lookup_one', payload)
  expect(kindsIn(other)).toEqual([])
  expect(JSON.parse(other)).toMatchObject({ error_code: 'NOT_FOUND' })
  const own = await tool(owner, 'known_item_lookup_one', payload)
  expect(kindsIn(own)).toContain(kind)
  expect(JSON.parse(own).prepared_object).toBeDefined()
})

it('shows research status only to the requester through the canonical executor', async () => {
  const payload = { run_id: id.researchRun }
  const other = await tool(member, 'evidence_research_status_read', payload)
  expect(kindsIn(other)).toEqual([])
  expect(JSON.parse(other)).toMatchObject({ error_code: 'NOT_FOUND' })
  const own = await tool(owner, 'evidence_research_status_read', payload)
  expect(kindsIn(own)).toContain('run')
  expect(JSON.parse(own).run.id).toBe(id.researchRun)
})

it('shows a dossier only to the requester through the canonical executor', async () => {
  const payload = { dossier_ref: `evidence_dossier:${id.dossier}` }
  const other = await tool(member, 'evidence_dossier_get', payload)
  expect(kindsIn(other)).toEqual([])
  expect(JSON.parse(other)).toMatchObject({ error_code: 'NOT_FOUND' })
  const own = await tool(owner, 'evidence_dossier_get', payload)
  expect(kindsIn(own)).toContain('run')
  expect(JSON.parse(own).dossier.dossier_ref).toBe(payload.dossier_ref)
})

it('protects the broker status and cancellation through the canonical executor', async () => {
  const run = await runningBrokerJob()
  const payload = { broker_run_id: run.id }
  for (const name of ['connected_search_status_read', 'connected_search_cancel'] as const) {
    const other = await tool(member, name, payload)
    expect(kindsIn(other)).toEqual([])
    expect(JSON.parse(other)).toMatchObject({ error_code: 'NOT_FOUND' })
    expect(await jobState(run.id)).toEqual([{ status: 'running', cancelled: false }])
  }
  const own = await tool(owner, 'connected_search_status_read', payload)
  expect(kindsIn(own)).toContain('run')
  expect(JSON.parse(own)).toMatchObject({ broker_run_id: run.id, status: 'running' })
  expect(JSON.parse(await tool(owner, 'connected_search_cancel', payload))).toMatchObject({ status: 'cancel_requested' })
  expect(await jobState(run.id)).toEqual([{ status: 'cancel_requested', cancelled: true }])
})

it('keeps chat files private until the owner shares a conversation, including drafts and message-only attachments', async () => {
  const { thread, message } = await chat()
  const tenant_id = owner.tenantId
  const destination = await insert('chat_threads', { tenant_id, owner_user_id: member.userId, visibility: 'private' })
  const title = 'chatfile' + randomUUID().replaceAll('-', '')
  const filename = title + '.txt'
  const assets: string[] = []
  for (const source of ['draft', 'message', 'link', 'workspace']) {
    const asset = await insert('assets', {
      tenant_id, owner_id: owner.userId, original_filename: filename, title,
      mime: 'text/plain', current_version: 1, status: 'ready', size_bytes: 12,
    })
    const version = await insert('asset_versions', {
      asset_id: asset.id, version_number: 1, storage_path: 'test/' + asset.id, filename,
      mime: 'text/plain', created_by: owner.userId, size_bytes: 12, status: 'ready',
    })
    if (source === 'draft') await insert('chat_upload_draft', {
      tenant_id, user_id: owner.userId, thread_id: thread, asset_id: asset.id, asset_version_id: version.id,
      original_filename: filename, mime_snapshot: 'text/plain', size_bytes: 12, checksum: 'a'.repeat(64), status: 'ready',
    })
    if (source === 'message') await insert('chat_message_attachments', {
      tenant_id, message_id: message, type: 'asset', ref_id: asset.id, asset_version_id: version.id,
      filename_snapshot: filename, mime_snapshot: 'text/plain', size_bytes_snapshot: 12,
    })
    if (source === 'link') await insert('asset_entity_links', { asset_id: asset.id, entity_type: 'chat_thread', entity_id: thread })
    assets.push(asset.id)
  }
  const visible = async (person: Person) => {
    const response = await app.inject({ method: 'GET', url: '/api/assets?search=' + title, headers: person.headers })
    expect(response.statusCode).toBe(200)
    return response.json().items.map((item: { id: string }) => item.id).sort()
  }
  expect(await visible(owner)).toEqual([...assets].sort())
  expect(await visible(member)).toEqual([assets[3]])
  for (const asset of assets.slice(0, 3)) {
    const url = '/api/assets/' + asset
    expect((await app.inject({ method: 'GET', url, headers: member.headers })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PATCH', url, headers: member.headers, payload: {
      entity_links: [{ entity_type: 'chat_thread', entity_id: destination.id }],
    } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url, headers: member.headers })).statusCode).toBe(404)
  }
  const url = '/api/assets/' + assets[2]
  const edit = (person: Person) => app.inject({ method: 'PATCH', url, headers: person.headers,
    payload: { description: 'Edited by a reader' } })
  expect((await edit(owner)).statusCode).toBe(200)
  expect((await app.inject({ method: 'PATCH', url: '/api/assets/' + assets[3], headers: member.headers,
    payload: { entity_links: [{ entity_type: 'chat_thread', entity_id: thread }] } })).statusCode).toBe(404)
  expect((await app.inject({ method: 'PUT', url: '/api/chat/threads/' + thread + '/sharing',
    headers: owner.headers, payload: { visibility: 'tenant' } })).statusCode).toBe(200)
  expect(await visible(member)).toEqual([...assets].sort())
  expect((await edit(member)).statusCode).toBe(200)
})

it('scopes Notes search, mentions, counts, backlinks and note_lookup_one to the reader', async () => {
  const tenant_id = owner.tenantId
  const granted = await newPerson(tenant_id, 'Test Notes reader', 'user')
  await insert('tenant_settings', { tenant_id, key: 'mailbox_read_grants',
    value: JSON.stringify({ owners: { [owner.userId]: [granted.userId] } }) })
  const title = 'note' + randomUUID().replaceAll('-', '')
  await admin.query('UPDATE email_thread SET subject_norm=$1 WHERE tenant_id=$2 AND id=$3',
    [title, tenant_id, id.mailThread])
  const note = await insert('notes', { tenant_id, owner_id: owner.userId, status: 'archived', title })
  const { thread } = await chat()
  const file = async (time: number) => insert('assets', {
    tenant_id, owner_id: owner.userId, original_filename: title, title, mime: 'text/plain',
    current_version: 1, status: 'ready', updated_at: new Date(time),
  })
  const sharedFile = await file(1000)
  const privateFile = await file(2000)
  await insert('asset_entity_links', { asset_id: privateFile.id, entity_type: 'chat_thread', entity_id: thread })
  const linked = [
    ['contact', id.contact], ['company', id.company], ['task', id.task], ['asset', sharedFile.id],
    ['email_thread', id.mailThread], ['email_message', id.mail], ['asset', id.asset],
    ['calendar_event', id.event], ['asset', privateFile.id],
  ] as const
  for (const [entity_type, entity_id] of linked) {
    await insert('note_links', { tenant_id, note_id: note.id, entity_type, entity_id, link_type: 'mention' })
  }
  const get = async (person: Person, path: string) => {
    const response = await app.inject({ method: 'GET', url: '/api/notes' + path, headers: person.headers })
    expect(response.statusCode).toBe(200)
    return response.json()
  }
  const ids = (rows: Array<{ entity_id: string }>) => rows.map(row => row.entity_id).sort()
  for (const [reader, count] of [[owner, 9], [member, 4], [granted, 7]] as const) {
    const expected = linked.slice(0, count).map(([, key]) => key).sort()
    expect(ids((await get(reader, '/' + note.id)).links)).toEqual(expected)
    expect(ids(JSON.parse(await tool(reader, 'note_lookup_one', { note_id: note.id })).links)).toEqual(expected)
    expect((await get(reader, '?search=' + title))[0].link_count).toBe(count)
    const page = await get(reader, '?page=1&linked_entity_type=calendar_event&linked_entity_id=' + id.event)
    expect(page.page_info.total).toBe(reader === owner ? 1 : 0)
    const search = await get(reader, '/entity-search?q=Quarzhafen&limit=20')
    const threadHits = await get(reader, '/entity-search?entity_type=email_thread&q=' + title)
    expect(ids(threadHits.items)).toEqual(reader === member ? [] : [id.mailThread])
    const results = ids(search.items)
    expect(results).toEqual(expect.arrayContaining([id.contact, id.company, id.task]))
    expect(results.includes(id.mail!)).toBe(reader !== member)
    expect(results.includes(id.asset!)).toBe(reader !== member)
    expect(results.includes(id.event!)).toBe(reader === owner)
  }
  const folder = '/api/notes/' + note.id + '/links'
  const forged = await app.inject({ method: 'POST', url: folder, headers: member.headers,
    payload: { links: [{ entity_type: 'calendar_event', entity_id: id.event, link_type: 'related' }] } })
  expect(forged.statusCode).toBe(404)
  const detail = await get(owner, '/' + note.id)
  const link = detail.links.find((row: { entity_id: string }) => row.entity_id === privateFile.id)
  const remove = await app.inject({ method: 'DELETE', url: folder + '/' + link.id, headers: member.headers })
  expect(remove.statusCode).toBe(404)
  const firstFile = '/entity-search?entity_type=asset&limit=1&q=' + title
  expect(ids((await get(member, firstFile)).items)).toEqual([sharedFile.id])
  expect(ids((await get(owner, firstFile)).items)).toEqual([privateFile.id])
  await admin.query("UPDATE chat_threads SET visibility='tenant' WHERE tenant_id=$1 AND id=$2", [tenant_id, thread])
  expect(ids((await get(member, firstFile)).items)).toEqual([privateFile.id])
  expect(ids((await get(member, '/' + note.id)).links)).toContain(privateFile.id)
})
