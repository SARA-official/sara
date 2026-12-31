import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sweep: vi.fn(),
  accept: vi.fn(),
  discover: vi.fn(),
  notices: vi.fn(),
  expire: vi.fn(),
  env: {
    SARA_ARTIFACT_RENDER_LANE_ENABLED: true,
    SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS: 900,
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: undefined as string | undefined,
  },
}))

vi.mock('../../config/env', () => ({ env: mocks.env }))
vi.mock('../../services/audio-presentation/audioPresentationRuntime', () => ({
  sweepAudioPresentationJobs: mocks.sweep,
  acceptAudioPresentationQueueJob: mocks.accept,
}))
vi.mock('./renderPersistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./renderPersistence')>()),
  discoverArtifactRenderOperations: mocks.discover,
  processDueArtifactRenderNotices: mocks.notices,
  expireStaleArtifactRenderClaims: mocks.expire,
}))

import { executeArtifactRenderJob } from './artifactRenderExecutor'
import { ArtifactRenderLane } from './artifactRenderLane'

const untouchableDb = new Proxy(
  {},
  {
    get() {
      throw new Error('the render tables must not be read for an audio presentation job')
    },
  }
)
const laneOptions = {
  db: {} as never,
  queue: {} as never,
  worker_id: 'worker-1',
  batch_size: 5,
  lease_duration_seconds: 60,
}
const audioJob = {
  id: 'audio.presentation-job-lease-1',
  data: {
    tenant_id: 't',
    user_id: 'u',
    lane: 'artifact.render',
    item_id: 'job-1',
    item_type: 'audio_presentation_job',
    worker_id: 'w',
    claimed_at: '2026-10-09T08:00:00.000Z',
    lease_until: '2026-10-09T08:05:00.000Z',
    generation: 1,
  },
}

describe('Audio → Präsentation on the artifact.render lane', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.env.SARA_ARTIFACT_RENDER_LANE_ENABLED = true
    mocks.discover.mockResolvedValue([])
    mocks.sweep.mockResolvedValue({ seen: 0, dispatched: 0, failed: 0 })
  })

  it('hands a queued audio presentation job to its service and ends the queue job at once', async () => {
    mocks.accept.mockResolvedValue({ started: true, reason: 'started' })
    const result = await executeArtifactRenderJob(audioJob as never, { db: untouchableDb } as never)
    expect(mocks.accept).toHaveBeenCalledWith(audioJob.data)
    expect(result).toMatchObject({ success: true, item_id: 'job-1', status: 'succeeded' })
  })

  it('reports a refused start as skipped with the reason, not as a failed render', async () => {
    mocks.accept.mockResolvedValue({ started: false, reason: 'a newer dispatch owns the job' })
    const result = await executeArtifactRenderJob(audioJob as never, { db: untouchableDb } as never)
    expect(result).toMatchObject({
      success: true,
      status: 'skipped',
      error: 'a newer dispatch owns the job',
    })
  })

  it('sweeps the audio presentation jobs on every tick of the render lane', async () => {
    const result = await new ArtifactRenderLane().discover(laneOptions)
    expect(mocks.sweep).toHaveBeenCalledTimes(1)
    expect(mocks.discover).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ items: [], has_more: false })
  })

  it('keeps discovering render work when the sweep fails', async () => {
    mocks.sweep.mockRejectedValue(new Error('job ledger unreachable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(new ArtifactRenderLane().discover(laneOptions)).resolves.toEqual({
      items: [],
      has_more: false,
    })
    expect(mocks.discover).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('does nothing while the render lane is switched off: the last step could not run', async () => {
    mocks.env.SARA_ARTIFACT_RENDER_LANE_ENABLED = false
    await new ArtifactRenderLane().discover(laneOptions)
    expect(mocks.sweep).not.toHaveBeenCalled()
  })
})
