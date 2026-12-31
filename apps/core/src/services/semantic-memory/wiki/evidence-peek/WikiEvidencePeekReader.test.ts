import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { ObjectWikiPage } from '@sara/contracts'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import {
  chatMessageSourcePayload,
  hashCanonicalJson,
} from '../../../chat/ChatAtomicUnitSourceRegistrationService'
import {
  KyselyWikiEvidenceSourceStore,
  WikiEvidencePeekReader,
  type WikiEvidenceSourceStore,
} from './WikiEvidencePeekReader'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const sourceId = '00000000-0000-4000-8000-000000000003'
const segmentId = '00000000-0000-4000-8000-000000000006'
const unitId = '00000000-0000-4000-8000-000000000004'
const projectionId = '00000000-0000-4000-8000-000000000005'
const sourceRef = `email_message:${sourceId}`
const chatSourceRef = `chat_message:${sourceId}`

const page = {
  projection: { projection_id: projectionId },
  sections: [
    {
      key: 'identity',
      items: [
        {
          item_key: 'wi_claim',
          section: 'identity',
          statement: 'A claim',
          unit_ids: [unitId],
          sources: [{ source_ref: sourceRef, href: null }],
        },
      ],
    },
  ],
} as unknown as ObjectWikiPage

function row(text: string, start: number, end: number) {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  return {
    source_version: '2',
    source_hash: 'a'.repeat(64),
    current_version: 2,
    current_hash: 'a'.repeat(64),
    evidence_role: 'supporting',
    observed_at: null,
    source_context: 'Re: Project Atlas',
    locator_json: {
      type: 'text_span',
      segment_ref: {
        tenant_id: tenantId,
        object_type: 'source_text_segment',
        object_id: segmentId,
      },
      start_offset: start,
      end_offset: end,
    },
    body_clean_text: text,
    body_hash: hash(text),
    segment_id: segmentId,
    segment_text: text,
    segment_text_hash: hash(text),
    segment_start_char: 0,
    segment_end_char: text.length,
    message_id: null,
    message_thread_id: null,
    message_role: null,
    message_content: null,
    message_reasoning_content: null,
    message_agent_session_id: null,
    message_agent_session_run_id: null,
    message_chat_turn_id: null,
    message_ai_context_enabled: null,
    message_ai_context_toggled_at: null,
    message_ai_context_toggled_by: null,
    message_created_at: null,
  }
}

function chatRow(text: string) {
  const message = {
    id: sourceId,
    thread_id: '00000000-0000-4000-8000-000000000007',
    role: 'user' as const,
    content: text,
    reasoning_content: null,
    agent_session_id: null,
    agent_session_run_id: null,
    chat_turn_id: null,
    ai_context_enabled: true,
    ai_context_toggled_at: null,
    ai_context_toggled_by: null,
    created_at: new Date('2026-06-22T14:13:34.000Z'),
  }
  const sourceHash = hashCanonicalJson(chatMessageSourcePayload(message))
  return {
    ...row(text, 0, text.length),
    source_hash: sourceHash,
    current_hash: sourceHash,
    observed_at: new Date('2026-06-22T14:13:34.000Z'),
    source_context: 'Project Atlas planning',
    locator_json: { type: 'structured_field', field_path: ['content'] },
    body_clean_text: text,
    body_hash: null,
    segment_id: null,
    segment_text: null,
    segment_text_hash: null,
    segment_start_char: null,
    segment_end_char: null,
    message_id: message.id,
    message_thread_id: message.thread_id,
    message_role: message.role,
    message_content: message.content,
    message_reasoning_content: message.reasoning_content,
    message_agent_session_id: message.agent_session_id,
    message_agent_session_run_id: message.agent_session_run_id,
    message_chat_turn_id: message.chat_turn_id,
    message_ai_context_enabled: message.ai_context_enabled,
    message_ai_context_toggled_at: message.ai_context_toggled_at,
    message_ai_context_toggled_by: message.ai_context_toggled_by,
    message_created_at: message.created_at,
  }
}

const request = { page, tenantId, userId, projectionId, itemKey: 'wi_claim', sourceRef }

describe('Wiki evidence peek', () => {
  it('returns the exact UTF-16 span from the cited source version', async () => {
    const text = 'Before 😀 café after'
    const start = text.indexOf('😀')
    const read = vi.fn(async () => row(text, start, start + '😀 café'.length))
    const result = await new WikiEvidencePeekReader({ read }).read(request)
    expect(result).toMatchObject({
      status: 'ok',
      evidence: {
        claim: 'A claim',
        original_passage: '😀 café',
        href: `/emails?message=${sourceId}&timeframe=all`,
        source_version: '2',
        locator: {
          start_offset: start,
          end_offset: start + '😀 café'.length,
          offset_unit: 'utf16_code_unit',
        },
      },
    })
    expect(read).toHaveBeenCalledWith({
      tenantId,
      userId,
      unitIds: [unitId],
      sourceType: 'email_message',
      sourceId,
    })
  })

  it('returns governed current chat content only for the exact content field', async () => {
    const chatPage = {
      ...page,
      sections: page.sections.map((section) => ({
        ...section,
        items: section.items.map((entry) => ({
          ...entry,
          sources: [{ source_ref: chatSourceRef, href: null }],
        })),
      })),
    } as unknown as ObjectWikiPage
    const read = vi.fn(async () => chatRow('The original chat message.'))
    const result = await new WikiEvidencePeekReader({ read }).read({
      ...request,
      page: chatPage,
      sourceRef: chatSourceRef,
      includeSourceContext: true,
    })
    expect(result).toMatchObject({
      status: 'ok',
      source_context: 'Project Atlas planning',
      evidence: {
        original_passage: 'The original chat message.',
        observed_at: '2026-06-22T14:13:34.000Z',
        locator: { start_offset: 0, end_offset: 26 },
      },
    })
    expect(read).toHaveBeenCalledWith({
      tenantId,
      userId,
      unitIds: [unitId],
      sourceType: 'chat_message',
      sourceId,
    })

    const changed = { read: async () => ({ ...chatRow('text'), current_hash: 'b'.repeat(64) }) }
    expect(await new WikiEvidencePeekReader(changed).read({
      ...request,
      page: chatPage,
      sourceRef: chatSourceRef,
    })).toEqual({ status: 'unavailable', reason: 'version_changed' })

    const badLocator = { read: async () => ({
      ...chatRow('text'), locator_json: { type: 'structured_field', field_path: ['reasoning_content'] },
    }) }
    expect(await new WikiEvidencePeekReader(badLocator).read({
      ...request,
      page: chatPage,
      sourceRef: chatSourceRef,
    })).toEqual({ status: 'unavailable', reason: 'passage_unavailable' })

    const changedContent = { read: async () => ({
      ...chatRow('text'),
      body_clean_text: 'changed after registration',
      message_content: 'changed after registration',
    }) }
    expect(await new WikiEvidencePeekReader(changedContent).read({
      ...request,
      page: chatPage,
      sourceRef: chatSourceRef,
    })).toEqual({ status: 'unavailable', reason: 'version_changed' })
  })

  it('returns the exact original chat text span, including UTF-16 emoji boundaries', async () => {
    const text = 'Before 😀 café after'
    const start = text.indexOf('😀'), end = start + '😀 café'.length
    const source = { ...chatRow(text), locator_json: {
      type: 'text_span', segment_ref: { tenant_id: tenantId, object_type: 'chat_message',
        object_id: sourceId }, start_offset: start, end_offset: end,
    } }
    const chatPage = { ...page, sections: page.sections.map(section => ({ ...section,
      items: section.items.map(item => ({ ...item, sources: [{ source_ref: chatSourceRef, href: null }] })),
    })) } as unknown as ObjectWikiPage
    const query = { ...request, page: chatPage, sourceRef: chatSourceRef }
    expect(await new WikiEvidencePeekReader({ read: async () => source }).read(query))
      .toMatchObject({ status: 'ok', evidence: { original_passage: '😀 café',
        locator: { start_offset: start, end_offset: end, offset_unit: 'utf16_code_unit' } } })
    for (const locator of [
      { ...source.locator_json, segment_ref: { tenant_id: projectionId, object_type: 'chat_message', object_id: sourceId } },
      { ...source.locator_json, segment_ref: { tenant_id: tenantId, object_type: 'email_message', object_id: sourceId } },
      { ...source.locator_json, segment_ref: { tenant_id: tenantId, object_type: 'chat_message', object_id: projectionId } },
      { ...source.locator_json, start_offset: -1 },
      { ...source.locator_json, start_offset: start + 1 },
      { ...source.locator_json, end_offset: start + 1 },
      { ...source.locator_json, end_offset: text.length + 1 },
      { ...source.locator_json, end_offset: end + 0.5 },
      { ...source.locator_json, end_offset: start },
      { ...source.locator_json, offset_unit: 'codepoint' },
    ]) {
      expect(await new WikiEvidencePeekReader({ read: async () => ({ ...source, locator_json: locator }) })
        .read(query)).toEqual({ status: 'unavailable', reason: 'passage_unavailable' })
    }
    for (const changed of [
      { ...source, source_version: 'old' },
      { ...source, source_hash: 'b'.repeat(64) },
      { ...source, body_clean_text: 'changed', message_content: 'changed' },
    ]) {
      expect(await new WikiEvidencePeekReader({ read: async () => changed }).read(query))
        .toEqual({ status: 'unavailable', reason: 'version_changed' })
    }
  })

  it('never queries another item, source or projection', async () => {
    const read = vi.fn(async () => row('text', 0, 4))
    const reader = new WikiEvidencePeekReader({ read })
    expect(await reader.read({ ...request, itemKey: 'foreign' })).toEqual({
      status: 'unavailable',
      reason: 'not_cited',
    })
    expect(await reader.read({ ...request, sourceRef: `email_message:${unitId}` })).toEqual({
      status: 'unavailable',
      reason: 'not_cited',
    })
    expect(await reader.read({ ...request, projectionId: unitId })).toEqual({
      status: 'unavailable',
      reason: 'projection_changed',
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('reports revoked, changed and unverified source text without a quote or source id', async () => {
    const revoked: WikiEvidenceSourceStore = { read: async () => null }
    expect(await new WikiEvidencePeekReader(revoked).read(request)).toEqual({
      status: 'unavailable',
      reason: 'source_unavailable',
    })
    const changed: WikiEvidenceSourceStore = {
      read: async () => ({ ...row('text', 0, 4), current_version: 3 }),
    }
    expect(await new WikiEvidencePeekReader(changed).read(request)).toEqual({
      status: 'unavailable',
      reason: 'version_changed',
    })
    const splitSurrogate: WikiEvidenceSourceStore = { read: async () => row('a😀b', 1, 2) }
    expect(await new WikiEvidencePeekReader(splitSurrogate).read(request)).toEqual({
      status: 'unavailable',
      reason: 'passage_unavailable',
    })
    const corruptSegment: WikiEvidenceSourceStore = {
      read: async () => ({ ...row('text', 0, 4), segment_text_hash: '0'.repeat(64) }),
    }
    expect(await new WikiEvidencePeekReader(corruptSegment).read(request)).toEqual({
      status: 'unavailable',
      reason: 'passage_unavailable',
    })
  })

  it('binds SQL to tenant, user mailbox ownership and source visibility', async () => {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          return { rows: [] }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('unused')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (handle) => new PostgresIntrospector(handle),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    await new KyselyWikiEvidenceSourceStore(db).read({
      tenantId,
      userId,
      unitIds: [unitId],
      sourceType: 'email_message',
      sourceId,
    })
    await new KyselyWikiEvidenceSourceStore(db).read({
      tenantId,
      userId,
      unitIds: [unitId],
      sourceType: 'chat_message',
      sourceId,
    })
    const email = statements[0]
    expect(email.sql).toContain('message.user_id')
    expect(email.sql).toContain('account.user_id')
    expect(email.sql).toContain('source.visibility_scope')
    expect(email.sql).toContain('coalesce(message.sent_at, message.received_at, message.ingested_at)')
    expect(email.sql).toContain('e.tenant_id')
    expect(email.parameters).toContain(tenantId)
    expect(email.parameters).toContain(userId)
    expect(email.parameters).toContain(sourceId)

    const chat = statements[1]
    expect(chat.sql).toContain('thread.tenant_id = source.tenant_id')
    expect(chat.sql).toContain('thread.owner_user_id =')
    expect(chat.sql).toContain("thread.visibility = 'private'")
    expect(chat.sql).toContain("message.role in ('user', 'assistant')")
    expect(chat.sql).toContain('message.ai_context_enabled = true')
    expect(chat.sql).toContain('message.superseded_by_message_id is null')
    expect(chat.sql).toContain("message.semantic_type = 'plain'")
    expect(chat.sql).toContain('source.no_ai_usage = false')
    expect(chat.sql).toContain('thread_source.no_ai_usage = true')
    expect(chat.parameters).toContain(tenantId)
    expect(chat.parameters.filter((value) => value === userId)).toHaveLength(2)
    expect(chat.parameters).toContain(sourceId)
  })

  it('reads one mail once per review while retaining each unit locator and actor scope', async () => {
    const secondUnit = '00000000-0000-4000-8000-000000000007'
    let queries = 0
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async () => {
        queries += 1
        return { rows: [
          { ...row('one two', 0, 3), unit_id: unitId },
          { ...row('one two', 4, 7), unit_id: secondUnit },
        ] }
      },
      streamQuery: async function* () { throw new Error('unused') },
    }) as never
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (handle) => new PostgresIntrospector(handle),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    const base = new KyselyWikiEvidenceSourceStore(db)
    const scoped = base.forReview([unitId, secondUnit])
    const input = { tenantId, userId, sourceType: 'email_message' as const, sourceId }
    const first = await scoped.read({ ...input, unitIds: [unitId] })
    const second = await scoped.read({ ...input, unitIds: [secondUnit] })
    expect(first?.locator_json).toMatchObject({ start_offset: 0, end_offset: 3 })
    expect(second?.locator_json).toMatchObject({ start_offset: 4, end_offset: 7 })
    expect(queries).toBe(1)
    expect(await scoped.read({ ...input, unitIds: [projectionId] })).toBeNull()
    expect(await scoped.read({ ...input, sourceType: 'chat_message', unitIds: [projectionId] })).toBeNull()
    expect(queries).toBe(1)
    await scoped.read({ ...input, userId: projectionId, unitIds: [unitId] })
    expect(queries).toBe(2)
    await base.forReview([unitId, secondUnit]).read({ ...input, unitIds: [unitId] })
    expect(queries).toBe(3)
  })
})
