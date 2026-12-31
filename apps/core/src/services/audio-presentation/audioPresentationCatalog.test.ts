import { describe, expect, it } from 'vitest'
import type { AudioPresentationEffectiveSettings } from '../AudioPresentationSettingsService'
import {
  AUDIO_PRESENTATION_PROCESS_DEFINITION,
  audioPresentationCatalogOverlay,
} from './audioPresentationCatalog'

const settings: AudioPresentationEffectiveSettings = {
  revision: 4,
  max_audio_upload_mb: { value: 500, default_value: 300, is_default: false, technical_max: 5120 },
  default_template: { value: 'minutes', default_value: 'business', is_default: false },
  instruction: {
    effective_text: 'Nur Beschlüsse.',
    default_text: 'default',
    is_default: false,
    max_chars: 12_000,
  },
  outputs: { value: ['pptx'], default_value: ['pdf', 'pptx'], is_default: false },
  outline_model_profile: { value: 'default.fast_chat', is_default: false },
  outline_model: {
    value: { provider: 'qwen', model: 'qwen3.8-max' },
    is_default: false,
    profile_key: 'default.fast_chat',
    options: null,
  },
  transcription_model: { value: 'gemini-3.5-flash', is_default: false, options: null },
  existing_transcript_mode: { value: 'ask', default_value: 'ask', is_default: true },
  outline_thinking: {
    value: 'low',
    default_value: 'off',
    is_default: false,
    options: ['off', 'provider_default', 'low', 'medium', 'high'],
    model: { provider: 'qwen', model: 'qwen3.8-flash' },
  },
  editor_location: '/automations?process=audio.presentation',
}

describe('Audio → Präsentation in the process catalogue', () => {
  it('names the process, what it reads, who runs it and which model writes the slides', () => {
    expect(AUDIO_PRESENTATION_PROCESS_DEFINITION).toMatchObject({
      id: 'audio.presentation',
      label: 'Audio → Präsentation',
      trigger: { kind: 'manual' },
      executor: { kind: 'worker', queue: 'artifact.render' },
      workload: 'global.default',
      sources: ['asset'],
      writes: 'direct',
    })
    expect(AUDIO_PRESENTATION_PROCESS_DEFINITION.purpose).toMatch(/creates PPTX and PDF/)
    expect(AUDIO_PRESENTATION_PROCESS_DEFINITION.purpose).toMatch(/transcript is stored in the DAM/)
  })

  it('overlays the effective settings and where they are changed', () => {
    const overlay = audioPresentationCatalogOverlay(settings, {
      ready: true,
      provider: 'google',
      model: 'voice-model',
      fallback_model: 'voice-fallback',
    })
    expect(overlay.instruction).toEqual({
      source: 'stored_setting',
      adjust: {
        mode: 'control',
        write: {
          method: 'PATCH',
          path: '/api/settings/audio-presentation',
          document: 'audio_presentation',
        },
      },
      effective_text: 'Nur Beschlüsse.',
      is_default: false,
      editor_location: '/automations?process=audio.presentation',
    })
    expect(overlay.audio_presentation).toMatchObject({
      revision: 4,
      default_template: { value: 'minutes', is_default: false },
      outputs: { value: ['pptx'] },
      outline_model_profile: { value: 'default.fast_chat' },
      // The select on the process page: value, default and the choices of the outline model.
      outline_thinking: {
        value: 'low',
        default_value: 'off',
        options: ['off', 'provider_default', 'low', 'medium', 'high'],
        model: { provider: 'qwen', model: 'qwen3.8-flash' },
      },
      max_audio_upload_mb: { value: 500, technical_max: 5120 },
      transcription: {
        ready: true,
        provider: 'google',
        model: 'voice-model',
        fallback_model: 'voice-fallback',
      },
      // Only the deck files this workspace asked for; the transcript files are DAM files.
      deck_files: ['pptx'],
      dam_files: ['transcript', 'transcript_segments'],
      reachable_from: ['chat', 'work', 'tasks'],
      limits: {
        stalled_after_minutes: 15,
        max_attempts: 3,
        max_parallel_jobs_per_worker: 2,
        outline_request_timeout_ms: 600_000,
      },
    })
  })

  it('reports unknown instead of inventing values when a source cannot be read', () => {
    expect(audioPresentationCatalogOverlay(null, null)).toEqual({
      instruction: null,
      audio_presentation: null,
    })
    expect(audioPresentationCatalogOverlay(settings, null).audio_presentation!.transcription).toEqual({
      ready: null,
      provider: null,
      model: null,
      fallback_model: null,
    })
  })
})
