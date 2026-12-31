import { classifyProviderFailure, describeProviderFailure } from '../../ai-runtime/usage/providerKeyIssue'
import { redactSensitiveErrorMessage, redactSensitiveForPersistence } from '../logging/SensitiveLogRedaction'
import { findAIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import type { ProviderKeyIssue } from '../../ai-runtime/usage/providerKeyIssue'
import { preparedWorkProviderKeyIssue } from '../prepared-work/PreparedWorkBudgetHold'
import type { AudioPresentationJobError } from './audioPresentationJob'

/**
 * What a failure inside a running job means for the job. Read structurally (name / code /
 * status), because the errors come from three owners — the transcription service
 * (`VoiceInputError`), the AI runtime gateway (`ProviderCallError`, `AIBudgetExceededError`) and
 * the artifact services — and none of them is to be re-thrown under another name.
 *
 * - `budget`: the AI budget refused the request. The job WAITS (hold) and its attempt is given
 *   back; nothing is failed and nothing is retried against a closed budget.
 * - `provider_key`: the provider key is out of quota, needs billing or is rejected. The job fails
 *   with that reason and a notification is raised.
 * - `cancelled`: the run was stopped (cancel or a newer claim); nothing is written.
 * - `failed`: everything else, with the owner's code and message, and the verdict on whether the
 *   WHOLE JOB is worth one automatic retry (`retryable`, see {@link RETRYABLE_JOB_CODES}).
 */
export type AudioPresentationFailure =
  | { kind: 'budget'; source_code: string | null }
  | {
      kind: 'provider_key'
      error: AudioPresentationJobError
      /** Set when the failure came from the outline request, which raises no notification itself. */
      outline_issue: ProviderKeyIssue | null
    }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: AudioPresentationJobError; retryable: boolean }

const BUDGET_CODES = new Set([
  'AI_BUDGET_EXCEEDED',
  'AI_BUDGET_RESERVATION_FAILED',
  'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
  'PROVIDER_EGRESS_BUDGET_REQUIRED',
])

/** Transcription codes that are the key's or the model setting's problem, not the recording's. */
const VOICE_KEY_CODES = new Set([
  'VOICE_PROVIDER_KEY_ISSUE',
  'VOICE_INPUT_PROVIDER_KEY_MISSING',
  'VOICE_INPUT_MODEL_NOT_CONFIGURED',
])

/**
 * The failure codes the WHOLE JOB is retried once for, before the user is told it failed.
 *
 * Every one of them is a failure of the moment, not of the input: the transport broke, the provider
 * did not deliver, the model did not answer in time. A retry resumes from the pieces that are
 * already stored in the DAM, so it pays only for what is still missing.
 *
 * `AUDIO_PRESENTATION_FAILED` is the code this classifier itself assigns to an error with NO owner
 * code at all — the unclassified case, which is where a transient transport failure lands (job
 * `79aea1a4` ended as exactly that, with the message "fetch failed", after one piece's socket broke
 * and before any of the retry layers below the job existed). An unexpected error is retried because
 * not knowing what it was is the one thing that says it may not happen again.
 *
 * Deliberately NOT here: a deterministic refusal. An outline the model would not repair, a template
 * that cannot be read, a recording with no speech, a slide that does not fit — those fail the same
 * way on every retry, so a retry only pays for the same answer twice.
 */
const RETRYABLE_JOB_CODES = new Set([
  'AUDIO_PRESENTATION_FAILED',
  'VOICE_INPUT_PROVIDER_ERROR',
  'OUTLINE_MODEL_TIMEOUT',
  'OUTLINE_MODEL_UNAVAILABLE',
])

const KEY_ISSUE_TEXT_DE: Record<ProviderKeyIssue['reason'], string> = {
  PROVIDER_QUOTA_EXHAUSTED: 'das Kontingent des Anbieter-Schlüssels aufgebraucht ist',
  PROVIDER_BILLING_REQUIRED: 'beim Anbieter-Konto die Abrechnung eingerichtet oder aufgeladen werden muss',
  PROVIDER_CREDENTIAL_INVALID: 'der Anbieter den Schlüssel abgelehnt hat',
  PROVIDER_RATE_LIMITED: 'der Anbieter den Schlüssel gerade drosselt',
}

/** German sentence for a failure, by its code; the English one stays the owner's own message. */
const FAILURE_TEXT_DE: Record<string, string> = {
  OUTLINE_MODEL_TIMEOUT:
    'Das Modell hat beim Schreiben der Folien nicht rechtzeitig geantwortet. Der Quelltext bleibt erhalten; versuche diese Präsentation später erneut oder wähle in den Prozesseinstellungen der Präsentation ein anderes Modell oder eine niedrigere Denkstufe.',
  OUTLINE_MODEL_UNAVAILABLE:
    'Das Modell konnte die Anfrage zum Schreiben der Folien nicht bedienen (überlastet oder gedrosselt). Der Quelltext bleibt erhalten; versuche diese Präsentation später erneut.',
  OUTLINE_SLIDE_LIMIT:
    'Die Folienzahl überschreitet auch nach einmaligem Verdichten die Grenze der Präsentation. Der vollständige Quelltext bleibt erhalten.',
  OUTLINE_INVALID:
    'Das Modell hat keine gültige Präsentation geliefert, auch nicht nach einer Korrekturanfrage. Das Transkript bleibt erhalten; starte die Präsentation erneut oder wähle ein anderes Modell.',
  OUTLINE_DOES_NOT_FIT:
    'Einzelne Folien passen nicht auf die Folie der gewählten Vorlage (ein Titel, ein Text, ein einzelner Punkt oder eine Tabellenzeile ist zu lang), auch nicht nach einer Korrekturanfrage. Es wurde nichts erstellt.',
  TRANSCRIPT_TOO_LONG_FOR_MODEL:
    'Das Transkript ist für das gewählte Modell zu lang, auch nach abschnittsweisem Verdichten. Wähle für „Audio → Präsentation“ ein Modell mit größerem Kontextfenster.',
  TRANSCRIPT_EMPTY: 'Die Aufnahme enthält keinen transkribierten Text.',
  TRANSCRIPT_DAM_NOT_STORED:
    'Das neue Transkript wurde erstellt, aber seine Datei konnte nicht bei der Aufnahme gespeichert werden. Die Präsentation wurde nicht erstellt.',
  SOURCE_TEXT_EMPTY: 'Der Text der Quelle ist leer; daraus können keine Folien erstellt werden.',
  SOURCE_TEXT_NOT_COMPLETE:
    'Die Datei konnte nicht vollständig gelesen werden; die Präsentation wurde nicht erstellt.',
  SOURCE_EXTRACTION_RUNTIME_UNAVAILABLE:
    'Die Datei wartet auf die vorhandene Dokumentverarbeitung; diese ist für den Auftrag derzeit nicht aktiv. Die Präsentation wurde nicht erstellt.',
  SOURCE_ORIGINAL_LOCATION_UNAVAILABLE:
    'Der Speicherort der Originaldatei konnte nicht geprüft werden. Die Präsentation wurde nicht erstellt; die Originaldatei gilt dadurch nicht als gelöscht.',
  OUTLINE_MODEL_PROFILE_NOT_USABLE:
    'Das für „Audio → Präsentation“ eingestellte Modellprofil kann nicht verwendet werden. Prüfe es unter Einstellungen → Prozesse.',
  TEMPLATE_NOT_FOUND:
    'Die Vorlage, mit der dieser Auftrag gestartet wurde, kann nicht mehr gelesen werden.',
}

const PHASE_TEXT_DE: Record<string, string> = {
  transcribing: 'Die Aufnahme konnte nicht transkribiert werden',
  outlining: 'Die Folien konnten nicht geschrieben werden',
  rendering: 'Die Dateien der Präsentation konnten nicht erstellt werden',
}

const KEY_ISSUE_TEXT: Record<ProviderKeyIssue['reason'], string> = {
  PROVIDER_QUOTA_EXHAUSTED: 'the provider key has used up its quota',
  PROVIDER_BILLING_REQUIRED: 'the provider account needs billing to be set up or topped up',
  PROVIDER_CREDENTIAL_INVALID: 'the provider rejected the key',
  PROVIDER_RATE_LIMITED: 'the provider is rate-limiting the key',
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function codeOf(error: unknown): string | null {
  const code = record(error)?.code
  return typeof code === 'string' && code.length > 0 ? code : null
}

function messageOf(error: unknown): string {
  const supplied = record(error)?.message
  return redactSensitiveErrorMessage(typeof supplied === 'string' ? new Error(supplied) : error)
}

function detailsOf(error: unknown): Record<string, unknown> | undefined {
  const details = record(record(error)?.details)
  if (!details) return undefined
  // A paid transcript can travel in the error (`VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED`); the job
  // record is not the place for recording content.
  const { transcript: _transcript, ...rest } = details
  try {
    return Object.keys(rest).length > 0 ? redactSensitiveForPersistence(rest) as Record<string, unknown> : undefined
  } catch {
    return { diagnostic_details_unavailable: 'The supplied error details could not be represented safely.' }
  }
}

export class AudioPresentationRunStopped extends Error {
  constructor(message = 'The run was stopped.') {
    super(message)
    this.name = 'AudioPresentationRunStopped'
  }
}

function classifyAudioPresentationFailureBase(
  error: unknown,
  context: { phase: 'transcribing' | 'outlining' | 'rendering'; aborted: boolean }
): AudioPresentationFailure {
  const code = codeOf(error)
  if (
    error instanceof AudioPresentationRunStopped ||
    code === 'VOICE_INPUT_CANCELLED' ||
    (context.aborted && record(error)?.name === 'AbortError')
  ) {
    return { kind: 'cancelled' }
  }
  if (findAIBudgetExceededError(error) || (code !== null && BUDGET_CODES.has(code))) {
    return { kind: 'budget', source_code: code }
  }
  if (code !== null && VOICE_KEY_CODES.has(code)) {
    return {
      kind: 'provider_key',
      error: {
        code,
        message: `The recording could not be transcribed: ${messageOf(error)}`,
        message_de: `Die Aufnahme konnte nicht transkribiert werden: Problem mit dem Anbieter-Schlüssel oder der Modell-Einstellung für Sprache (${code}). Bitte unter Einstellungen → KI prüfen und die Präsentation erneut starten.`,
        details: detailsOf(error),
      },
      // The transcription path accounts every request; its failure observer already notifies.
      outline_issue: null,
    }
  }
  if (context.phase === 'outlining') {
    const issue = preparedWorkProviderKeyIssue(error)
    if (issue) {
      return {
        kind: 'provider_key',
        error: {
          code: 'PROVIDER_KEY_ISSUE',
          message: `The slides could not be written because ${KEY_ISSUE_TEXT[issue.reason]}. Check the provider key under Settings → AI, then start the presentation again; the transcript is kept and is not paid for again.`,
          message_de: `Die Folien konnten nicht geschrieben werden, weil ${KEY_ISSUE_TEXT_DE[issue.reason]}. Prüfe den Anbieter-Schlüssel unter Einstellungen → KI und starte die Präsentation erneut; das Transkript bleibt erhalten und wird nicht noch einmal bezahlt.`,
          details: {
            reason: issue.reason,
            retry_after_ms: issue.retryAfterMs,
            quota_limit: issue.quotaLimit,
            provider_code: code,
          },
        },
        outline_issue: issue,
      }
    }
  }
  const failureCode = code ?? 'AUDIO_PRESENTATION_FAILED'
  const details: Record<string, unknown> = {
    ...detailsOf(error),
    message: messageOf(error),
    ...(record(error)?.cause ? { cause: { message: messageOf(record(error)!.cause), code: codeOf(record(error)!.cause) } } : {}),
  }
  const messageDe =
    (code !== null ? FAILURE_TEXT_DE[code] : undefined) ??
    `${PHASE_TEXT_DE[context.phase]}. Ein unerwarteter Fehler hat den Auftrag unterbrochen. Bereits transkribierte Abschnitte bleiben erhalten.`
  const model =
    (failureCode === 'OUTLINE_MODEL_TIMEOUT' || failureCode === 'OUTLINE_MODEL_UNAVAILABLE') &&
    typeof details?.model === 'string' ? details.model : null
  return {
    kind: 'failed',
    error: {
      code: failureCode,
      message: messageOf(error),
      message_de: model ? messageDe.replace(/^Das Modell\b/u, () => `Das Modell ${model}`) : messageDe,
      details,
    },
    // An unclassified error gets this file's own code, which is in the retryable set: "we do not
    // know what this was" is retried once, a named deterministic refusal is not.
    retryable: RETRYABLE_JOB_CODES.has(failureCode),
  }
}

/** Keep the existing budget, key-hold and retry decisions; replace only provider failure copy. */
export function classifyAudioPresentationFailure(
  error: unknown,
  context: { phase: 'transcribing' | 'outlining' | 'rendering'; aborted: boolean; provider?: string }
): AudioPresentationFailure {
  const failure = classifyAudioPresentationFailureBase(error, context)
  if (failure.kind !== 'failed' && failure.kind !== 'provider_key') return failure
  const providerFailure = classifyProviderFailure(error, context.provider)
  if (!providerFailure) return failure
  return {
    ...failure,
    error: {
      ...failure.error,
      message: describeProviderFailure(providerFailure, 'en').body,
      message_de: describeProviderFailure(providerFailure, 'de').body,
      // Typed codes and the safe descriptor are useful Details. Raw provider response bodies,
      // endpoint URLs and arbitrary SDK diagnostic payloads never leave this boundary.
      details: {
        provider_failure: providerFailure,
        provider_code: failure.error.code,
        ...(typeof failure.error.details?.provider_status === 'number'
          ? { provider_status: failure.error.details.provider_status } : {}),
      },
    },
  }
}
