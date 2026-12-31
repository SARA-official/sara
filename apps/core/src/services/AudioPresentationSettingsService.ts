import { NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL, normalizeGotenbergUrl } from '../artifacts/render/nativePresentationPdf'
import { AUDIO_UPLOAD_DEFAULT_MAX_MB, AUDIO_UPLOAD_TECHNICAL_MAX_MB } from '@sara/contracts'
// Static on purpose: the voice model registry is a dependency-free constant list, so reading it
// here costs nothing on the upload path (the DATABASE lookups stay behind `storedReferences`).
import {
  getVoiceInputModelCapability,
  isVoiceInputCompareCandidate,
  VOICE_INPUT_MODEL_CAPABILITIES,
  VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES,
} from '../ai-runtime/capabilities/voiceInputModelRegistry'
import {
  TenantSettingMutationError,
  TenantSettingsService,
  tenantSettingsService,
} from './TenantSettingsService'

/**
 * Workspace settings of the process "Audio → Präsentation" (Settings → Prozesse). One tenant
 * setting document: the audio upload limit, the template a new deck uses when none is named, the
 * instruction every outline request carries, the output formats, and the model profile of the
 * outline request. A PATCH changes only the fields it names; unknown stored fields are kept.
 */
export const AUDIO_PRESENTATION_SETTING_KEY = 'audio_presentation'
export const AUDIO_PRESENTATION_SETTINGS_LOCATION = '/automations?process=audio.presentation'

/** The built-in template every workspace has (`artifacts/templates/presentationTemplate.ts`). */
export const AUDIO_PRESENTATION_DEFAULT_TEMPLATE = 'business'

/**
 * The instruction every outline request carries while the workspace has not written its own. It
 * is returned by the settings read (`instruction.default_text`) so the page shows it; nothing
 * about how SARA turns a recording into slides is hidden in code.
 */
export const AUDIO_PRESENTATION_DEFAULT_INSTRUCTION = [
  'Create the presentation only from what was said in the recording. Do not add facts, names, numbers or decisions that are not in the transcript, and never claim that something was not said or not decided.',
  'Write the slides in the language of the recording, unless another language is requested.',
  'Keep the slides short: a clear title and the key points.',
  'State decisions, risks with their numbers, open questions and next steps (who does what by when) completely, with names, dates and numbers exactly as the recording gives them.',
  'Every slide is based on verbatim passages of the recording: these passages appear with their time mark as "source" in the speaker notes and are checked automatically against the transcript. Further details also belong in the speaker notes.',
].join(' ')

/** Longest instruction a workspace can store; named in the validation error. */
export const AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS = 12_000

/**
 * Thinking of the outline request: `off`, `provider_default` (what the model does when nothing
 * is said) or a level the model's capability record offers (`low`, `medium`, `high`, `max`).
 * Off by default: the outline is a structured extraction, and thinking made it time out.
 */
export const AUDIO_PRESENTATION_THINKING_CHOICES = [
  'off',
  'provider_default',
  'low',
  'medium',
  'high',
  'max',
] as const
export type AudioPresentationThinkingChoice = (typeof AUDIO_PRESENTATION_THINKING_CHOICES)[number]
export const AUDIO_PRESENTATION_DEFAULT_THINKING: AudioPresentationThinkingChoice = 'off'

export const AUDIO_PRESENTATION_OUTPUT_FORMATS = ['pdf', 'pptx'] as const
export type AudioPresentationOutputFormat = (typeof AUDIO_PRESENTATION_OUTPUT_FORMATS)[number]

/**
 * One entry of the transcription-model select on the process page. A model whose provider this
 * workspace has no active key for is listed DISABLED with a stable reason and never hidden; the
 * web turns `disabled_reason` into one plain sentence. `label` is the voice registry's own label.
 */
export interface AudioPresentationTranscriptionModelOption {
  model: string
  label: string
  provider: string | null
  disabled: boolean
  disabled_reason: 'no_provider_key' | null
}

/**
 * The voice models this process can be told to transcribe with: the voice registry's models that
 * can take a STORED recording (the registry's own `isVoiceInputCompareCandidate` answer — a
 * streaming-only model cannot transcribe a file and would fail on every run, so it is not offered).
 */
export const AUDIO_PRESENTATION_TRANSCRIPTION_MODELS = VOICE_INPUT_MODEL_CAPABILITIES.filter(
  isVoiceInputCompareCandidate
)
export const AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS =
  AUDIO_PRESENTATION_TRANSCRIPTION_MODELS.map((entry) => entry.model)

/**
 * One entry of the model select on the process page. `kind: 'workspace_default'` is the "use the
 * workspace's default model" entry (the chat binding), `kind: 'model'` names a model of the
 * catalogue. A model this workspace cannot call is listed DISABLED with a stable reason and never
 * hidden: the person sees what exists and why it is not available. Labels and reasons are translated
 * by the web from `label` / `disabled_reason`; only `label` of a model comes from the catalogue.
 */
export interface AudioPresentationOutlineModelOption {
  kind: 'workspace_default' | 'model'
  provider: string | null
  model: string | null
  /** The catalogue's human label for a model; `null` for the workspace-default entry. */
  label: string | null
  /** Plan/price note from the price catalogue; `null` when it has none to state. */
  price_note: string | null
  disabled: boolean
  /** Stable reason code the web turns into one plain sentence; `null` when the entry is usable. */
  disabled_reason: 'provider_key_missing' | null
}

/** The model this process calls, as the page shows it: the chosen one and what can be chosen. */
export interface AudioPresentationOutlineModel {
  /** `null` = the workspace's default model (the chat binding). */
  value: { provider: string; model: string } | null
  is_default: boolean
  /** Key of the runtime profile the stored reference names; `null` for the default. */
  profile_key: string | null
  /** `null` when the catalogue could not be read; the page then says so instead of showing an empty list. */
  options: AudioPresentationOutlineModelOption[] | null
}

interface StoredAudioPresentationSettings {
  gotenberg_url?: string
  max_audio_upload_mb?: number
  default_template?: string
  instruction?: string
  outputs?: string[]
  outline_model_profile?: string
  outline_thinking?: string
  /** Id of a voice registry model; absent = the workspace's voice input model. */
  transcription_model?: string
  existing_transcript_mode?: 'ask' | 'reuse' | 'fresh'
}

export type ExistingTranscriptMode = 'ask' | 'reuse' | 'fresh'

export interface AudioPresentationEffectiveSettings {
  gotenberg_url?: { value: string; default_value: string; is_default: boolean }
  revision: number
  max_audio_upload_mb: {
    value: number
    default_value: number
    is_default: boolean
    /** The one technical ceiling (see `AUDIO_UPLOAD_TECHNICAL_MAX_MB`); shown, never applied silently. */
    technical_max: number
  }
  /** Template key a new deck uses when the request names none. */
  default_template: { value: string; default_value: string; is_default: boolean }
  /** Free text appended to every outline request, after the template's own outline instruction. */
  instruction: {
    effective_text: string
    default_text: string
    is_default: boolean
    max_chars: number
  }
  /** Output files of a deck. Both by default; at least one. */
  outputs: {
    value: AudioPresentationOutputFormat[]
    default_value: AudioPresentationOutputFormat[]
    is_default: boolean
  }
  /**
   * Key of the runtime profile (Settings → AI) the outline request uses. `null` = the
   * workspace's default chat/work model. This is the STORED reference; `outline_model` is what the
   * process page reads and writes.
   */
  outline_model_profile: { value: string | null; is_default: boolean }
  /** The model of the outline request and the models this workspace could choose instead. */
  outline_model: AudioPresentationOutlineModel
  /**
   * Thinking of the outline request. `options` are the choices the outline model of this
   * workspace offers (from its capability record), for the select; `null` when that model could
   * not be read, an empty list when it has no thinking control. A stored value the model does
   * not offer is applied as `off`.
   */
  outline_thinking: {
    value: AudioPresentationThinkingChoice
    default_value: AudioPresentationThinkingChoice
    is_default: boolean
    options: AudioPresentationThinkingChoice[] | null
    model: { provider: string; model: string } | null
  }
  /**
   * The model THIS PROCESS transcribes a recording with. `null` = the workspace's voice input
   * model (Settings → AI), which is what every other transcription caller uses. `options` are the
   * voice registry's models that can take a stored recording, each one listed even where this
   * workspace has no key for its provider; `null` when the registry could not be read, so the page
   * says that instead of showing an empty list. A stored id the registry no longer knows is
   * reported as the default, exactly like a stored thinking choice a model does not offer.
   */
  transcription_model: {
    value: string | null
    is_default: boolean
    options: AudioPresentationTranscriptionModelOption[] | null
  }
  /** What this process does when it finds a complete transcript for the same recording. */
  existing_transcript_mode: {
    value: ExistingTranscriptMode
    default_value: ExistingTranscriptMode
    is_default: boolean
  }
  editor_location: typeof AUDIO_PRESENTATION_SETTINGS_LOCATION
}

export interface AudioPresentationSettingsPatch {
  gotenberg_url?: string | null
  max_audio_upload_mb?: number | null
  default_template?: string | null
  instruction?: string | null
  outputs?: string[] | null
  /** The model this process calls; `null` puts it back on the workspace's default model. */
  outline_model?: { provider: string; model: string } | null
  outline_model_profile?: string | null
  outline_thinking?: string | null
  /**
   * Id of a voice registry model this process transcribes with; `null` puts it back on the
   * workspace's voice input model. A plain string, not an object.
   */
  transcription_model?: string | null
  existing_transcript_mode?: ExistingTranscriptMode | null
}

/**
 * Checks a PATCH cannot do from the document alone: that the template exists and that the profile
 * can be used. Both answer `null` when the value is fine, otherwise the sentence for the person.
 */
export interface AudioPresentationSettingsReferences {
  templateProblem(tenantId: string, key: string): Promise<string | null>
  profileProblem(tenantId: string, profileId: string): Promise<string | null>
  /** The outline model of the workspace (or of the named profile) and the choices it offers. */
  thinkingOptions?(
    tenantId: string,
    profileKey: string | null
  ): Promise<{ provider: string; model: string; options: AudioPresentationThinkingChoice[] }>
  /** The model the stored reference points at, and the models this workspace could choose. */
  outlineModel?(
    tenantId: string,
    profileKey: string | null
  ): Promise<{
    value: { provider: string; model: string } | null
    options: AudioPresentationOutlineModelOption[]
  }>
  /**
   * The voice models this process could transcribe with, each with the registry's own label and
   * with `disabled` telling whether this workspace has an active key for that model's provider.
   */
  transcriptionModels?(
    tenantId: string
  ): Promise<AudioPresentationTranscriptionModelOption[]>
  /**
   * Points the process's OWN runtime profile at a chosen model and returns the key to store. It
   * writes a profile, never a binding, so the chat's model does not move.
   */
  ensureOutlineModelProfile?(input: {
    tenantId: string
    provider: string
    model: string
    actorUserId: string
    requestId: string
  }): Promise<string>
}

export class AudioPresentationSettingsError extends Error {
  constructor(
    message: string,
    readonly code: 'VALIDATION_ERROR'
  ) {
    super(message)
    this.name = 'AudioPresentationSettingsError'
  }
}

/** What a refused audio upload tells the person: the limit in force and where it is changed. */
export function audioUploadLimitMessage(limitMb: number): string {
  return `Audio files can be at most ${limitMb} MB in this workspace. The limit is changed under Settings → Prozesse → "Audio → Präsentation" (${AUDIO_PRESENTATION_SETTINGS_LOCATION}).`
}

export class AudioPresentationSettingsService {
  constructor(
    private readonly settings: Pick<
      TenantSettingsService,
      'getSettingRecord' | 'upsertSetting'
    > = tenantSettingsService,
    private readonly references: AudioPresentationSettingsReferences | null = null
  ) {}

  async getEffective(tenantId: string): Promise<AudioPresentationEffectiveSettings> {
    const stored = await this.readStored(tenantId)
    const offered = await this.references
      ?.thinkingOptions?.(tenantId, stored.outline_model_profile.value)
      .catch(() => null)
    const model = await this.references
      ?.outlineModel?.(tenantId, stored.outline_model_profile.value)
      .catch(() => null)
    const transcriptionModels = await this.references?.transcriptionModels?.(tenantId).catch(
      () => null
    )
    return {
      ...stored,
      outline_model: {
        value: model?.value ?? null,
        is_default: stored.outline_model_profile.value === null,
        profile_key: stored.outline_model_profile.value,
        options: model ? model.options : null,
      },
      outline_thinking: {
        ...stored.outline_thinking,
        options: offered ? offered.options : null,
        model: offered ? { provider: offered.provider, model: offered.model } : null,
      },
      transcription_model: {
        ...stored.transcription_model,
        options: transcriptionModels ?? null,
      },
    }
  }

  /** The document alone: no lookup of the outline model (the upload path reads this). */
  private async readStored(tenantId: string): Promise<AudioPresentationEffectiveSettings> {
    const record = await this.settings.getSettingRecord<StoredAudioPresentationSettings>(
      tenantId,
      AUDIO_PRESENTATION_SETTING_KEY
    )
    const value = record?.value ?? {}
    const thinking = this.validThinking(value.outline_thinking)
    const limit = this.validLimit(value.max_audio_upload_mb)
    const template = this.validText(value.default_template, 120)
    const instruction = this.validText(value.instruction, AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS)
    const outputs = this.validOutputs(value.outputs)
    const profile = this.validText(value.outline_model_profile, 200)
    const transcriptionModel = this.validTranscriptionModel(value.transcription_model)
    const existingTranscriptMode = this.validExistingTranscriptMode(value.existing_transcript_mode)
    return {
      revision: record?.revision ?? 0,
      gotenberg_url: {
        value: normalizeGotenbergUrl(value.gotenberg_url) ?? NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL,
        default_value: NATIVE_PRESENTATION_GOTENBERG_DEFAULT_URL,
        is_default: normalizeGotenbergUrl(value.gotenberg_url) === null,
      },
      max_audio_upload_mb: {
        value: limit ?? AUDIO_UPLOAD_DEFAULT_MAX_MB,
        default_value: AUDIO_UPLOAD_DEFAULT_MAX_MB,
        is_default: limit === null,
        technical_max: AUDIO_UPLOAD_TECHNICAL_MAX_MB,
      },
      default_template: {
        value: template ?? AUDIO_PRESENTATION_DEFAULT_TEMPLATE,
        default_value: AUDIO_PRESENTATION_DEFAULT_TEMPLATE,
        is_default: template === null,
      },
      instruction: {
        effective_text: instruction ?? AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
        default_text: AUDIO_PRESENTATION_DEFAULT_INSTRUCTION,
        is_default: instruction === null,
        max_chars: AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS,
      },
      outputs: {
        value: outputs ?? [...AUDIO_PRESENTATION_OUTPUT_FORMATS],
        default_value: [...AUDIO_PRESENTATION_OUTPUT_FORMATS],
        is_default: outputs === null,
      },
      outline_model_profile: { value: profile, is_default: profile === null },
      // The document alone: which model that profile points at, and the list to choose from, are
      // lookups `getEffective` adds. The upload path reads this and must not pay for them.
      outline_model: {
        value: null,
        is_default: profile === null,
        profile_key: profile,
        options: null,
      },
      outline_thinking: {
        value: thinking ?? AUDIO_PRESENTATION_DEFAULT_THINKING,
        default_value: AUDIO_PRESENTATION_DEFAULT_THINKING,
        is_default: thinking === null,
        options: null,
        model: null,
      },
      // The document alone: the list to choose from is a lookup `getEffective` adds.
      transcription_model: {
        value: transcriptionModel,
        is_default: transcriptionModel === null,
        options: null,
      },
      existing_transcript_mode: {
        value: existingTranscriptMode ?? 'ask',
        default_value: 'ask',
        is_default: existingTranscriptMode === null,
      },
      editor_location: AUDIO_PRESENTATION_SETTINGS_LOCATION,
    }
  }

  /** The limit an audio upload is checked against right now. */
  async getMaxAudioUpload(tenantId: string): Promise<{ mb: number; bytes: number }> {
    const mb = (await this.readStored(tenantId)).max_audio_upload_mb.value
    return { mb, bytes: mb * 1024 * 1024 }
  }

  /**
   * The model this process transcribes with right now; `null` = the workspace's voice input model.
   * Cheap on purpose: the job path reads this and must not pay for the model list's key lookup.
   */
  async getTranscriptionModel(tenantId: string): Promise<string | null> {
    return (await this.readStored(tenantId)).transcription_model.value
  }

  async getGotenbergUrl(tenantId: string): Promise<string> {
    return (await this.readStored(tenantId)).gotenberg_url!.value
  }

  /** Changes only the fields that are present. `null` puts a field back to its default. */
  async update(input: {
    tenantId: string
    userId: string
    expectedRevision: number
    patch: AudioPresentationSettingsPatch
    /** The request's own id, for the profile mutation's audit row. */
    requestId?: string
  }): Promise<AudioPresentationEffectiveSettings> {
    const record = await this.settings.getSettingRecord<StoredAudioPresentationSettings>(
      input.tenantId,
      AUDIO_PRESENTATION_SETTING_KEY
    )
    const value: StoredAudioPresentationSettings = { ...(record?.value ?? {}) }
    const { patch } = input
    if (patch.gotenberg_url === null) delete value.gotenberg_url
    else if (patch.gotenberg_url !== undefined) {
      const url = normalizeGotenbergUrl(patch.gotenberg_url)
      if (!url) throw new AudioPresentationSettingsError(
        "The Gotenberg URL must be an HTTP loopback origin (127.0.0.1, localhost or [::1]), with no credentials, path, query or fragment.",
        "VALIDATION_ERROR"
      )
      value.gotenberg_url = url
    }
    if (patch.max_audio_upload_mb === null) delete value.max_audio_upload_mb
    else if (patch.max_audio_upload_mb !== undefined) {
      const limit = this.validLimit(patch.max_audio_upload_mb)
      if (limit === null) {
        throw new AudioPresentationSettingsError(
          `The audio upload limit must be a whole number of MB between 1 and ${AUDIO_UPLOAD_TECHNICAL_MAX_MB} (${AUDIO_UPLOAD_TECHNICAL_MAX_MB} MB is the largest file one storage upload request accepts).`,
          'VALIDATION_ERROR'
        )
      }
      value.max_audio_upload_mb = limit
    }
    if (patch.default_template === null) delete value.default_template
    else if (patch.default_template !== undefined) {
      const template = this.validText(patch.default_template, 120)
      if (template === null) {
        throw new AudioPresentationSettingsError(
          'The default template must be the key of a presentation template (1 to 120 characters).',
          'VALIDATION_ERROR'
        )
      }
      const problem = await this.references?.templateProblem(input.tenantId, template)
      if (problem) throw new AudioPresentationSettingsError(problem, 'VALIDATION_ERROR')
      value.default_template = template
    }
    if (patch.instruction === null) delete value.instruction
    else if (patch.instruction !== undefined) {
      const instruction = this.validText(
        patch.instruction,
        AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS
      )
      if (instruction === null) {
        throw new AudioPresentationSettingsError(
          `The instruction must be text of 1 to ${AUDIO_PRESENTATION_INSTRUCTION_MAX_CHARS} characters; send null to use the default instruction again.`,
          'VALIDATION_ERROR'
        )
      }
      value.instruction = instruction
    }
    if (patch.outputs === null) delete value.outputs
    else if (patch.outputs !== undefined) {
      const outputs = this.validOutputs(patch.outputs)
      if (outputs === null) {
        throw new AudioPresentationSettingsError(
          `The outputs must name at least one of: ${AUDIO_PRESENTATION_OUTPUT_FORMATS.join(', ')}.`,
          'VALIDATION_ERROR'
        )
      }
      value.outputs = outputs
    }
    if (patch.outline_model === null) delete value.outline_model_profile
    else if (patch.outline_model !== undefined) {
      // Choosing a MODEL, not a profile: the process's own runtime profile is pointed at it (or
      // created) and its key is what gets stored. No binding is written, so the chat keeps its model.
      const ensure = this.references?.ensureOutlineModelProfile
      if (!ensure) {
        throw new AudioPresentationSettingsError(
          'The model of this process cannot be changed here: the model catalogue is not available.',
          'VALIDATION_ERROR'
        )
      }
      let profileKey: string
      try {
        profileKey = await ensure({
          tenantId: input.tenantId,
          provider: patch.outline_model.provider,
          model: patch.outline_model.model,
          actorUserId: input.userId,
          requestId: input.requestId ?? 'audio_presentation_settings',
        })
      } catch (error) {
        throw new AudioPresentationSettingsError(
          error instanceof Error ? error.message : 'The chosen model cannot be used.',
          'VALIDATION_ERROR'
        )
      }
      const problem = await this.references?.profileProblem(input.tenantId, profileKey)
      if (problem) throw new AudioPresentationSettingsError(problem, 'VALIDATION_ERROR')
      value.outline_model_profile = profileKey
    }
    if (patch.outline_model_profile === null) delete value.outline_model_profile
    else if (patch.outline_model_profile !== undefined) {
      const profile = this.validText(patch.outline_model_profile, 200)
      if (profile === null) {
        throw new AudioPresentationSettingsError(
          'The outline model profile must be the key of a runtime profile (Settings → AI); send null to use the workspace default model.',
          'VALIDATION_ERROR'
        )
      }
      const problem = await this.references?.profileProblem(input.tenantId, profile)
      if (problem) throw new AudioPresentationSettingsError(problem, 'VALIDATION_ERROR')
      value.outline_model_profile = profile
    }
    if (patch.outline_thinking === null) delete value.outline_thinking
    else if (patch.outline_thinking !== undefined) {
      const thinking = this.validThinking(patch.outline_thinking)
      if (thinking === null) {
        throw new AudioPresentationSettingsError(
          `The outline thinking must be one of: ${AUDIO_PRESENTATION_THINKING_CHOICES.join(', ')}; send null to use the default (${AUDIO_PRESENTATION_DEFAULT_THINKING}).`,
          'VALIDATION_ERROR'
        )
      }
      const offered = await this.references
        ?.thinkingOptions?.(
          input.tenantId,
          this.validText(value.outline_model_profile, 200)
        )
        .catch(() => null)
      if (offered && thinking !== 'off' && !offered.options.includes(thinking)) {
        throw new AudioPresentationSettingsError(
          `The outline model ${offered.provider}/${offered.model} does not offer the thinking choice "${thinking}". It offers: ${offered.options.join(', ') || 'no thinking control'}.`,
          'VALIDATION_ERROR'
        )
      }
      value.outline_thinking = thinking
    }
    if (patch.transcription_model === null) delete value.transcription_model
    else if (patch.transcription_model !== undefined) {
      const model = this.validTranscriptionModel(patch.transcription_model)
      if (model === null) {
        throw new AudioPresentationSettingsError(
          `The transcription model must be one of the voice models that can transcribe a recording: ${AUDIO_PRESENTATION_TRANSCRIPTION_MODEL_IDS.join(', ')}; send null to use this workspace's voice input model.`,
          'VALIDATION_ERROR'
        )
      }
      value.transcription_model = model
    }
    if (patch.existing_transcript_mode === null) {
      delete value.existing_transcript_mode
    } else if (patch.existing_transcript_mode !== undefined) {
      const mode = this.validExistingTranscriptMode(patch.existing_transcript_mode)
      if (mode === null) {
        throw new AudioPresentationSettingsError(
          'Bei vorhandenem Transkript muss Nachfragen, Immer verwenden oder Immer neu transkribieren gewählt werden.',
          'VALIDATION_ERROR'
        )
      }
      value.existing_transcript_mode = mode
    }
    await this.settings.upsertSetting({
      tenantId: input.tenantId,
      key: AUDIO_PRESENTATION_SETTING_KEY,
      value: value as Record<string, unknown>,
      actorId: input.userId,
      actorKind: 'user',
      expectedRevision: input.expectedRevision,
      reason: 'audio_presentation_update',
    })
    return this.getEffective(input.tenantId)
  }

  private validLimit(value: unknown): number | null {
    return typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= AUDIO_UPLOAD_TECHNICAL_MAX_MB
      ? value
      : null
  }

  private validThinking(value: unknown): AudioPresentationThinkingChoice | null {
    return AUDIO_PRESENTATION_THINKING_CHOICES.includes(value as never)
      ? (value as AudioPresentationThinkingChoice)
      : null
  }

  /**
   * A stored or patched transcription model, or `null` for "the workspace's voice input model".
   * Only an id of the voice registry that can take a STORED recording is a valid choice; anything
   * else (a model that streams only, an id that no longer exists) is applied as the default rather
   * than being sent to a provider that would refuse it.
   */
  private validTranscriptionModel(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const id = value.trim()
    if (!id) return null
    const capability = getVoiceInputModelCapability(id)
    return capability && isVoiceInputCompareCandidate(capability) ? capability.model : null
  }

  private validExistingTranscriptMode(value: unknown): ExistingTranscriptMode | null {
    return value === 'ask' || value === 'reuse' || value === 'fresh' ? value : null
  }

  private validText(value: unknown, maxChars: number): string | null {
    if (typeof value !== 'string') return null
    const text = value.trim()
    return text.length >= 1 && text.length <= maxChars ? text : null
  }

  /** Known formats, each once, in the fixed order pdf, pptx; `null` when none is left. */
  private validOutputs(value: unknown): AudioPresentationOutputFormat[] | null {
    if (!Array.isArray(value) || value.length === 0) return null
    if (value.some((entry) => !AUDIO_PRESENTATION_OUTPUT_FORMATS.includes(entry as never)))
      return null
    return AUDIO_PRESENTATION_OUTPUT_FORMATS.filter((format) => value.includes(format))
  }
}

export function isAudioPresentationRevisionConflict(error: unknown): boolean {
  return error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION'
}

/**
 * The voice models this process could transcribe with. The key check is the one
 * `outlineModelChoices` (audio-presentation/audioPresentationOutlineModelChoice.ts) already makes:
 * a provider is callable when this tenant has an ACTIVE key stored under it, and both columns are
 * matched because a key can be stored under an alias of its type — here the aliases the voice
 * registry itself names for the provider (`google` / `gemini`), the same list the transcription
 * service looks a key up by. A model that is not callable is LISTED as disabled, never hidden.
 */
export async function audioPresentationTranscriptionModelOptions(
  tenantId: string
): Promise<AudioPresentationTranscriptionModelOption[]> {
  const { tenantApiKeyService } = await import('./TenantApiKeyService')
  const keys = await tenantApiKeyService.listTenantApiKeys(tenantId)
  const configured = new Set(
    keys
      .filter((key) => key.is_active)
      .flatMap((key) => [key.provider_type, key.provider_name])
      .map((name) => String(name).trim().toLowerCase())
      .filter(Boolean)
  )
  return AUDIO_PRESENTATION_TRANSCRIPTION_MODELS.map(
    (entry): AudioPresentationTranscriptionModelOption => {
      const callable = VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES[entry.provider].some((name) =>
        configured.has(name.toLowerCase())
      )
      return {
        model: entry.model,
        label: entry.label,
        provider: entry.provider,
        disabled: !callable,
        disabled_reason: callable ? null : 'no_provider_key',
      }
    }
  )
}

/**
 * Lazy on purpose: the settings read is on the upload path and must not load these modules.
 *
 * Exported for its own test: `templateProblem` is the real default-template guard (it reads the
 * stored record and answers the sentence the person sees), and the refusal it produces for an
 * uploaded master is asserted against the real `masterTemplateProblem`, not against a fake.
 */
export const storedReferences: AudioPresentationSettingsReferences = {
  transcriptionModels: (tenantId) => audioPresentationTranscriptionModelOptions(tenantId),
  async templateProblem(tenantId, key) {
    const { getArtifactTemplateService } =
      await import('../artifacts/templates/ArtifactTemplateService')
    const templates = getArtifactTemplateService()
    const template = await templates.get(tenantId, key)
    if (template && template.deleted_at === null) {
      // An uploaded master may only become the process default once its zones are confirmed and
      // its layouts cover bullets; a silent fallback to another template would show the owner a
      // deck in a template they never approved.
      const { masterTemplateProblem } = await import('../artifacts/templates/presentationTemplate')
      const problem = masterTemplateProblem(template)
      if (problem === 'MASTER_UNCONFIRMED_PAGES')
        return 'The zones of this template are not confirmed yet. Confirm them on the process page before making it the default.'
      if (problem === 'MASTER_NO_BULLETS_PAGE')
        return 'This template has no page assigned to the bullets layout, so it cannot be the default.'
      if (problem === 'MASTER_TITLE_NO_BODY_ZONE')
        return 'A page assigned to the title layout has no body zone for its subtitle, so this template cannot be the default.'
      return null
    }
    const available = (await templates.list(tenantId)).map((entry) => entry.key)
    return `There is no presentation template with the key "${key}". Available templates: ${available.join(', ')}.`
  },
  async profileProblem(tenantId, profileKey) {
    const { outlineModelProfileProblem } =
      await import('./audio-presentation/audioPresentationOutlineModel')
    return outlineModelProfileProblem(tenantId, profileKey)
  },
  async thinkingOptions(tenantId, profileKey) {
    const { outlineThinkingOptions } =
      await import('./audio-presentation/audioPresentationOutlineModel')
    return outlineThinkingOptions({ tenantId, profileKey })
  },
  async outlineModel(tenantId, profileKey) {
    const { outlineModelChoices } =
      await import('./audio-presentation/audioPresentationOutlineModelChoice')
    return outlineModelChoices({ tenantId, profileKey })
  },
  async ensureOutlineModelProfile(input) {
    const { ensureOutlineModelProfile } =
      await import('./audio-presentation/audioPresentationOutlineModelChoice')
    return ensureOutlineModelProfile(input)
  },
}

export const audioPresentationSettingsService = new AudioPresentationSettingsService(
  tenantSettingsService,
  storedReferences
)
