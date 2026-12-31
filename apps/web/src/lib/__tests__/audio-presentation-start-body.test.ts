import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'Bearer t' }) }))

const {
  AudioPresentationNeedsTranscriptChoice,
  startAudioPresentationJob,
  useAudioPresentationJob,
} = await import('@/lib/audio-presentation')
const { startAudioPresentation } = await import('@/features/work/work-audio-presentation')

const JOB = {
  job_id: '11111111-1111-4111-8111-111111111111',
  asset_id: '22222222-2222-4222-8222-222222222222',
  status: 'queued',
  created_at: '2026-10-09T10:00:00.000Z',
}

const ASSET = '22222222-2222-4222-8222-222222222222'

function calls(): Array<{ url: string; body: unknown }> {
  return (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
    ([url, init]) => ({
      url: String(url),
      body: (init as RequestInit | undefined)?.body
        ? JSON.parse(String((init as RequestInit).body))
        : null,
    })
  )
}

beforeEach(() => {
  globalThis.fetch = vi.fn(
    async (url: string) =>
      new Response(
        // The capture action answers `{ presentation: { job } }`, the job endpoint `{ job }`.
        JSON.stringify(
          String(url).includes('/disposition') ? { presentation: { job: JOB } } : { job: JOB }
        ),
        { status: 202 }
      )
  ) as unknown as typeof fetch
})

describe('audio presentation start body', () => {
  it('starts an ASSET with the dam origin, and nothing else in the body', async () => {
    const job = await startAudioPresentationJob({ assetId: ASSET, origin: { kind: 'dam' } })
    expect(calls()).toEqual([
      {
        url: 'https://core.test/api/audio-presentations',
        body: { asset_id: ASSET, origin: { kind: 'dam' } },
      },
    ])
    expect(job.job_id).toBe(JOB.job_id)
  })

  it('carries the chosen template beside asset and origin', async () => {
    await startAudioPresentationJob({
      assetId: ASSET,
      template: ' board ',
      origin: { kind: 'dam' },
    })
    expect(calls()[0]!.body).toEqual({
      asset_id: ASSET,
      template: 'board',
      origin: { kind: 'dam' },
    })
  })

  it('the work wrapper still starts a Task attachment with the task origin body', async () => {
    await startAudioPresentation({
      assetId: ASSET,
      place: { kind: 'task', taskId: '33333333-3333-4333-8333-333333333333' },
    })
    expect(calls()).toEqual([
      {
        url: 'https://core.test/api/audio-presentations',
        body: {
          asset_id: ASSET,
          origin: { kind: 'task', task_id: '33333333-3333-4333-8333-333333333333' },
        },
      },
    ])
  })

  it('the work wrapper still starts a capture through its own disposition action', async () => {
    await startAudioPresentation({
      assetId: ASSET,
      place: { kind: 'work_capture', captureId: '44444444-4444-4444-8444-444444444444' },
      template: 'deck',
    })
    expect(calls()).toEqual([
      {
        url: 'https://core.test/api/work/captures/44444444-4444-4444-8444-444444444444/disposition',
        body: { action: 'make_presentation', asset_id: ASSET, template: 'deck' },
      },
    ])
  })

  it.each(['reuse', 'fresh'] as const)(
    'sends the %s transcript choice through the capture disposition action',
    async (transcript) => {
      await startAudioPresentation({
        assetId: ASSET,
        place: { kind: 'work_capture', captureId: '44444444-4444-4444-8444-444444444444' },
        transcript,
      })
      expect(calls()[0]!.body).toEqual({
        action: 'make_presentation',
        asset_id: ASSET,
        transcript,
      })
    }
  )

  it('surfaces a nested capture needs_choice result to the shared Work choice card', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            presentation: {
              status: 'needs_choice',
              asset_id: ASSET,
              transcript: {
                asset_id: ASSET,
                name: 'recording.m4a',
                available_since: '2026-10-09T10:00:00.000Z',
                model: 'voice-model-v2',
              },
              options: [
                { id: 'reuse', label: 'Transkript verwenden' },
                { id: 'fresh', label: 'Neu transkribieren' },
              ],
              question: 'Vorhandenes Transkript verwenden?',
            },
          }),
          { status: 202 }
        )
    ) as unknown as typeof fetch

    await expect(
      startAudioPresentation({
        assetId: ASSET,
        place: { kind: 'work_capture', captureId: '44444444-4444-4444-8444-444444444444' },
      })
    ).rejects.toBeInstanceOf(AudioPresentationNeedsTranscriptChoice)
  })

  it('clears an old transcript question and ignores a late choice when the recording changes', async () => {
    const choice = (asset_id: string, name: string) =>
      new AudioPresentationNeedsTranscriptChoice({
        asset_id,
        name,
        available_since: '2026-10-09T10:00:00.000Z',
        model: 'voice-model-v2',
      })
    let rejectLateChoice!: (reason: Error) => void
    const startJob = vi
      .fn()
      .mockRejectedValueOnce(choice('source-a', 'recording-a.m4a'))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLateChoice = reject
          })
      )
    const { result, rerender } = renderHook(
      ({ assetId }: { assetId: string }) => useAudioPresentationJob(assetId, startJob, false),
      { initialProps: { assetId: 'recording-a' } }
    )

    await act(async () => result.current.start())
    expect(result.current.transcriptChoice?.name).toBe('recording-a.m4a')

    rerender({ assetId: 'recording-b' })
    expect(result.current.transcriptChoice).toBeNull()
    let pendingStart!: Promise<void>
    act(() => {
      pendingStart = result.current.start()
    })
    rerender({ assetId: 'recording-c' })
    await act(async () => {
      rejectLateChoice(choice('source-b', 'recording-b.m4a'))
      await pendingStart
    })

    expect(result.current.transcriptChoice).toBeNull()
  })
})
