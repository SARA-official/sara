import Fastify from 'fastify'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'

const scope = vi.hoisted(() => ({
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  noteId: '00000000-0000-4000-8000-000000000003',
}))
const recording = createRecordingKysely(i => {
  const { sql } = recording.queries[i]!
  if (sql.includes('from "notes"')) return [{ id: scope.noteId, count: '1' }]
  return []
})
vi.mock('../config/database', () => ({ getDatabase: () => recording.db }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (req: object) => { Object.assign(req, { tenantId: scope.tenantId, user: { id: scope.userId } }) },
}))
vi.mock('../middleware/request-context', () => ({ getRequestActorContext: () => ({ actorType: 'user', actorId: scope.userId }) }))
vi.mock('../lib/auth', () => ({}))
vi.mock('../services/AIService', () => ({}))
vi.mock('../services/KnowledgeJobService', () => ({}))
vi.mock('../services/logging/AuditLogService', () => ({}))
vi.mock('../services/prepared-metadata', () => ({}))
vi.mock('../ai-runtime/workloads', () => ({}))
vi.mock('../db/repositories/agentSession', () => ({}))
vi.mock('../services/ProactivePolicy', () => ({}))

const app = Fastify()
beforeAll(async () => { await app.register((await import('./notes')).noteRoutes) })
afterAll(async () => { await app.close() })

async function read(path: string) {
  const start = recording.queries.length
  const reply = await app.inject({ method: 'GET', url: '/api/notes' + path })
  expect(reply.statusCode, reply.body).toBe(200)
  const queries = recording.queries.slice(start)
  console.info('Notes statements', path.split('?')[0] || 'list', queries.length)
  return queries
}

it.each(['', 'email_message', 'email_thread', 'calendar_event', 'asset', 'contact'])(
  'collects candidate rights before the page limit in one statement (%s)', async type => {
    const queries = await read('/entity-search?q=TEST&limit=1&user_id=' + scope.noteId + (type ? '&entity_type=' + type : ''))
    expect(queries).toHaveLength(1)
    const { sql, parameters } = queries[0]!
    expect(parameters).not.toContain(scope.noteId)
    if (type === 'contact') return
    expect(parameters).toContain(scope.userId)
    const beforePage = sql.slice(0, sql.lastIndexOf('limit'))
    if (!type || type === 'email_message') expect(beforePage).toContain('sara_email_search_candidates_v2')
    if (!type || type.startsWith('email') || type === 'asset') expect(parameters).toContain('mailbox_read_grants')
    if (!type || type === 'calendar_event') expect(beforePage).toContain('calendar_owner')
    if (!type || type === 'asset') {
      for (const table of ['chat_message_attachments', 'chat_upload_draft', 'asset_entity_links', 'email_attachment']) {
        expect(beforePage).toContain(table)
      }
    }
  })

it('checks detail links, backlink membership, totals and visible link counts in their existing reads', async () => {
  const detail = await read('/' + scope.noteId)
  const list = await read('?linked_entity_type=asset&linked_entity_id=' + scope.noteId + '&page=1')
  const links = [...detail, ...list].filter(q => q.sql.includes('note_links'))
  expect(links).toHaveLength(4)
  for (const q of links) {
    expect(q.parameters).toContain(scope.userId)
    expect(q.sql).toContain('chat_message_attachments')
  }
})

it('checks a whole batch of submitted private links before inserting any of them', async () => {
  const links = ['email_thread', 'email_message', 'calendar_event', 'asset'].map(entity_type =>
    ({ entity_type, entity_id: scope.noteId, link_type: 'mention' }))
  const start = recording.queries.length
  const result = await app.inject({ method: 'POST', url: '/api/notes/' + scope.noteId + '/links', payload: { links } })
  const queries = recording.queries.slice(start)
  expect(queries.filter(q => q.sql.includes('chat_message_attachments'))).toHaveLength(1)
  expect(queries.some(q => q.sql.startsWith('insert'))).toBe(false)
  expect(result.statusCode).toBe(404)
})

it('does not resolve another member’s link for deletion', async () => {
  const start = recording.queries.length
  const result = await app.inject({ method: 'DELETE', url: '/api/notes/' + scope.noteId + '/links/' + scope.noteId })
  expect(result.statusCode).toBe(404)
  const lookup = recording.queries.slice(start).find(q => q.sql.includes('note_links'))
  expect(lookup?.parameters).toContain(scope.userId)
  expect(lookup?.sql).toContain('chat_message_attachments')
})
