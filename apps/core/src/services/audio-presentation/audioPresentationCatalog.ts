import type { AudioPresentationEffectiveSettings } from '../AudioPresentationSettingsService'
import {
  AUDIO_PRESENTATION_MAX_ATTEMPTS,
  AUDIO_PRESENTATION_MAX_PARALLEL_JOBS_PER_WORKER,
  AUDIO_PRESENTATION_STALLED_AFTER_MINUTES,
} from './AudioPresentationService'
// Constants only: this file is loaded by the process catalogue and must not pull the provider
// transport in with them.
import {
  AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
} from './audioPresentationConstants'

/**
 * "Audio → Präsentation" on Settings → Prozesse: the static facts of the process and the overlay
 * of its stored settings, so the page shows what is in force and where each value is changed.
 * The German and English name and purpose are the page's own texts
 * (`items.audio_presentation` in the settings messages of `apps/web`, German and English).
 */
export const AUDIO_PRESENTATION_PROCESS_ID = 'audio.presentation'
export const AUDIO_PRESENTATION_SETTINGS_PATH = '/api/settings/audio-presentation'
export const AUDIO_PRESENTATION_SETTINGS_DOCUMENT = 'audio_presentation'

export const AUDIO_PRESENTATION_PROCESS_DEFINITION = {
  id: AUDIO_PRESENTATION_PROCESS_ID,
  label: 'Audio → Präsentation',
  purpose:
    'Turns an audio recording into a presentation: transcribes it, structures it into slides with the chosen template and creates PPTX and PDF (downloaded from the presentation card); the transcript is stored in the DAM. Started from Chat, Work and Tasks; runs in the background.',
  defined_in: 'apps/core/src/services/audio-presentation/AudioPresentationService.ts',
  trigger: { kind: 'manual' as const, detail: 'chat_tool_work_capture_action_task_action' },
  // Rides the render lane and its queue; see audioPresentationRuntime.ts.
  executor: { kind: 'worker' as const, queue: 'artifact.render' },
  /** The outline model: the default model of the workspace unless a profile is named. */
  workload: 'global.default',
  sources: ['asset'],
  writes: 'direct' as const,
}

export interface AudioPresentationCatalogConfiguration {
  revision: number
  editor_location: string
  write: { method: 'PATCH'; path: string; document: string }
  default_template: AudioPresentationEffectiveSettings['default_template']
  outputs: AudioPresentationEffectiveSettings['outputs']
  outline_model_profile: AudioPresentationEffectiveSettings['outline_model_profile']
  outline_thinking: AudioPresentationEffectiveSettings['outline_thinking']
  max_audio_upload_mb: AudioPresentationEffectiveSettings['max_audio_upload_mb']
  /** The model that turns the recording into text (Settings → AI, voice input). */
  transcription: {
    ready: boolean | null
    provider: string | null
    model: string | null
    fallback_model: string | null
  }
  /** The deck files: artifact outputs, downloaded from the card; not listed in the DAM. */
  deck_files: string[]
  /** Files a run leaves in the DAM next to the recording (private to the owner for a Work capture). */
  dam_files: string[]
  reachable_from: string[]
  limits: {
    stalled_after_minutes: number
    max_attempts: number
    max_parallel_jobs_per_worker: number
    /** Deadline of one outline request in milliseconds. */
    outline_request_timeout_ms: number
  }
}

export interface AudioPresentationVoiceStatus {
  ready: boolean
  provider: string | null
  model: string | null
  fallback_model: string | null
}

/** What the stored settings add to the catalogue entry; `null` settings = could not be read. */
export function audioPresentationCatalogOverlay(
  settings: AudioPresentationEffectiveSettings | null,
  voice: AudioPresentationVoiceStatus | null
): {
  instruction: {
    source: 'stored_setting'
    adjust: {
      mode: 'control'
      write: { method: 'PATCH'; path: string; document: string }
    }
    effective_text: string
    is_default: boolean
    editor_location: string
  } | null
  audio_presentation: AudioPresentationCatalogConfiguration | null
} {
  if (!settings) return { instruction: null, audio_presentation: null }
  const write = {
    method: 'PATCH' as const,
    path: AUDIO_PRESENTATION_SETTINGS_PATH,
    document: AUDIO_PRESENTATION_SETTINGS_DOCUMENT,
  }
  return {
    instruction: {
      source: 'stored_setting',
      adjust: { mode: 'control', write },
      effective_text: settings.instruction.effective_text,
      is_default: settings.instruction.is_default,
      editor_location: settings.editor_location,
    },
    audio_presentation: {
      revision: settings.revision,
      editor_location: settings.editor_location,
      write,
      default_template: settings.default_template,
      outputs: settings.outputs,
      outline_model_profile: settings.outline_model_profile,
      outline_thinking: settings.outline_thinking,
      max_audio_upload_mb: settings.max_audio_upload_mb,
      transcription: {
        ready: voice?.ready ?? null,
        provider: voice?.provider ?? null,
        model: voice?.model ?? null,
        fallback_model: voice?.fallback_model ?? null,
      },
      deck_files: [...settings.outputs.value],
      dam_files: ['transcript', 'transcript_segments'],
      reachable_from: ['chat', 'work', 'tasks'],
      limits: {
        stalled_after_minutes: AUDIO_PRESENTATION_STALLED_AFTER_MINUTES,
        max_attempts: AUDIO_PRESENTATION_MAX_ATTEMPTS,
        max_parallel_jobs_per_worker: AUDIO_PRESENTATION_MAX_PARALLEL_JOBS_PER_WORKER,
        outline_request_timeout_ms: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
      },
    },
  }
}
