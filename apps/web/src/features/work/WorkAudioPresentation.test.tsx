import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import deWork from '@/../messages/de/work.json'
import type { AudioPresentationJob, AudioPresentationState } from '@/lib/audio-presentation'

const artifactMocks = vi.hoisted(() => ({ getRevision: vi.fn(), download: vi.fn() }))

vi.mock('@/features/artifacts/data/artifact-revision', () => ({
  getArtifactRevision: artifactMocks.getRevision,
}))
vi.mock('@/features/artifacts/data/artifact-outputs', () => ({
  downloadArtifactOutput: artifactMocks.download,
}))
vi.mock('./work-audio-presentation', async () => {
  const actual = await vi.importActual<typeof import('./work-audio-presentation')>(
    './work-audio-presentation'
  )
  return { ...actual, useAudioPresentationTemplateChoices: () => null }
})

import { WorkAudioPresentationStatus } from './WorkAudioPresentation'

const partialJob: AudioPresentationJob = {
  job_id: 'job-1',
  asset_id: 'asset-1',
  status: 'partial',
  progress: { segments_done: 2, segments_total: 2, percent: 100 },
  created_at: '2026-10-11T08:00:00.000Z',
  started_at: '2026-10-11T08:00:00.000Z',
  finished_at: '2026-10-11T08:01:00.000Z',
  title: 'Weekly review',
  template: { key: 'minutes', version: 1, pin: 'minutes@1' },
  outputs: ['pdf', 'pptx'],
  artifact: { artifact_ref: 'art-1', revision_ref: 'rev-1', operation_ref: null },
  transcript_asset_id: null,
  missing_ranges: [{ from_seconds: 12, to_seconds: 18, reason: 'unavailable' }],
  hold: null,
  waiting_for_slot: false,
  warnings: [],
  incomplete: [{ code: 'FACTS_NOT_IN_PRESENTATION', message: 'One fact was not covered.' }],
  error: {
    code: 'TRANSCRIPT_PARTIAL',
    message: 'Part of the recording was not transcribed. One fact was not covered. PDF could not be created.',
    message_de:
      'Ein Teil der Aufnahme konnte nicht transkribiert werden (00:12–00:18). Ein Punkt aus der Aufnahme steht auf keiner Folie. Diese Datei konnte nicht erstellt werden: PDF.',
  },
}

function state(job: AudioPresentationJob): AudioPresentationState {
  return {
    job,
    loaded: true,
    readFailed: false,
    pending: null,
    actionError: null,
    transcriptChoice: null,
    start: vi.fn(),
    chooseTranscript: vi.fn(),
    cancel: vi.fn(),
    retryRead: vi.fn(),
  }
}

describe('WorkAudioPresentationStatus partial output', () => {
  it('keeps transcript, fact, and failed-file causes visible while ready downloads still work', async () => {
    artifactMocks.getRevision.mockResolvedValue({
      receipt: {
        outputs: [
          { format: 'pdf', state: 'failed', output_ref: null },
          { format: 'pptx', state: 'ready', output_ref: 'output-pptx' },
        ],
      },
    })
    artifactMocks.download.mockResolvedValue(undefined)

    render(
      <NextIntlClientProvider locale="de" messages={{ work: deWork }} timeZone="Europe/Vienna">
        <WorkAudioPresentationStatus
          presentation={state(partialJob)}
          lineClassName="line"
        />
      </NextIntlClientProvider>
    )

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('00:12–00:18')
    expect(status).toHaveTextContent('Ein Punkt aus der Aufnahme steht auf keiner Folie')
    expect(status).toHaveTextContent('Diese Datei konnte nicht erstellt werden: PDF')
    const pptx = await screen.findByRole('button', { name: 'PPTX herunterladen' })
    expect(screen.queryByRole('button', { name: 'PDF herunterladen' })).not.toBeInTheDocument()
    fireEvent.click(pptx)
    await waitFor(() => expect(artifactMocks.download).toHaveBeenCalledWith('output-pptx', 'pptx'))
  })
})
