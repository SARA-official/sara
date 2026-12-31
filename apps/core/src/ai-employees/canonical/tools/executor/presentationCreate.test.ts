import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../../../config/database'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../config/env', () => ({
  env: new Proxy(
    { SARA_CORE_API_ONLY: true },
    { get: (target, key) => target[key as keyof typeof target] ?? false }
  ),
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))

import { executeCanonicalAgentPresentationCreateTool } from './presentationCreate'
import type { StartAudioPresentationInput } from '../../../../services/audio-presentation/AudioPresentationService'
import type { CanonicalAgentExecutorContext } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const JOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function context(payload: Record<string, unknown>): CanonicalAgentExecutorContext {
  return {
    input: {
      tenantId: TENANT_ID,
      agentId: '33333333-3333-4333-8333-333333333333',
      userId: USER_ID,
      toolName: 'presentation_create' as never,
      payload,
      runtime: {
        sessionId: '55555555-5555-4555-8555-555555555555',
        runId: 'run',
        chatThreadId: THREAD_ID,
      },
    },
    db: {} as never,
    parsed: { data: payload },
  }
}

function queuedJob(source_kind: 'text' | 'document' | 'audio') {
  return {
    job_id: JOB_ID,
    status: 'queued',
    already_running: false,
    job: {
      source_kind,
      progress: { segments_done: 0, segments_total: 0, percent: null },
      recording: { name: 'Notizen', is_work_capture: false },
      template: { key: 'business', version: 1, pin: 'business@1' },
      outputs: ['pdf', 'pptx'],
      hold: null,
      waiting_for_slot: false,
    },
  }
}

describe('presentation_create executor', () => {
  it('rejects raw zero and does not promote an invented correction count to a request', async () => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('document'))
    const source = { asset_id: JOB_ID }
    const zero = await executeCanonicalAgentPresentationCreateTool(context({ source, requested_content_slide_count: 0 }), async () => ({ start }) as never)
    expect(JSON.parse(zero!).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(start).not.toHaveBeenCalled()
    const corrected = await executeCanonicalAgentPresentationCreateTool(context({ source, requested_content_slide_count: 6 }), async () => ({ start }) as never)
    expect(start).toHaveBeenCalledOnce()
    expect(start.mock.calls[0]![0]).not.toHaveProperty('requestedContentSlideCount')
    expect(JSON.parse(corrected!)).toMatchObject({ requested_content_slide_count: null, count_assumption: null })
    expect(JSON.parse(corrected!).completeness_message).toContain('No user-requested slide count')
    expect(JSON.parse(corrected!).completeness_message).toContain('You chose the presentation length yourself')
    expect(JSON.parse(corrected!).completeness_message).toContain('Never claim the person requested a count, block or ask for clarification')
  })

  it.each(['5 Inhaltsfolien', 'fünf Folien', '５ Folien', '٥ Folien'])('preserves the model-owned meaning of the user quote %s', async quote => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const calls: unknown[][] = []
    const query: any = new Proxy({}, { get: (_target, key) => key === 'executeTakeFirst'
      ? async () => ({ content: `Bitte erstelle ${quote} aus diesen Notizen.` })
      : (...args: unknown[]) => { calls.push([key, ...args]); return query } })
    const ctx = context({ source: { text: 'Budget und Termine' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: quote })
    ctx.input.runtime!.chatTurnId = 'turn'; ctx.input.runtime!.sourceMessageId = 'message'
    ctx.db = { selectFrom: () => query } as never
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ requestedContentSlideCount: 5,
      requestedContentSlideCountSource: quote }))
    expect(JSON.parse(result!).requested_content_slide_count).toBe(5)
    expect(calls).toContainEqual(['where', 'turn.tenant_id', '=', TENANT_ID])
    expect(calls).toContainEqual(['where', 'turn.requested_by_user_id', '=', USER_ID])
    expect(calls).toContainEqual(['where', 'message.role', '=', 'user'])
  })

  it('finds an earlier user quote through the current authorized turn without tying history to its source message', async () => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const calls: unknown[][] = []
    const query: any = new Proxy({}, { get: (_target, key) => key === 'executeTakeFirst'
      ? async () => ({ content: 'Bitte fünf Folien. Das ist die frühere Vorgabe.', id: 'earlier-message' })
      : (...args: unknown[]) => { calls.push([key, ...args]); return query } })
    const ctx = context({ source: { text: 'Budget und Termine' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: 'fünf Folien' })
    ctx.input.runtime!.chatTurnId = 'current-turn'; ctx.input.runtime!.sourceMessageId = 'current-message'
    ctx.db = { selectFrom: () => query } as never
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ requestedContentSlideCount: 5,
      requestedContentSlideCountSource: 'fünf Folien' }))
    expect(JSON.parse(result!).requested_content_slide_count).toBe(5)
    expect(calls).toContainEqual(['innerJoin', 'chat_messages as message', 'message.thread_id', 'turn.thread_id'])
    expect(calls).toContainEqual(['where', 'turn.id', '=', 'current-turn'])
    expect(calls).toContainEqual(['where', 'turn.user_message_id', '=', 'current-message'])
    expect(calls).toContainEqual(['where', 'message.role', '=', 'user'])
    expect(calls).not.toContainEqual(['where', 'message.id', '=', 'current-message'])
  })

  it.each(['fünf% Folien', 'fünf_ Folien'])('matches %s literally and accepts a different user in the authorized thread', async quote => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      // Historical user author may differ from the current authorized actor.
      return { rows: [{ content: `Früher sagte eine andere Person: ${quote}.`, user_id: 'other-user' }] }
    } }) as never
    const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver, createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler() } })
    const ctx = context({ source: { text: 'Budget' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: quote })
    ctx.input.runtime!.chatTurnId = 'current-turn'; ctx.input.runtime!.sourceMessageId = 'current-message'
    ctx.db = db
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(JSON.parse(result!).requested_content_slide_count).toBe(5)
    expect(queries).toHaveLength(1)
    const query = queries[0]!
    expect(query.sql).toContain('position(')
    expect(query.sql.toLowerCase()).not.toContain(' like ')
    expect(query.sql).toContain('"message"."role" =')
    expect(query.sql).toContain('"turn"."requested_by_user_id" =')
    expect(query.sql).not.toContain('"message"."user_id"')
    expect(query.parameters).toContain(quote)
    expect(query.parameters).toContain(TENANT_ID)
    expect(query.parameters).toContain(USER_ID)
    expect(query.parameters).toContain(THREAD_ID)
    await db.destroy()
  })

  it.each(['fünf% Folien', 'fünf_ Folien'])('does not accept wildcard-like nonliteral quote %s', async quote => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const query: any = new Proxy({}, { get: (_target, key) => key === 'executeTakeFirst'
      ? async () => ({ content: 'Bitte fünfX Folien.' }) : () => query })
    const ctx = context({ source: { text: 'Budget' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: quote })
    ctx.input.runtime!.chatTurnId = 'current-turn'; ctx.input.runtime!.sourceMessageId = 'current-message'
    ctx.db = { selectFrom: () => query } as never
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start.mock.calls[0]![0]).not.toHaveProperty('requestedContentSlideCount')
    expect(JSON.parse(result!).completeness_message).toContain('You chose the presentation length yourself')
  })

  it.each(['6 Inhaltsfolien', '15 Inhaltsfolien'])('ignores source-only or mismatching quotes %s', async quote => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const query: any = new Proxy({}, { get: (_target, key) => key === 'executeTakeFirst'
      ? async () => ({ content: 'Erstelle bitte eine Präsentation.' }) : () => query })
    const ctx = context({ source: { text: '6 Inhaltsfolien stehen im Quelldokument' }, requested_content_slide_count: 6,
      requested_content_slide_count_source: quote })
    ctx.input.runtime!.chatTurnId = 'turn'; ctx.input.runtime!.sourceMessageId = 'message'
    ctx.db = { selectFrom: () => query } as never
    await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start.mock.calls[0]![0]).not.toHaveProperty('requestedContentSlideCount')
  })

  it.each(['', '   \t\n'])('treats blank quote %j as absent and starts with own-choice steering', async quote => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const ctx = context({ source: { text: 'Budget' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: quote })
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start).toHaveBeenCalledOnce()
    expect(start.mock.calls[0]![0]).not.toHaveProperty('requestedContentSlideCount')
    expect(JSON.parse(result!)).toMatchObject({ requested_content_slide_count: null, count_assumption: null })
    expect(JSON.parse(result!).completeness_message).toContain('You chose the presentation length yourself')
  })

  it('preserves a complete literal quote longer than 4000 characters including its whitespace', async () => {
    const quote = `  fünf Folien\n${'Beschreibung '.repeat(400)}  `
    expect(quote.length).toBeGreaterThan(4000)
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const query: any = new Proxy({}, { get: (_target, key) => key === 'executeTakeFirst'
      ? async () => ({ content: `Originale Vorgabe:${quote}` }) : () => query })
    const ctx = context({ source: { text: 'Budget' }, requested_content_slide_count: 5,
      requested_content_slide_count_source: quote })
    ctx.input.runtime!.chatTurnId = 'turn'; ctx.input.runtime!.sourceMessageId = 'message'
    ctx.db = { selectFrom: () => query } as never
    const result = await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ requestedContentSlideCount: 5,
      requestedContentSlideCountSource: quote }))
    expect(JSON.parse(result!).requested_content_slide_count).toBe(5)
  })

  it('preserves positive structured caller count outside Chat', async () => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const ctx = context({ source: { text: 'Budget' }, requested_content_slide_count: 5 })
    ctx.input.runtime = undefined
    await executeCanonicalAgentPresentationCreateTool(ctx, async () => ({ start }) as never)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ requestedContentSlideCount: 5 }))
  })

  it('passes pasted text to the canonical service and returns honest background status', async () => {
    const source = { text: 'Budget: 40.000 Euro. Der Start ist am Freitag.' }
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    const result = await executeCanonicalAgentPresentationCreateTool(
      context({ source, template: 'business', title: 'Planung' }),
      async () => ({ start }) as never
    )

    expect(start).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: USER_ID,
      agentId: '33333333-3333-4333-8333-333333333333',
      source: { kind: 'text', text: source.text },
      template: 'business',
      outputs: undefined,
      title: 'Planung',
      language: null,
      focus: null,
      separateDeck: false,
      origin: { kind: 'chat', conversationId: THREAD_ID, sessionId: '55555555-5555-4555-8555-555555555555', runId: 'run' },
    })
    expect(JSON.parse(result!)).toMatchObject({
      schema: 'sara.audio-presentation-job.v1',
      job_id: JOB_ID,
      source: { kind: 'text', name: 'Notizen' },
      status: 'queued',
    })
    expect(JSON.parse(result!).message).toContain('NOT finished')
  })

  it('passes explicit separate_deck and returns the running job actual title and focus', async () => {
    const start = vi.fn(async () => ({ ...queuedJob('document'), already_running: true,
      job: { ...queuedJob('document').job, title: 'Original title', focus: 'Budget' } }))
    const result = await executeCanonicalAgentPresentationCreateTool(
      context({ source: { asset_id: JOB_ID }, title: 'Rephrased title', focus: 'Financial overview', separate_deck: true }),
      async () => ({ start }) as never
    )
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ separateDeck: true }))
    expect(JSON.parse(result!)).toMatchObject({ already_running: true, title: 'Original title', focus: 'Budget' })
  })

  it('passes an optional readable name of a text source on and leaves it out when absent', async () => {
    const start = vi.fn(async (_input: StartAudioPresentationInput) => queuedJob('text'))
    await executeCanonicalAgentPresentationCreateTool(
      context({ source: { text: 'Ja, gefunden.\nBudget: 40.000 Euro.', name: '  Zusammenfassung\n der Mail von Jörg ' } }),
      async () => ({ start }) as never
    )
    expect(start.mock.calls[0]![0].source).toEqual({
      kind: 'text',
      text: 'Ja, gefunden.\nBudget: 40.000 Euro.',
      name: 'Zusammenfassung',
    })
  })

  it('keeps audio transcript choice on the same service path without inventing a job', async () => {
    const start = vi.fn(async () => ({
      status: 'needs_choice' as const,
      asset_id: JOB_ID,
      transcript: {
        available_since: '2026-10-10T10:00:00.000Z',
        model: 'voice-model-v2',
        asset_id: JOB_ID,
        name: 'meeting.mp3',
      },
      options: [
        { id: 'reuse' as const, label: 'Transkript verwenden' },
        { id: 'fresh' as const, label: 'Neu transkribieren' },
      ],
      question: 'Soll ich das gespeicherte Transkript verwenden oder neu transkribieren?',
    }))
    const result = await executeCanonicalAgentPresentationCreateTool(
      context({ source: { asset_id: JOB_ID } }),
      async () => ({ start }) as never
    )

    expect(JSON.parse(result!)).toMatchObject({
      status: 'needs_choice',
      options: [{ id: 'reuse' }, { id: 'fresh' }],
    })
    expect(JSON.parse(result!)).not.toHaveProperty('job_id')
    expect(JSON.parse(result!).message).toContain(
      'rufe audio_presentation_create mit demselben asset_id'
    )
    expect(JSON.parse(result!).message).toContain('presentation_create hat kein transcript-Feld')
    expect(JSON.parse(result!).message).toContain('Ich möchte das vorhandene Transkript verwenden.')
    expect(JSON.parse(result!).message).toContain('Bitte neu transkribieren.')
    expect(JSON.parse(result!).message).toContain('transcript-Wert reuse')
    expect(JSON.parse(result!).message).toContain('transcript-Wert fresh')
    expect(start).toHaveBeenCalledTimes(1)
  })
})
