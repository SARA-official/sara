'use client'

/**
 * Data binding for "Präsentation erstellen" on a Work recording (Work capture, Task attachment).
 *
 * The shared start/poll/state part lives in `@/lib/audio-presentation` and is re-exported here, so
 * every surface that imported this module keeps importing it. What stays work-specific is the
 * CAPTURE start path: a Work capture starts through its own action endpoint (`make_presentation`),
 * which binds the recording to that capture, and a Task attachment starts through the job endpoint
 * with the Task as origin. Neither writes to the Task or the capture: only the finished presentation
 * is linked.
 */

import { useCallback, useRef } from 'react'

import {
  AudioPresentationApiError,
  AudioPresentationNeedsTranscriptChoice,
  audioPresentationRequest,
  parseAudioPresentationJob,
  startAudioPresentationJob,
  useAudioPresentationJob,
  type AudioPresentationJob,
  type AudioPresentationState,
} from '@/lib/audio-presentation'

export {
  AUDIO_PRESENTATION_POLL_MS,
  AudioPresentationApiError,
  audioPresentationIsRunning,
  formatPresentationMissingRanges,
  formatPresentationTimeMark,
  getAudioPresentationJob,
  getAudioPresentationTemplateChoices,
  listAudioPresentationJobs,
  parseAudioPresentationJob,
  useAudioPresentationTemplateChoices,
} from '@/lib/audio-presentation'
export type {
  AudioPresentationJob,
  AudioPresentationState,
  AudioPresentationTemplateChoices,
} from '@/lib/audio-presentation'

/** Where the recording sits: decides the start endpoint and where the result is linked. */
export type AudioPresentationPlace =
  | { kind: 'work_capture'; captureId: string }
  | { kind: 'task'; taskId: string }

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Starts the job. A capture goes through its own action endpoint (`make_presentation`), which
 * binds the recording to that capture; a Task attachment goes to the job endpoint with the Task
 * as origin. Neither writes to the Task or the capture: only the finished presentation is linked.
 */
export async function startAudioPresentation(input: {
  assetId: string
  place: AudioPresentationPlace
  template?: string | null
  outputs?: Array<'pptx' | 'pdf'>
  transcript?: 'reuse' | 'fresh'
}): Promise<AudioPresentationJob> {
  const template = input.template?.trim() || undefined
  if (input.place.kind === 'task') {
    return startAudioPresentationJob({
      assetId: input.assetId,
      template,
      outputs: input.outputs,
      transcript: input.transcript,
      origin: { kind: 'task', taskId: input.place.taskId },
    })
  }
  const payload = record(
    record(
      await audioPresentationRequest(
        `/api/work/captures/${encodeURIComponent(input.place.captureId)}/disposition`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'make_presentation',
            asset_id: input.assetId,
            ...(template ? { template } : {}),
            ...(input.outputs ? { outputs: input.outputs } : {}),
            ...(input.transcript ? { transcript: input.transcript } : {}),
          }),
        }
      )
    )?.presentation
  )
  if (payload?.status === 'needs_choice') {
    const transcript = record(payload.transcript)
    const transcriptAssetId =
      typeof transcript?.asset_id === 'string' ? transcript.asset_id.trim() : ''
    const transcriptName = typeof transcript?.name === 'string' ? transcript.name.trim() : ''
    if (transcriptAssetId && transcriptName) {
      throw new AudioPresentationNeedsTranscriptChoice({
        asset_id: transcriptAssetId,
        name: transcriptName,
        available_since:
          typeof transcript.available_since === 'string' ? transcript.available_since : '',
        model: typeof transcript.model === 'string' ? transcript.model : '',
      })
    }
    throw new AudioPresentationApiError('The transcript choice could not be read.', 502, null)
  }
  const job = parseAudioPresentationJob(payload?.job)
  if (!job) throw new AudioPresentationApiError('The job could not be read.', 502, null)
  return job
}

/**
 * The presentation job of one recording of this surface. `enabled: false` reads nothing (a
 * recording that cannot have a job, e.g. in the trash view).
 */
export function useAudioPresentation(
  assetId: string,
  place: AudioPresentationPlace,
  enabled = true
): AudioPresentationState {
  const placeRef = useRef(place)
  placeRef.current = place
  const startJob = useCallback(
    (template?: string | null, transcript?: 'reuse' | 'fresh', outputs?: Array<'pptx' | 'pdf'>) =>
      startAudioPresentation({ assetId, place: placeRef.current, template, transcript, outputs }),
    [assetId]
  )
  return useAudioPresentationJob(assetId, startJob, enabled)
}
