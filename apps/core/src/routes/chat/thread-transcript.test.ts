import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { as, DENIED, fakeDatabase, MEMBER, OWNER, PRIVATE_THREAD, SHARED_THREAD, TENANT } from './thread-menu.test-fixture'

const fake = vi.hoisted(() => {
  // The env check of the imported services wants a URL; nothing connects to it.
  process.env.DATABASE_URL ??= 'postgres://unit:unit@127.0.0.1:1/unit'
  return { current: null as any }
})
// The repositories take their connection from the runtime module behind config/database.
vi.mock('../../config/database-runtime', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../config/database', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../middleware/auth', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: any) => {
    request.tenantId = request.headers['x-test-tenant']
    request.user = { id: request.headers['x-test-user'] }
  },
}))
import { CanonicalArtifactService } from '../../artifacts/service'
import { chatService } from '../../services/ChatService'
import { registerChatThreadMenuRoutes } from './thread-menu'
import { registerChatErrorContract } from './threadSchemas'

async function get(url: string, headers: Record<string, string>) {
  const app = Fastify()
  await app.register(async plugin => { registerChatErrorContract(plugin); registerChatThreadMenuRoutes(plugin) })
  try { return await app.inject({ url, headers }) } finally { await app.close() }
}

let sequence = 0
function message(input: Record<string, unknown>) {
  sequence += 1
  return { id: `60000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`, thread_id: PRIVATE_THREAD,
    role: 'user', content: `message ${sequence}`, semantic_type: 'plain', message_key: null, message_params: {},
    superseded_by_message_id: null, chat_turn_id: null, agent_session_id: null, agent_session_run_id: null,
    attachments: [] as unknown[], web_captures: [] as unknown[], sources: [] as unknown[],
    created_at: new Date(Date.parse('2026-12-29T17:39:00Z') + sequence * 1000), ...input }
}

/** Answers the message page, its cursor lookup and its counts the way the table would. */
function transcript(rows: ReturnType<typeof message>[]) {
  const { respond } = fake.current
  const position = (id: unknown) => rows.findIndex(row => row.id === id)
  respond((sql: string) => sql.includes('from "chat_messages" as "message"') && sql.includes('order by "message"."created_at" desc'),
    (query: any) => {
      const cursor = query.parameters.map(position).find((index: number) => index >= 0) ?? rows.length
      return rows.slice(0, cursor).reverse().slice(0, query.parameters.at(-1))
    })
  respond((sql: string) => sql.startsWith('select "id", "created_at" from "chat_messages"'),
    (query: any) => [rows[position(query.parameters[0])]])
  respond((sql: string) => sql.startsWith('select count(*)') && sql.includes('"chat_messages"'),
    (query: any) => {
      const anchor = query.parameters.map(position).find((index: number) => index >= 0)
      return [{ count: String(anchor ?? rows.length) }]
    })
  respond((sql: string) => sql.includes('from "user_profiles"'), () => [{ user_id: OWNER, display_name: 'Fabian', full_name: null }])
}

beforeEach(async () => { await get(`/${SHARED_THREAD}/transcript`, as(OWNER)); fake.current.reset(); sequence = 0 })

describe('GET /:id/transcript', () => {
  it.each(DENIED)('answers 404 when %s', async (_case, id, headers) => {
    for (const format of ['markdown', 'plain']) {
      expect((await get(`/${id}/transcript?format=${format}`, headers)).statusCode).toBe(404)
    }
    expect(fake.current.executed.some((query: any) => query.sql.includes('chat_messages'))).toBe(false)
  })

  it('returns a chat longer than one page from its first to its last message', async () => {
    const rows = Array.from({ length: 2345 }, () => message({}))
    transcript(rows)
    const response = await get(`/${PRIVATE_THREAD}/transcript?format=plain`, as(OWNER))
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(response.body).toBe(rows.map(row => row.content).join('\n\n'))
  })

  it('names speakers and times, keeps what was said and leaves system events out', async () => {
    const replaced = message({ role: 'assistant', content: 'first draft' })
    const final = message({ role: 'assistant', content: 'the answer', message_params: { details: 'how I got there' } })
    replaced.superseded_by_message_id = final.id as never
    transcript([
      message({ content: 'the question' }),
      message({ role: 'assistant', semantic_type: 'understanding', content: 'I will look.' }),
      replaced,
      final,
      message({ role: 'system', semantic_type: 'system_notice', message_key: 'chat.runtime.externalWake', content: 'wake carrier' }),
      message({ role: 'assistant', semantic_type: 'error_notice', message_key: 'chat.notice.runFailed', content: 'failed' }),
      message({ role: 'system', semantic_type: 'background_handoff', message_key: 'chat.runtime.backgroundHandoff', content: null }),
      message({ role: 'system', content: 'carrier', message_params: { proactive_wake_id: 'wake' } }),
      message({ role: 'system', semantic_type: 'agent_message', message_key: 'chat.agent.message', content: 'a question',
        message_params: { origin: 'machine', author: 'planner' } }),
    ])
    const response = await get(`/${PRIVATE_THREAD}/transcript?format=markdown`,
      { ...as(OWNER), 'x-user-locale': 'de', 'x-user-timezone': 'Europe/Vienna' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(response.headers['content-disposition'])
      .toBe(`attachment; filename="chat.md"; filename*=UTF-8''Angebot%20M%C3%BCller.md`)
    expect(response.body).toBe([
      '# Angebot Müller',
      '## Fabian · 29.12.2026, 18:39', 'the question',
      '## SARA · 29.12.2026, 18:39', 'I will look.',
      '## SARA · 29.12.2026, 18:39', 'the answer', '**Details**', 'how I got there',
      '## Planer · 29.12.2026, 18:39', 'a question',
    ].join('\n\n') + '\n')

    const plain = await get(`/${PRIVATE_THREAD}/transcript?format=plain`, as(OWNER))
    expect(plain.body).toBe('the question\n\nI will look.\n\nthe answer\n\na question')
  })

  it('keeps one line for every card, in both formats, and no technical row', async () => {
    const revision = '80000000-0000-4000-8000-000000000001'
    const run = '80000000-0000-4000-8000-000000000002'
    const card = (input: Record<string, unknown>) => message({ role: 'system', content: null, ...input })
    const rows = [
      message({ content: 'see this', attachments: [{ type: 'asset', filename: 'Angebot Musterfirma.pdf' }] }),
      message({ role: 'assistant', content: 'done',
        web_captures: [{ kind: 'screenshot', title: 'Price list' }],
        sources: [{ purpose: 'result', title: 'Summary' }, { purpose: 'source', title: 'just cited' }],
        message_params: { mail_compose: JSON.stringify([{ subject: 'Our offer' }]) } }),
      card({ semantic_type: 'artifact_revision', message_key: 'chat.artifact.card.label',
        message_params: { artifact_ref: 'deck', artifact_revision_ref: revision, artifact_state: 'ready' } }),
      card({ semantic_type: 'evidence_research_handoff', message_key: 'chat.runtime.evidenceResearchHandoff',
        message_params: { runId: run } }),
      card({ semantic_type: 'runtime_status', message_key: 'chat.runtime.terminalStatus' }),
    ]
    vi.spyOn(chatService, 'listMessagesPage').mockResolvedValue(
      { messages: rows, page: { has_older: false, older_cursor: null } } as never)
    const artifact = vi.spyOn(CanonicalArtifactService.prototype, 'resolve').mockResolvedValue(
      { artifact_type: 'presentation', title: 'Roadmap 2027', current_revision: { source_json: {} } } as never)
    fake.current.respond((sql: string) => sql.includes('from "evidence_research_run"'),
      () => [{ user_id: OWNER, question: 'Market for heat pumps' }])

    const plain = await get(`/${PRIVATE_THREAD}/transcript?format=plain`, { ...as(OWNER), 'x-user-locale': 'de' })
    expect(plain.body).toBe(['see this', 'Datei: Angebot Musterfirma.pdf', 'done', 'Bildschirmfoto: Price list',
      'E-Mail-Entwurf: Our offer', 'Ergebnis: Summary', 'Präsentation: Roadmap 2027',
      'Recherche: Market for heat pumps'].join('\n\n'))
    expect(artifact).toHaveBeenCalledWith('deck', { tenant_id: TENANT, owner_user_id: OWNER }, revision)

    const markdown = await get(`/${PRIVATE_THREAD}/transcript?format=markdown`, { ...as(OWNER), 'x-user-locale': 'en' })
    expect(markdown.body).toMatch(/## SARA · [^\n]+\n\nPresentation: Roadmap 2027\n\n## SARA · [^\n]+\n\nResearch: Market for heat pumps\n$/)
    expect(markdown.body).toContain('\n\nFile: Angebot Musterfirma.pdf\n\n')
    vi.restoreAllMocks()
  })

  it('lets a member read a shared chat, and an empty chat is just its title', async () => {
    const response = await get(`/${SHARED_THREAD}/transcript?format=markdown`, as(MEMBER))
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('# Team plan\n')
  })

  it('refuses a format it does not have', async () => {
    expect((await get(`/${PRIVATE_THREAD}/transcript?format=html`, as(OWNER))).statusCode).toBe(400)
  })
})
