import { describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: () => ({}) }))

import { isStoredChatAudio, projectChatUploadAvailability } from './ChatUploadService'
import {
  DEFAULT_UPLOAD_RESOURCE_QUOTAS,
  chatActiveDraftBytesMaximum,
} from './UploadResourceLifecycleService'

const MiB = 1024 * 1024

describe('audio in chat uploads', () => {
  it('treats a stored recording SARA can transcribe as ready without text', () => {
    const stored = { versionStatus: 'ready', noAiUsage: false }
    expect(isStoredChatAudio({ mime: 'audio/mpeg', ...stored })).toBe(true)
    expect(isStoredChatAudio({ mime: 'audio/mp4; codecs=mp4a', ...stored })).toBe(true)
    expect(isStoredChatAudio({ mime: 'audio/midi', ...stored })).toBe(false)
    expect(isStoredChatAudio({ mime: 'video/mp4', ...stored })).toBe(false)
    expect(isStoredChatAudio({ mime: 'audio/mpeg', versionStatus: 'ready', noAiUsage: true })).toBe(
      false
    )
    expect(isStoredChatAudio({ mime: 'audio/mpeg', ...stored, versionDeletedAt: new Date() })).toBe(
      false
    )
  })

  it('projects a recording as a ready draft and keeps a file without any path failed', () => {
    const none = {
      hasText: false,
      coverageStatus: null,
      hasRunning: false,
      hasPending: false,
      extractionRunnable: true,
      visionImageReady: false,
    }
    expect(projectChatUploadAvailability({ ...none, audioReady: true })).toEqual({
      readiness: 'ready',
      status: 'ready',
    })
    expect(projectChatUploadAvailability(none)).toEqual({ readiness: 'failed', status: 'failed' })
  })

  it('derives the waiting allowance from the audio limit and never goes below the general one', () => {
    expect(chatActiveDraftBytesMaximum(300 * MiB)).toBe(
      DEFAULT_UPLOAD_RESOURCE_QUOTAS.activeDraftBytes
    )
    expect(chatActiveDraftBytesMaximum(1024 * MiB)).toBe(2048 * MiB)
    expect(chatActiveDraftBytesMaximum(5120 * MiB)).toBe(10240 * MiB)
  })
})
