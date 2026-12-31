import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))

import { AudioPresentationError } from '../../../../services/audio-presentation/AudioPresentationService'
import { executeCanonicalAgentAudioPresentationCreateTool } from './audioPresentationCreate'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const THREAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ASSET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const JOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function job(overrides: Record<string, unknown> = {}) {
  return {
    job_id: JOB_ID,
    status: 'queued',
    progress: { segments_done: 0, segments_total: 0, percent: null },
    recording: { name: 'Jour fixe', is_work_capture: false },
    template: { key: 'business', version: 1, pin: 'business@1' },
    outputs: ['pdf', 'pptx'],
    hold: null,
    waiting_for_slot: false,
    ...overrides,
  }
}

function context(options: {
  payload?: Record<string, unknown>
  userId?: string | null
  runtime?: CanonicalAgentExecutorInput['runtime']
  session?: { source_entity_type: string; source_entity_id: string } | null
  toolName?: string
}): CanonicalAgentExecutorContext {
  const payload = options.payload ?? { asset_id: ASSET_ID }
  const db = {
    selectFrom: () => ({
      select: () => ({
        where: () => ({
          where: () => ({ executeTakeFirst: async () => options.session ?? undefined }),
        }),
      }),
    }),
  }
  return {
    input: {
      tenantId: TENANT_ID,
      agentId: AGENT_ID,
      userId: options.userId === undefined ? USER_ID : options.userId,
      toolName: (options.toolName ?? 'audio_presentation_create') as never,
      payload,
      runtime: options.runtime,
    },
    db: db as never,
    parsed: { data: payload },
  }
}

const chatRuntime = { sessionId: SESSION_ID, runId: 'run', chatThreadId: THREAD_ID }

function started(overrides: Record<string, unknown> = {}) {
  return {
    job_id: JOB_ID,
    status: 'queued',
    already_running: false,
    job: job(),
    ...overrides,
  }
}

describe('audio_presentation_create executor', () => {
  it('leaves other tools alone', async () => {
    const start = vi.fn()
    const result = await executeCanonicalAgentAudioPresentationCreateTool(
      context({ toolName: 'artifact_create' }),
      async () => ({ start })
    )
    expect(result).toBeNull()
    expect(start).not.toHaveBeenCalled()
  })

  it('starts the job for the acting user in this conversation and says it is NOT finished', async () => {
    const start = vi.fn(async () => started())
    const result = await executeCanonicalAgentAudioPresentationCreateTool(
      context({
        payload: { asset_id: ASSET_ID, template: 'minutes', title: 'Jour fixe', focus: 'Budget' },
        runtime: chatRuntime,
      }),
      async () => ({ start }) as never
    )
    // Who and where come from the runtime, never from the payload.
    expect(start).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: USER_ID,
      assetId: ASSET_ID,
      template: 'minutes',
      title: 'Jour fixe',
      language: null,
      focus: 'Budget',
      origin: { kind: 'chat', conversationId: THREAD_ID, sessionId: SESSION_ID, runId: 'run' },
    })
    const parsed = JSON.parse(result!)
    expect(parsed).toMatchObject({
      schema: 'sara.audio-presentation-job.v1',
      job_id: JOB_ID,
      status: 'queued',
      already_running: false,
      template: 'business@1',
      outputs: ['pdf', 'pptx'],
    })
    expect(parsed.message).toContain('NOT finished')
    expect(parsed.message).toContain('card in this conversation')
    expect(parsed.delivery).toContain('notification')
    // No artifact, no file, no content: there is none yet.
    expect(result).not.toContain('artifact_ref')
  })

  it('returns needs_choice as a non-job tool result with the choice values for the visible reply', async () => {
    const start = vi.fn(async () => ({
      status: 'needs_choice' as const,
      asset_id: ASSET_ID,
      transcript: {
        available_since: '2026-10-01T10:00:00.000Z',
        model: 'voice-model-v2',
        asset_id: ASSET_ID,
        name: 'Jour fixe.mp3',
      },
      options: [
        { id: 'reuse' as const, label: 'Transkript verwenden' },
        { id: 'fresh' as const, label: 'Neu transkribieren' },
      ],
      question: 'Für diese Aufnahme gibt es schon ein Transkript vom 01.10.2026 (voice-model-v2). Soll ich es verwenden oder neu transkribieren?',
    }))
    const result = await executeCanonicalAgentAudioPresentationCreateTool(
      context({ runtime: chatRuntime }),
      async () => ({ start }) as never
    )
    const parsed = JSON.parse(result!)
    expect(parsed).toMatchObject({
      schema: 'sara.audio-presentation-transcript-choice.v1',
      status: 'needs_choice',
      asset_id: ASSET_ID,
      options: [
        { id: 'reuse', label: 'Transkript verwenden' },
        { id: 'fresh', label: 'Neu transkribieren' },
      ],
    })
    expect(parsed.message).toContain('chat_message_create.response_choices')
    expect(parsed.message).toContain('Ich möchte das vorhandene Transkript verwenden.')
    expect(parsed.message).toContain('Bitte neu transkribieren.')
    expect(parsed.message).toContain('transcript-Wert reuse')
    expect(parsed.message).toContain('transcript-Wert fresh')
    expect(parsed.message).toContain('demselben asset_id')
    expect(parsed.message).toContain('älteren Frage exakt transcript=reuse oder transcript=fresh')
    expect(parsed).not.toHaveProperty('job_id')
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('attaches a task run to its task, found through the session', async () => {
    const start = vi.fn(async () => started())
    const result = await executeCanonicalAgentAudioPresentationCreateTool(
      context({
        runtime: { sessionId: SESSION_ID, runId: 'run' },
        session: { source_entity_type: 'task', source_entity_id: TASK_ID },
      }),
      async () => ({ start }) as never
    )
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ origin: { kind: 'task', taskId: TASK_ID } })
    )
    expect(JSON.parse(result!).message).toContain('result on this task')
  })

  it('answers the running job with its progress instead of starting a second one', async () => {
    const start = vi.fn(async () =>
      started({
        status: 'transcribing',
        already_running: true,
        job: job({
          status: 'transcribing',
          progress: { segments_done: 3, segments_total: 7, percent: 43 },
        }),
      })
    )
    const parsed = JSON.parse(
      (await executeCanonicalAgentAudioPresentationCreateTool(
        context({ runtime: chatRuntime }),
        async () => ({ start }) as never
      ))!
    )
    expect(parsed).toMatchObject({
      already_running: true,
      status: 'transcribing',
      progress: { segments_done: 3, segments_total: 7 },
    })
    expect(parsed.message).toContain('transcribed 3 of 7 pieces')
    expect(parsed.message).toContain('Nothing new was started')
  })

  it('refuses a run that acts for no user before anything is started', async () => {
    const start = vi.fn()
    const result = JSON.parse(
      (await executeCanonicalAgentAudioPresentationCreateTool(
        context({ userId: null, runtime: chatRuntime }),
        async () => ({ start })
      ))!
    )
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(start).not.toHaveBeenCalled()
  })

  it('answers a recording the user may not read as not found', async () => {
    const start = vi.fn(async () => {
      throw new AudioPresentationError(
        'ASSET_NOT_FOUND',
        'The recording was not found among your files.'
      )
    })
    const result = JSON.parse(
      (await executeCanonicalAgentAudioPresentationCreateTool(
        context({ runtime: chatRuntime }),
        async () => ({ start }) as never
      ))!
    )
    expect(result).toMatchObject({
      error_code: 'NOT_FOUND',
      message: 'The recording was not found among your files.',
    })
  })

  it('tells the model when the file is not audio or the template does not exist', async () => {
    for (const error of [
      new AudioPresentationError('NOT_AUDIO', 'This file is not an audio recording (type application/pdf).', {
        mime: 'application/pdf',
      }),
      new AudioPresentationError(
        'TEMPLATE_NOT_FOUND',
        "Presentation template 'gala' does not exist. Available templates: business, minutes, pitch.",
        { template: 'gala' }
      ),
    ]) {
      const result = JSON.parse(
        (await executeCanonicalAgentAudioPresentationCreateTool(
          context({ runtime: chatRuntime }),
          async () =>
            ({
              start: async () => {
                throw error
              },
            }) as never
        ))!
      )
      expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
      expect(result.message).toContain(error.code)
      expect(result.message).toContain(error.message)
      expect(result.detected).toMatchObject({
        tool_name: 'audio_presentation_create',
        audio_presentation_error_code: error.code,
      })
      // The model can correct these.
      expect(result.planner_retryable).toBe(true)
    }
  })

  it('refuses a payload outside the contract', async () => {
    const start = vi.fn()
    const result = JSON.parse(
      (await executeCanonicalAgentAudioPresentationCreateTool(
        context({ payload: { asset_id: 'the recording' }, runtime: chatRuntime }),
        async () => ({ start })
      ))!
    )
    expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(start).not.toHaveBeenCalled()
  })
})
