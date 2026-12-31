import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'

const api = vi.hoisted(() => ({
  listForConversation: vi.fn(),
  cancel: vi.fn(),
  start: vi.fn(),
  templateChoicesEnabled: vi.fn(),
}))

const messages = {
  chat: JSON.parse(readFileSync(resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')),
  work: JSON.parse(readFileSync(resolve(process.cwd(), 'messages/de/work.json'), 'utf8')),
}

vi.mock('@/lib/api/audio-presentations', () => ({
  audioPresentationsApi: api,
  isAudioPresentationJobFinished: (job: { status: string }) =>
    ['done', 'partial', 'failed', 'cancelled'].includes(job.status),
}))
vi.mock('@/features/work/work-audio-presentation', () => ({
  useAudioPresentationTemplateChoices: (enabled: boolean) => {
    api.templateChoicesEnabled(enabled)
    return null
  },
}))

vi.mock('@/lib/chat-upload', () => ({}))

import type { AudioPresentationJob } from '@/lib/api/audio-presentations'

import { readMessageFiles } from '../chat-read-model'
import { selectAudioPresentationJobs, useAudioPresentationJobs } from '../audio-presentation-jobs'
import { fileBytesSent } from '../use-chat-uploads'
import { formatClockRange, formatClockTime, formatFileSize } from '@/lib/file-size'

function job(partial: Partial<AudioPresentationJob>): AudioPresentationJob {
  return {
    job_id: 'job-1',
    asset_id: 'asset-1',
    status: 'transcribing',
    progress: { segments_done: 0, segments_total: 0, percent: null },
    created_at: '2026-10-09T10:00:00.000Z',
    started_at: null,
    finished_at: null,
    updated_at: '2026-10-09T10:00:00.000Z',
    origin: { kind: 'chat' },
    recording: { name: 'meeting.mp3', is_work_capture: false },
    title: null,
    template: { key: 'business', version: 1, pin: 'business@1' },
    outputs: ['pdf', 'pptx'],
    artifact_id: null,
    artifact: null,
    transcript_asset_id: null,
    transcript: null,
    missing_ranges: [],
    hold: null,
    waiting_for_slot: false,
    warnings: [],
    error: null,
    ...partial,
  }
}

describe('selectAudioPresentationJobs', () => {
  it('keeps earlier failed attempts visible while the newest job owns current state', () => {
    const older = job({ job_id: 'old', status: 'failed', created_at: '2026-10-09T09:00:00.000Z' })
    const running = job({ job_id: 'new', status: 'outlining' })
    expect(
      selectAudioPresentationJobs([[older, running]]).visibleJobs.map((j) => j.job_id)
    ).toEqual(['old', 'new'])

    const done = job({
      job_id: 'new',
      status: 'done',
      artifact: { artifact_ref: 'art_1', revision_ref: 'rev_1', operation_ref: null },
    })
    const selection = selectAudioPresentationJobs([[older, done]])
    expect(selection.visibleJobs.map((j) => j.job_id)).toEqual(['old'])
    expect(selection.latestJobByAssetId.get('asset-1')?.job_id).toBe('new')
    expect(selection.jobByRevisionRef.get('rev_1')?.job_id).toBe('new')
  })

  it('keeps a partial, failed or cancelled newest job visible', () => {
    for (const status of ['partial', 'failed', 'cancelled'] as const) {
      expect(selectAudioPresentationJobs([[job({ status })]]).visibleJobs).toHaveLength(1)
    }
  })

  it('has nothing to show for a recording without a job', () => {
    expect(selectAudioPresentationJobs([[], []]).visibleJobs).toEqual([])
  })

  it('keeps pasted-text jobs distinct and makes document jobs available by their real asset id', () => {
    const firstText = job({ job_id: 'text-1', asset_id: null, source_kind: 'text' })
    const secondText = job({ job_id: 'text-2', asset_id: null, source_kind: 'text' })
    const document = job({
      job_id: 'document-1',
      asset_id: 'document-asset',
      source_kind: 'document',
      status: 'done',
      artifact: { artifact_ref: 'art_document', revision_ref: 'rev_document', operation_ref: null },
    })
    const selection = selectAudioPresentationJobs([[firstText, secondText, document]])

    expect(selection.visibleJobs.map((item) => item.job_id)).toEqual(['text-1', 'text-2'])
    expect(selection.jobs.map((item) => item.job_id)).toEqual(['text-1', 'text-2', 'document-1'])
    expect(selection.latestJobByAssetId.get('document-asset')?.job_id).toBe('document-1')
    expect(selection.jobByRevisionRef.get('rev_document')?.job_id).toBe('document-1')
  })
})

describe('conversation presentation jobs', () => {
  it('loads text and completed document jobs without attachment assets and exposes job-id cancellation', async () => {
    const textJob = job({
      job_id: 'pasted-text-job',
      asset_id: null,
      source_kind: 'text',
      status: 'outlining',
      origin: { kind: 'chat', conversation_id: 'thread-1' },
    })
    const doneDocument = job({
      job_id: 'document-job',
      asset_id: 'document-asset',
      source_kind: 'document',
      status: 'done',
      artifact: { artifact_ref: 'art_document', revision_ref: 'rev_document', operation_ref: null },
      origin: { kind: 'chat', conversation_id: 'thread-1' },
    })
    api.listForConversation.mockResolvedValue({ jobs: [textJob, doneDocument] })
    api.cancel.mockResolvedValue({ ...textJob, status: 'cancelled' })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(
        NextIntlClientProvider,
        { locale: 'de', messages, timeZone: 'Europe/Vienna' },
        createElement(QueryClientProvider, { client: queryClient }, children)
      )
    const { result, unmount } = renderHook(
      () =>
        useAudioPresentationJobs({
          threadId: 'thread-1',
          tenantScopeId: 'tenant-1',
          assetIds: [],
          refreshKey: 'initial',
        }),
      { wrapper }
    )

    await waitFor(() => expect(result.current.jobs).toHaveLength(2))
    expect(api.listForConversation).toHaveBeenCalledWith('thread-1')
    expect(result.current.visibleJobs.map((item) => item.job_id)).toEqual(['pasted-text-job'])
    expect(result.current.latestJobByAssetId.has('document-asset')).toBe(true)
    expect(result.current.jobByRevisionRef.get('rev_document')?.job_id).toBe('document-job')
    expect(api.templateChoicesEnabled).toHaveBeenCalledWith(true)
    act(() => result.current.cancel('pasted-text-job'))
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith('pasted-text-job'))
    unmount()
    queryClient.clear()
  })

  it('localizes known start and cancel refusals while preserving an unknown server reason', async () => {
    api.listForConversation.mockResolvedValue({ jobs: [] })
    api.start.mockRejectedValueOnce(
      Object.assign(new Error('AI use is disabled for this recording.'), {
        code: 'ASSET_AI_USAGE_DISABLED',
      })
    )
    api.cancel.mockRejectedValueOnce(
      Object.assign(new Error('This presentation job was not found.'), { code: 'JOB_NOT_FOUND' })
    )
    api.start.mockRejectedValueOnce(new Error('The template registry is unavailable.'))

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(
        NextIntlClientProvider,
        { locale: 'de', messages, timeZone: 'Europe/Vienna' },
        createElement(QueryClientProvider, { client: queryClient }, children)
      )
    const { result, unmount } = renderHook(
      () =>
        useAudioPresentationJobs({
          threadId: 'thread-1',
          tenantScopeId: 'tenant-1',
          assetIds: ['asset-1'],
          refreshKey: 'initial',
        }),
      { wrapper }
    )

    act(() => result.current.start('asset-1'))
    await waitFor(() =>
      expect(result.current.actionError?.message).toBe(
        'Die KI-Nutzung ist für diese Aufnahme deaktiviert.'
      )
    )

    act(() => result.current.cancel('missing-job'))
    await waitFor(() =>
      expect(result.current.actionError?.message).toBe('Diese Präsentation ist nicht mehr verfügbar.')
    )

    act(() => result.current.start('asset-1'))
    await waitFor(() =>
      expect(result.current.actionError?.message).toBe('The template registry is unavailable.')
    )

    unmount()
    queryClient.clear()
  })
})

describe('recording times and sizes', () => {
  it('writes a missing stretch as mm:ss–mm:ss and switches to hours from one hour on', () => {
    expect(formatClockRange(600, 1200)).toBe('10:00–20:00')
    expect(formatClockTime(3725)).toBe('1:02:05')
    expect(formatClockTime(0)).toBe('00:00')
  })

  it('has no size for an unknown size instead of a zero', () => {
    expect(formatFileSize('de', null)).toBeNull()
  })

  it('writes sizes the way the Files page does, in the locale, never breaking before the unit', () => {
    expect(formatFileSize('de', 418)).toBe('418\u00a0B')
    expect(formatFileSize('de', 1536)).toBe('1,5\u00a0KB')
    expect(formatFileSize('en', 1536)).toBe('1.5\u00a0KB')
    expect(formatFileSize('de', 450 * 1024)).toBe('450\u00a0KB')
    expect(formatFileSize('de', 24 * 1024 * 1024)).toBe('24\u00a0MB')
    expect(formatFileSize('de', 3 * 1024 * 1024 * 1024)).toBe('3,0\u00a0GB')
  })

  it('never reports more sent bytes than the file has', () => {
    /* The request is larger than the file: 1400 request bytes for a 418-byte file. */
    expect(fileBytesSent({ loadedBytes: 1400, totalBytes: 1400 }, 418)).toBe(418)
    expect(fileBytesSent({ loadedBytes: 700, totalBytes: 1400 }, 418)).toBe(209)
    expect(fileBytesSent({ loadedBytes: 5000, totalBytes: 1400 }, 418)).toBe(418)
    expect(fileBytesSent({ loadedBytes: 0, totalBytes: 0 }, 418)).toBe(0)
  })
})

describe('readMessageFiles', () => {
  const assetId = '1a2b3c4d-1111-4222-8333-444455556666'

  it('maps asset attachments and drops everything else', () => {
    expect(
      readMessageFiles({
        attachments: [
          { id: 'a', type: 'run', ref_id: 'run-1' },
          {
            id: 'b',
            type: 'asset',
            ref_id: assetId,
            asset_id: assetId,
            filename: 'meeting.mp3',
            mime: 'audio/mpeg',
            size_bytes: 1234,
          },
          { id: 'c', type: 'asset', ref_id: 'not-a-uuid', filename: 'x.pdf' },
        ],
      })
    ).toEqual([{
      attachmentId: 'b', messageId: null, threadId: null, readiness: null,
      assetId, filename: 'meeting.mp3', mime: 'audio/mpeg', sizeBytes: 1234,
    }])
  })

  it('answers an empty list for a row without attachments', () => {
    expect(readMessageFiles({})).toEqual([])
  })
})
