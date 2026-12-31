export type VoiceInputProvider = 'google'

/**
 * How SARA reaches the model for one stored recording.
 *
 * `google_generate_content` is the provider's audio-input generate call: one HTTPS request, the
 * recording inline, the transcript in the response. It is the only transport built. A streaming
 * session API (Google's "Live" API) is a different integration and is not behind this registry.
 */
export type VoiceInputTransport = 'google_generate_content'

/**
 * `verified` — called through this transport with a workspace key and returned a transcript.
 * `catalogue` — seen, with audio input, in a public model catalogue on the date in `note`.
 * `unverified` — nobody could ask the provider yet; the first real call is the verification.
 * `streaming_only` — the provider confirmed the id exists but serves it only through its
 * real-time session API, so the file transport here is refused. Selectable so the answer is
 * visible; it cannot transcribe a stored recording.
 */
export type VoiceInputModelVerification = 'verified' | 'catalogue' | 'unverified' | 'streaming_only'

export interface VoiceInputModelCapability {
  provider: VoiceInputProvider
  model: string
  label: string
  transport: VoiceInputTransport
  verification: VoiceInputModelVerification
  /**
   * `false` = the model refuses a JSON response schema (400 "JSON mode is not enabled"). It is
   * then sent the recording alone and answers with a plain transcription part; it reports no
   * language and no output token count. Absent = structured JSON answer.
   */
  structured_output?: boolean
  note: string
}

/**
 * Closed set of models selectable as Settings > AI > Voice input (`ai_runtime.voice_input_model`).
 *
 * Same rule as the embedding registry next to this file: provider discovery is connectivity
 * evidence, not approval to persist an arbitrary model id. There is deliberately no default — a
 * workspace that selected nothing has no voice-input model, and the transcription capability says
 * so instead of substituting one.
 *
 * Inventory of the 3.8 generation, measured 2026-10-08 14:55 UTC against the provider's model list
 * for the Demo workspace key (62 models). There is no second 3.8 model that can transcribe a
 * stored recording, so none is listed here:
 * - `gemini-3.8-flash` — generateContent; the only one that takes audio input.
 * - `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts` — generateContent, but speech OUTPUT
 *   models. Each called once with a recording: 400 INVALID_ARGUMENT, "Audio input modality is not
 *   enabled for this model".
 * - `gemini-3.8-live`, `gemini-3.8-live-extended-thinking` — bidiGenerateContent only.
 * `gemini-3.5-transcribe` is in the list with generateContent but answers this transport with
 * 400 "JSON mode is not enabled for this model"; it would need a transport without a response
 * schema and is therefore not listed.
 * The list contains no 3.8 pro, flash-lite or preview variant and no 3.5 pro. It does not report input
 * modalities, so audio input is only ever known from a call.
 */
export const VOICE_INPUT_MODEL_CAPABILITIES = [
  {
    provider: 'google',
    model: 'gemini-3.8-live',
    label: 'Gemini 3.8 Live',
    transport: 'google_generate_content',
    verification: 'streaming_only',
    note:
      'Owner recommendation 2026-10-08. Called on Demo that day: Google answered 400, the model ' +
      'only supports real-time bidirectional streaming (bidiGenerateContent over WebSocket), not ' +
      'generateContent. It cannot transcribe a stored recording through this transport.',
  },
  {
    provider: 'google',
    model: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    transport: 'google_generate_content',
    verification: 'verified',
    note:
      'Called on Demo 2026-10-08 with the workspace Google key: audio/webm (Opus) accepted, ' +
      'complete transcript returned at 12:33 UTC. Between 13:41 and 14:56 UTC the provider ' +
      'answered 503 (high demand) to eight calls in a row, the same recording included; at ' +
      '14:59 UTC one call succeeded (synthetic standard German, 3.9 s, one proper name misheard) ' +
      'and the next two were 503 again.',
  },
  {
    provider: 'google',
    model: 'gemini-3.5-flash',
    label: 'Gemini 3.5 Flash',
    transport: 'google_generate_content',
    verification: 'verified',
    note:
      'Called 2026-10-08 14:58 UTC with the Demo workspace Google key while gemini-3.8-flash was ' +
      'overloaded: audio/webm (Opus) accepted, two synthetic German sentences (standard and ' +
      'Austrian-dialect spelling) each returned complete, in 20.6 s and 9.6 s. The dialect ' +
      'sentence came back in standard German, not verbatim. Synthetic speech is only a rough ' +
      'proxy for a real dialect speaker. One real recording of the owner (16 s, 2026-10-08): ' +
      'this model wrote the name he said ("WMV") where gemini-3.8-flash wrote "SVV"; it also ' +
      'smoothed "a bissl" to "ein bisserl". A single data point, no conclusion.',
  },
  {
    provider: 'google',
    model: 'gemini-3.5-transcribe',
    label: 'Gemini 3.5 Transcribe',
    transport: 'google_generate_content',
    verification: 'verified',
    structured_output: false,
    note:
      'Dedicated transcription model, added on owner order 2026-10-08. It rejects the JSON ' +
      'request shape (400 "JSON mode is not enabled for this model") and is sent the recording ' +
      'alone; it reports no language and no output token count. Called through SARA on Demo ' +
      '2026-10-08 16:50 UTC in compare mode with two synthetic German recordings: standard ' +
      'sentence complete and identical to gemini-3.8-flash in 1.4 s; on the dialect-spelled ' +
      'sentence (1.6 s) it dropped the company name and changed the second clause, where both ' +
      'flash models kept the sentence. On one real recording of the owner (16 s, 2.2 s) it ' +
      'wrote "SWR" for the name he said ("WMV") and left out "aber" and "Äh". Single data ' +
      'points, no conclusion.',
  },
  {
    provider: 'google',
    model: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite',
    transport: 'google_generate_content',
    verification: 'verified',
    note:
      'Called on Demo 2026-10-08 14:41 UTC with the workspace Google key: audio/webm (Opus) ' +
      'accepted, complete transcript in 1.6 s, while gemini-3.8-flash answered 503 (high demand) ' +
      'to the same recording.',
  },
] as const satisfies readonly VoiceInputModelCapability[]

/** Stored credential names (`tenant_api_keys.provider_name`) accepted for a voice-input provider. */
export const VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES: Readonly<
  Record<VoiceInputProvider, readonly string[]>
> = {
  google: ['google', 'gemini'],
}

export function getVoiceInputModelCapability(model: string): VoiceInputModelCapability | null {
  const normalized = model.trim()
  return VOICE_INPUT_MODEL_CAPABILITIES.find((entry) => entry.model === normalized) ?? null
}

/**
 * The alternative model a stored recording is sent to when the selected one does not deliver.
 * Decided 2026-10-08: a recording is always stored first and transcribed afterwards, so a
 * second model can take over the same bytes.
 */
export const DEFAULT_VOICE_INPUT_FALLBACK_MODEL = 'gemini-3.5-flash'

/** Only a model that has transcribed a stored recording through this transport may stand in. */
export function isVoiceInputFallbackCandidate(capability: VoiceInputModelCapability): boolean {
  return capability.verification === 'verified'
}

/**
 * Effective fallback for a workspace. `stored` is the raw `ai_runtime.voice_input_fallback_model`:
 * `undefined` = never set (the default applies), `null` = switched off, a string = the choice.
 * Never the primary itself, never a model that is not a fallback candidate.
 */
export function resolveVoiceInputFallbackModel(input: {
  primary: string | null
  stored: string | null | undefined
}): { capability: VoiceInputModelCapability | null; isDefault: boolean } {
  if (!input.primary) return { capability: null, isDefault: false }
  const isDefault = input.stored === undefined
  const wanted = isDefault ? DEFAULT_VOICE_INPUT_FALLBACK_MODEL : input.stored
  const capability = wanted ? getVoiceInputModelCapability(wanted) : null
  if (!capability || capability.model === input.primary.trim()) {
    return { capability: null, isDefault }
  }
  return { capability: isVoiceInputFallbackCandidate(capability) ? capability : null, isDefault }
}

/** Reads the raw fallback field of a stored `ai_runtime` value without normalizing absence away. */
export function storedVoiceInputFallbackModel(
  value: Record<string, unknown> | null | undefined
): string | null | undefined {
  if (!value || !Object.prototype.hasOwnProperty.call(value, 'voice_input_fallback_model')) {
    return undefined
  }
  const model = value.voice_input_fallback_model
  return typeof model === 'string' && model.trim() ? model.trim() : null
}

/**
 * Compare mode is where a model is tried out, so a model nobody could call yet may take part:
 * its failure is shown as its result. Models that cannot take a stored recording (streaming
 * only) or were merely seen in a catalogue stay out.
 */
export function isVoiceInputCompareCandidate(capability: VoiceInputModelCapability): boolean {
  return capability.verification === 'verified' || capability.verification === 'unverified'
}

/** More models than this in one compare run is not a comparison any more, it is a load test. */
export const VOICE_INPUT_COMPARE_MAX_MODELS = 4

/**
 * Compare mode (decided 2026-10-08: "Ich will immer beide Transkripte sehen"): the models every
 * stored recording is sent to side by side. Raw `ai_runtime.voice_input_compare_models`; anything
 * that is not a verified registry id is dropped, duplicates too. Empty = compare is off.
 */
export function resolveVoiceInputCompareModels(
  value: Record<string, unknown> | null | undefined
): VoiceInputModelCapability[] {
  const stored = value?.voice_input_compare_models
  if (!Array.isArray(stored)) return []
  const result: VoiceInputModelCapability[] = []
  for (const entry of stored) {
    const capability = typeof entry === 'string' ? getVoiceInputModelCapability(entry) : null
    if (!capability || !isVoiceInputCompareCandidate(capability)) continue
    if (result.some((known) => known.model === capability.model)) continue
    result.push(capability)
    if (result.length >= VOICE_INPUT_COMPARE_MAX_MODELS) break
  }
  return result
}
