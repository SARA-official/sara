import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { getCurrentTenant } from './current-tenant'

/**
 * Workspace settings of the process "Audio → Präsentation" (Settings → Prozesse).
 * Mirrors `AudioPresentationEffectiveSettings` of
 * `apps/core/src/services/AudioPresentationSettingsService.ts`.
 */
export type AudioPresentationOutputFormat = 'pdf' | 'pptx'
export type ExistingTranscriptMode = 'ask' | 'reuse' | 'fresh'

/** Why a model costs nothing extra here. */
export type AudioPresentationModelPriceNote = 'contract_zero_rate'
/** Why Core refuses a model that is in the catalogue. */
export type AudioPresentationModelDisabledReason = 'provider_key_missing'

/** One entry of the model catalogue Core offers for the outline request. */
export interface AudioPresentationOutlineModelOption {
  /** `workspace_default` = follow the workspace's default model. */
  kind: 'workspace_default' | 'model'
  provider: string | null
  model: string | null
  /** The human label of the model registry; `null` where it has none. */
  label: string | null
  price_note: AudioPresentationModelPriceNote | null
  disabled: boolean
  disabled_reason: AudioPresentationModelDisabledReason | null
}

/** The model of the outline request, and what may be chosen for it. */
export interface AudioPresentationOutlineModel {
  /** `null` = the workspace's default model. */
  value: { provider: string; model: string } | null
  is_default: boolean
  /** The runtime profile Core resolved the choice to, when it resolved to one. */
  profile_key: string | null
  /** `null` when the model catalogue could not be read; the choice is then locked. */
  options: AudioPresentationOutlineModelOption[] | null
}

/** Why Core refuses a transcription model that is in the catalogue. */
export type AudioPresentationTranscriptionModelDisabledReason = 'no_provider_key'

/** One entry of the model catalogue Core offers for the transcription. */
export interface AudioPresentationTranscriptionModelOption {
  model: string
  /** The human label of the model registry; empty where it has none. */
  label: string
  provider: string | null
  disabled: boolean
  disabled_reason: AudioPresentationTranscriptionModelDisabledReason | null
}

/** The model of the transcription, and what may be chosen for it. */
export interface AudioPresentationTranscriptionModel {
  /** `null` = the workspace's voice model. */
  value: string | null
  is_default: boolean
  /** `null` when the model catalogue could not be read; the choice is then locked. */
  options: AudioPresentationTranscriptionModelOption[] | null
}

export interface AudioPresentationSettings {
  gotenberg_url?: { value: string; default_value: string; is_default: boolean }
  revision: number
  existing_transcript_mode: {
    value: ExistingTranscriptMode
    default_value: ExistingTranscriptMode
    is_default: boolean
  }
  max_audio_upload_mb: {
    value: number
    default_value: number
    is_default: boolean
    /** The one technical ceiling; shown, never applied silently. */
    technical_max: number
  }
  default_template: { value: string; default_value: string; is_default: boolean }
  instruction: {
    effective_text: string
    default_text: string
    is_default: boolean
    max_chars: number
  }
  outputs: {
    value: AudioPresentationOutputFormat[]
    default_value: AudioPresentationOutputFormat[]
    is_default: boolean
  }
  /**
   * Key of the runtime profile the outline model resolves to. Read-only history of the profile
   * select this page no longer has: the model select below replaced it, so a PATCH never sends it.
   */
  outline_model_profile?: { value: string | null; is_default: boolean }
  /** The model of the outline request and the catalogue it may be chosen from. */
  outline_model: AudioPresentationOutlineModel
  /**
   * Thinking level of the outline request. Optional: Core adds the field later; while the read
   * does not carry it the page renders no row for it. `options` are the levels Core offers.
   */
  outline_thinking?: {
    value: string
    default_value?: string
    is_default?: boolean
    options?: string[]
  }
  /**
   * Model of the transcription and the catalogue it may be chosen from. Optional: Core adds the
   * field in the same change; while the read does not carry it the page renders no row for it.
   */
  transcription_model?: AudioPresentationTranscriptionModel
  editor_location: string
}

/** A PATCH changes only the fields it names; `null` puts a field back to its default. */
export interface AudioPresentationSettingsPatch {
  gotenberg_url?: string | null
  existing_transcript_mode?: ExistingTranscriptMode | null
  max_audio_upload_mb?: number | null
  default_template?: string | null
  instruction?: string | null
  outputs?: AudioPresentationOutputFormat[] | null
  /** `{ provider, model }` of the chosen model; `null` = back to the workspace's default model. */
  outline_model?: { provider: string; model: string } | null
  outline_thinking?: string | null
  /** Model of the transcription; `null` = back to the workspace's voice model. */
  transcription_model?: string | null
}

export const AUDIO_PRESENTATION_SETTINGS_LOCATION = '/automations?process=audio.presentation'

export class AudioPresentationSettingsApiError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'AudioPresentationSettingsApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}))
    const message =
      typeof payload?.error === 'string'
        ? payload.error
        : (payload?.error?.message ?? payload?.message ?? response.statusText)
    const code =
      typeof payload?.code === 'string'
        ? payload.code
        : (payload?.error?.code ?? 'AUDIO_PRESENTATION_SETTINGS_FAILED')
    throw new AudioPresentationSettingsApiError(message, code, response.status)
  }
  return response.json() as Promise<T>
}

export const audioPresentationSettingsApi = {
  /** Readable by every signed-in member (the upload UI shows the limit). */
  get(): Promise<AudioPresentationSettings> {
    return request('/api/settings/audio-presentation')
  },
  /** Admins only. 409 `AUDIO_PRESENTATION_SETTINGS_REVISION_CONFLICT` when someone else saved first. */
  update(
    expectedRevision: number,
    patch: AudioPresentationSettingsPatch
  ): Promise<AudioPresentationSettings> {
    return request('/api/settings/audio-presentation', {
      method: 'PATCH',
      body: JSON.stringify({ expected_revision: expectedRevision, ...patch }),
    })
  },
}

export function isAudioPresentationRevisionConflict(error: unknown): boolean {
  return (
    error instanceof AudioPresentationSettingsApiError &&
    error.code === 'AUDIO_PRESENTATION_SETTINGS_REVISION_CONFLICT'
  )
}

/**
 * Whether the signed-in person may change workspace settings — and therefore open
 * Settings → Prozesse at all: `/automations` and its catalogue are readable only with the
 * workspace settings capability, which members do not have. Surfaces outside that page use this to
 * decide whether a link to `AUDIO_PRESENTATION_SETTINGS_LOCATION` leads somewhere; for a member
 * they show the sentence without the link. Same rule as `isWorkspaceAdminTenant`
 * (`components/settings/settings-route-policy.ts`). Unknown (request failed) answers `false`.
 */
export async function canAdministerAudioPresentation(): Promise<boolean> {
  const tenant = await getCurrentTenant()
  return Boolean(tenant && (tenant.role === 'admin' || tenant.is_platform_admin === true))
}
