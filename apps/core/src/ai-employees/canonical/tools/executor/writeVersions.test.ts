import { beforeEach, expect, it, vi } from 'vitest'
import { rememberRecordChangeReferences } from './recordChangeReferences'
import type { CanonicalAgentToolReferenceStore } from './references'
import type { CanonicalAgentExecutorInput } from './shared'
import { bindWriteVersions, rememberOwnChange, withChangedFields } from './writeVersions'

const chat = vi.hoisted(() => ({ seen: new Map<string, Date>(), closed: new Set<string>(), asked: [] as string[][] }))
vi.mock('../../../../db/operations/chatSeenRecords', () => ({ readRecordsSeenInChat: async (_db: unknown, _chat: unknown, ids: string[]) => {
  chat.asked.push(ids)
  return new Map([...chat.seen].filter(([id]) => ids.includes(id)))
}, recordsClosedToChat: async () => chat.closed }))
beforeEach(() => { chat.seen.clear(); chat.closed.clear(); chat.asked.length = 0 })

const task = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222'
const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 9, 0, second))

/** The rows as they are now. */
function database(rows: Record<string, object>) {
  const read = vi.fn()
  const executor = { transformQuery: (node: unknown) => node, compileQuery: (node: { parameters: { value: unknown }[] }) => ({ node }),
    executeQuery: async ({ node }: { node: { parameters: { value: unknown }[] } }) => {
      const ids = node.parameters.map(parameter => parameter.value).find(Array.isArray) as string[]
      read(ids)
      return { rows: ids.flatMap(id => rows[id] ? [{ row: { id, ...rows[id] } }] : []) }
    } }
  return { db: { getExecutor: () => executor } as never, read }
}
function turn(readSurface = 'chat') {
  const referenceStore = {} as CanonicalAgentToolReferenceStore
  return (toolName: string, payload: Record<string, unknown>, chatTurnId = 'turn-1') => ({ tenantId: other, userId: other, agentId: other, toolName, payload,
    referenceStore, runtime: { runId: 'run-1', chatTurnId, chatThreadId: other, stepId: task, readSurface } }) as unknown as CanonicalAgentExecutorInput
}
const list = (updated_at: string) => JSON.stringify({ result: { records: [{ ref: `task:${task}`, title: 'Probe', updated_at }] } })
const move = { task_ids: [task], status: 'done' }
const row = (second: number, fields: object = {}) => ({ [task]: { title: 'Probe', status: 'todo', updated_at: at(second).toISOString(), ...fields } })
const expected = (second: number) => ({ expected_task_updated_at_by_task_id: { [task]: at(second).toISOString() } })

it('binds a change to the version SARA read, also when somebody changed the task meanwhile', async () => {
  const call = turn(), { db, read } = database(row(9))
  rememberRecordChangeReferences(call('workspace_read', { domain: 'task' }), list('2026-12-25 09:00:01.000123+00'))
  const bound = await bindWriteVersions(call('task_status_move', move), db)
  expect(bound.payload).toEqual({ ...move, ...expected(1) })
  // The state of now is read for the receipt only. It never becomes the version she decided on.
  expect(bound.changed).toEqual([{ record: 'Probe', field: 'status', from: 'todo', to: 'done' }])
  expect(read).toHaveBeenCalledTimes(1)
  // This one has no check of its own, so the change is refused here.
  await expect(bindWriteVersions(call('task_update', { task_id: task, title: 'x' }), db)).rejects.toThrow('was changed after this chat last showed it. Nothing was changed.')
})

it('changes what an earlier turn showed, and names the old and the new value', async () => {
  const call = turn(), { db } = database(row(3))
  chat.seen.set(task, at(5))
  const { payload, changed } = await bindWriteVersions(call('task_status_move', move), db)
  expect(payload).toEqual({ ...move, ...expected(3) })
  expect(changed).toEqual([{ record: 'Probe', field: 'status', from: 'todo', to: 'done' }])
  const after = database(row(6, { status: 'done' })).db, input = call('task_status_move', move)
  expect(JSON.parse(await withChangedFields(input, after, JSON.stringify({ status: 'success' }), changed))).toEqual({ status: 'success', changed_fields: changed })
  const refused = JSON.stringify({ error_code: 'OCC_ERROR' })
  expect(await withChangedFields(input, after, refused, changed)).toBe(refused)
})

it('names in the receipt what is stored, never the password the writer took out', async () => {
  const call = turn(), change = { task_id: task, description: 'Zugang: geheim-4711' }, input = call('task_update', change), done = JSON.stringify({ status: 'updated' })
  chat.seen.set(task, at(5))
  const { changed } = await bindWriteVersions(input, database(row(3, { description: 'alt' })).db)
  const stored = 'Zugang: Zugangsdaten: im Chat genannt — nicht gespeichert'
  expect(JSON.parse(await withChangedFields(input, database(row(6, { description: stored })).db, done, changed)).changed_fields)
    .toEqual([{ record: 'Probe', field: 'description', from: 'alt', to: stored }])
  // The change is made. What cannot be read again is left out, never replaced by what was sent.
  const broken = { getExecutor: () => { throw new Error('no connection') } } as never
  for (const db of [database({}).db, broken]) expect(await withChangedFields(input, db, done, changed)).toBe(done)
})

it('names the old value also when SARA has read the record in the same turn', async () => {
  const call = turn(), { db } = database(row(1))
  rememberRecordChangeReferences(call('workspace_read', { domain: 'task' }), list(at(1).toISOString()))
  expect((await bindWriteVersions(call('task_update', { task_id: task, title: 'Neu' }), db)).changed).toEqual([{ record: 'Probe', field: 'title', from: 'Probe', to: 'Neu' }])
})

it('refuses what somebody changed since that turn, every time, and an identity the chat never showed', async () => {
  const call = turn(), { db, read } = database({ ...row(9), [other]: { updated_at: at(1).toISOString() } })
  await expect(bindWriteVersions(call('task_status_move', { ...move, task_ids: [other] }), db)).rejects.toThrow('This chat has not shown this task. Nothing was changed. Read the record first, then change it.')
  expect(read).not.toHaveBeenCalled()
  chat.seen.set(task, at(5))
  for (let i = 0; i < 2; i++) await expect(bindWriteVersions(call('task_status_move', move), db)).rejects.toThrow('was changed after this chat last showed it')
  await expect(bindWriteVersions(call('task_status_move', { ...move, task_ids: [task, other] }), db)).rejects.toThrow('has not shown 1 of these 2 records')
  // A read of this turn settles it.
  rememberRecordChangeReferences(call('workspace_read', { domain: 'task' }), list(at(9).toISOString()))
  expect((await bindWriteVersions(call('task_status_move', move), db)).payload).toMatchObject(expected(9))
  // What another turn of the same store read does not count as read here.
  chat.seen.clear()
  await expect(bindWriteVersions(call('task_status_move', move, 'turn-2'), db)).rejects.toThrow('has not shown this task')
})

it('treats a record that was closed since like one it never showed, and names no title in a refusal', async () => {
  const call = turn(), { db } = database(row(9))
  const refusal = () => bindWriteVersions(call('task_status_move', move), db).then(() => '', error => String(error.message))
  chat.seen.set(task, at(5))
  expect(await refusal()).toContain('This task was changed after this chat last showed it. Nothing was changed.')
  expect(await refusal()).not.toContain('Probe')
  chat.seen.set(task, at(10))
  chat.closed.add('task:' + task)
  expect(await refusal()).toContain('This chat has not shown this task.')
})

it('names the old value where it is stored, and says so where it cannot', async () => {
  const call = turn(), { db } = database({ [task]: { first_name: 'Ada', last_name: 'Probe', record_version: 4, updated_at: at(1).toISOString(), contacts: { email: 'alt@example.com' } } })
  chat.seen.set(task, at(5))
  expect((await bindWriteVersions(call('crm_contact_update', { contact_id: task, email: 'neu@example.com', role_title: 'Leitung' }), db)).changed).toEqual([
    { record: 'Ada Probe', field: 'email', from: 'alt@example.com', to: 'neu@example.com' }, { record: 'Ada Probe', field: 'role_title', from_not_shown: true, to: 'Leitung' }])
  expect(await bindWriteVersions(call('crm_contact_update', { contact_id: task, last_name: 'Neu' }), db)).toEqual({
    payload: { contact_id: task, last_name: 'Neu', record_version: 4 }, changed: [{ record: 'Ada Probe', field: 'last_name', from: 'Probe', to: 'Neu' }] })
  // A version that a helper read for the change does not stand for what SARA saw.
  chat.seen.set(task, at(0))
  await expect(bindWriteVersions(call('crm_contact_update', { contact_id: task, last_name: 'Neu', record_version: 4 }), db)).rejects.toThrow('was changed after')
  chat.seen.set(task, at(5))
  // Adding a channel loses nothing, and a company link has a version of its own.
  expect((await bindWriteVersions(call('crm_contact_update', { contact_id: task, channel_add: { type: 'email' } }), db)).payload).toMatchObject({ record_version: 4 })
  expect((await bindWriteVersions(call('crm_contact_trash', { contact_id: task }), db)).payload).toEqual({ contact_id: task, record_version: 4 })
})

it('continues from her own change, but after a refused one only from a new read', async () => {
  const call = turn(), { db } = database(row(9))
  rememberRecordChangeReferences(call('workspace_read', { domain: 'task' }), list(at(1).toISOString()))
  await rememberOwnChange(call('task_status_move', move), db, JSON.stringify({ error_code: 'OCC_ERROR' }))
  expect((await bindWriteVersions(call('task_status_move', move), db)).payload).toMatchObject(expected(1))
  await rememberOwnChange(call('task_status_move', move), db, JSON.stringify({ status: 'success' }))
  expect((await bindWriteVersions(call('task_status_move', move), db)).payload).toMatchObject(expected(9))
  // What she created in this turn is known.
  const fresh = turn()
  await rememberOwnChange(fresh('task_create', { title: 'Probe' }), db, JSON.stringify({ id: task, status: 'success' }))
  expect((await bindWriteVersions(fresh('task_status_move', move), db)).payload).toMatchObject(expected(9))
  expect(chat.asked).toEqual([])
})

it('binds a background run to the version of now, gives a missing task none and keeps a stated one', async () => {
  const call = turn('task'), { db } = database(row(9))
  expect((await bindWriteVersions(call('task_status_move', { ...move, task_ids: [task, other] }), db)).payload).toMatchObject(expected(9))
  const missing = { task_ids: [other], status: 'done' }, stated = { ...move, ...expected(2) }
  expect((await bindWriteVersions(call('task_status_move', missing), db)).payload).toBe(missing)
  expect((await bindWriteVersions(call('task_status_move', stated), db)).payload).toEqual(stated)
  expect(chat.asked).toEqual([])
})

it('evidence for a contact, or only looking for it, does not make a foreign change count as seen', async () => {
  const contact = (record_version: number) => JSON.stringify({ result: { records: [{ ref: `person:${task}`, first_name: 'Ada', record_version }] } })
  for (const selections of [[], [{ field: 'role', value: 'Leitung' }]]) {
    // SARA read version 4. Somebody else has saved version 5 since.
    const call = turn(), { db } = database({ [task]: { first_name: 'Ada', record_version: 5, updated_at: at(9).toISOString() } })
    rememberRecordChangeReferences(call('workspace_read', { domain: 'contact' }), contact(4))
    const change = call('crm_contact_update', { contact_id: task, last_name: 'Neu', record_version: 4 })
    expect((await bindWriteVersions(change, db)).payload).toMatchObject({ record_version: 4 })
    await rememberOwnChange(call('crm_contact_enrich_from_mail', { contact_id: task, selections }), db, JSON.stringify({ status: 'success', contact_id: task }))
    expect((await bindWriteVersions(change, db)).payload).toMatchObject({ record_version: 4 })
  }
})
