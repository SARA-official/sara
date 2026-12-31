import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/assets', () => ({
  assetsAPI: {},
  AssetApiError: class extends Error {},
  UploadConnectionError: class extends Error {},
  UploadSilentError: class extends Error {
    constructor(readonly silentForMs: number) {
      super('silent')
    }
  },
}))

import { UploadConnectionError, UploadSilentError } from '@/lib/api/assets'

import {
  audioFormatNames,
  chatUploadRejectionFromError,
  validateChatUploadFile,
} from './chat-upload'

describe('chat image uploads', () => {
  it.each([
    ['Registrierung.png', 'image/png'],
    ['photo.jpg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['chart.gif', 'image/gif'],
    ['screen.webp', 'image/webp'],
    ['SCREEN.PNG', ''],
    ['screen.png', 'application/octet-stream'],
  ])('allows a supported raster image %s', (name, type) => {
    expect(validateChatUploadFile(new File(['image fixture'], name, { type }))).toBeNull()
  })

  it.each([
    ['drawing.svg', 'image/svg+xml'],
    ['image.tiff', 'image/tiff'],
    ['image.png', 'image/svg+xml'],
    ['recording.mid', 'audio/midi'],
    ['recording.mp4', 'video/mp4'],
  ])('keeps unsupported media %s unavailable', (name, type) => {
    expect(validateChatUploadFile(new File(['fixture'], name, { type }))).not.toBeNull()
  })

  it('preserves document uploads', () => {
    expect(
      validateChatUploadFile(new File(['document'], 'brief.pdf', { type: 'application/pdf' }))
    ).toBeNull()
  })

  it('allows a recording SARA can transcribe and checks it against the audio limit', () => {
    const recording = new File([new Uint8Array(3 * 1024 * 1024)], 'meeting.mp3', {
      type: 'audio/mpeg',
    })
    expect(validateChatUploadFile(recording)).toBeNull()
    expect(validateChatUploadFile(recording, { maxAudioUploadMb: 300 })).toBeNull()
    expect(validateChatUploadFile(recording, { maxAudioUploadMb: 2 })).toEqual({
      messageKey: 'chat.uploads.rejected.audioTooLarge',
      params: { sizeMb: 3, limitMb: 2 },
      settingsHref: '/automations?process=audio.presentation',
    })
  })

  it('refuses a file above the chat limit before any request, with both numbers', () => {
    const big = new File([new Uint8Array(31 * 1024 * 1024)], 'gross.pdf', {
      type: 'application/pdf',
    })
    /* Without a readable policy the product ceiling of 30 MB applies. */
    expect(validateChatUploadFile(big)).toEqual({
      messageKey: 'chat.uploads.rejected.fileTooLarge',
      params: { sizeMb: 31, limitMb: 30 },
    })
    /* A lower workspace policy is used when it is known. */
    const medium = new File([new Uint8Array(3 * 1024 * 1024)], 'bild.png', { type: 'image/png' })
    expect(
      validateChatUploadFile(medium, { maxAudioUploadMb: 300, maxFileBytes: 2 * 1024 * 1024 })
    ).toEqual({
      messageKey: 'chat.uploads.rejected.fileTooLarge',
      params: { sizeMb: 3, limitMb: 2 },
    })
    expect(
      validateChatUploadFile(medium, { maxAudioUploadMb: 300, maxFileBytes: 30 * 1024 * 1024 })
    ).toBeNull()
  })

  it('never names plain mp4 as an audio format while mp4 video is refused', () => {
    const names = audioFormatNames().split(', ')
    expect(names).not.toContain('mp4')
    expect(names).not.toContain('mpeg')
    expect(names).toContain('m4a (MP4-Audio)')
    expect(names).toContain('mp3')
    expect(new Set(names).size).toBe(names.length)
  })

  it('turns a silent or broken request into a plain sentence', () => {
    const file = new File(['x'], 'a.pdf', { type: 'application/pdf' })
    expect(chatUploadRejectionFromError(new UploadSilentError(120_000), file)).toEqual({
      messageKey: 'chat.uploads.rejected.noAnswer',
      params: { minutes: 2 },
    })
    expect(chatUploadRejectionFromError(new UploadConnectionError(), file)).toEqual({
      messageKey: 'chat.uploads.rejected.connection',
    })
  })
})
