/**
 * Constants of "Audio → Präsentation" that modules without the provider transport need too
 * (the process catalogue, the read model).
 */
export const AUDIO_PRESENTATION_OUTLINE_WORKLOAD = 'agent.execution' as const
export const AUDIO_PRESENTATION_OUTLINE_RUNTIME_KEY = 'canonical_agent.chat' as const
/** Recorded as `lane` on every provider attempt of this process. */
export const AUDIO_PRESENTATION_LANE = 'audio.presentation' as const
/** Deadline of ONE outline request (headers to last byte). Named in the read model and errors. */
export const AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS = 10 * 60_000
