/**
 * The five steps of an "Audio → Präsentation" run, how long it has been going, and how long the
 * rest of its transcription will take.
 *
 * Core names what a job is doing twice (`apps/core/src/services/audio-presentation/`):
 * `status`, the coarse ledger state (`audioPresentationJob.ts:33-40` — `queued | transcribing |
 * outlining | rendering` plus the four terminal ones), and `phase`, what it is doing inside that
 * status (`audioPresentationJob.ts:71-80` — `preparing | transcribing | summarising | extracting |
 * outlining | checking | fitting | rendering`). `phase` is the finer of the two and is `null` for a
 * queued or finished job (`AudioPresentationService.ts:575`), so both are read here and neither is
 * guessed at: a step is only ever named from one of the two fields Core wrote.
 *
 * The five steps are what the pipeline really does, read off the phases Core can write
 * (`audioPresentationOutline.ts:211` and its `onStep` calls at 1087/1167/1223/1253/1362, which
 * reach the view as `phase: step` at `AudioPresentationService.ts:1537-1546`): getting the recording
 * ready, transcribing it, pulling the key statements out of the transcript (`summarising` condenses
 * a transcript too long for the model, `extracting` reads the facts), building and checking the
 * outline (`outlining`, `checking`, `fitting`), rendering the files. The design's "Speakers" and
 * "Topics" steps have no phase of their own — no step of the pipeline distinguishes speaker
 * attribution or topic grouping — so the strip does not claim them (SPEC §4(h)#2, DECISIONS D4).
 *
 * Nothing is derived from `progress.percent`. That number counts transcribed pieces, so it says
 * nothing about the outline or the render, and the dummy's percent thresholds (SPEC §4(b)) would
 * turn it into a step it does not measure.
 */

/** How many steps the strip shows. The map below has to stay this long. */
export const AUDIO_PRESENTATION_STEP_COUNT = 5

/** One step of the strip, in the order the run goes through them. */
export type AudioPresentationStepKey = 'prepare' | 'transcribe' | 'facts' | 'outline' | 'render'

export const AUDIO_PRESENTATION_STEP_KEYS: readonly AudioPresentationStepKey[] = [
  'prepare',
  'transcribe',
  'facts',
  'outline',
  'render',
]

/** Where one step stands. The stepper primitive draws exactly these four. */
export type AudioPresentationStepState = 'done' | 'current' | 'pending' | 'failed'

/** Core's `phase`, mapped to the step it belongs to. Every phase Core can write is listed. */
const STEP_BY_PHASE: Readonly<Record<string, number>> = {
  preparing: 0,
  transcribing: 1,
  /* The two phases that read the transcript for what it says: condensing it when it is too long
     for the model, and pulling the facts out of it. */
  summarising: 2,
  extracting: 2,
  /* The outline stage proper: the model's outline, the check of its sources, the fit repair. */
  outlining: 3,
  checking: 3,
  fitting: 3,
  rendering: 4,
}

/**
 * Core's active `status`, for the moments it reports no phase — a queued job has none yet, and a
 * worker that has claimed a job but not yet written a phase has only the status. `outlining` covers
 * the whole outline stage, so it names the stage's first step rather than guessing inside it.
 */
const STEP_BY_ACTIVE_STATUS: Readonly<Record<string, number>> = {
  queued: 0,
  transcribing: 1,
  outlining: 2,
  rendering: 4,
}

/**
 * The step a known failure broke, keyed by the failure-sentence key the status line already maps
 * `error.code` to (`AudioPresentationStatus.tsx`, `FAILURE_KEYS`). A code with no sentence of its
 * own has no step here either and falls through to what the job itself proves.
 */
const FAILED_STEP_BY_FAILURE_KEY: Readonly<Record<string, number>> = {
  audioTools: 0,
  audioPreparation: 0,
  providerKey: 1,
  providerKeyMissing: 1,
  modelNotConfigured: 1,
  /* A transcript too long for the outline model breaks where the transcript is condensed. */
  transcriptTooLong: 2,
  outlineInvalid: 3,
  renderFailed: 4,
}

/** What the job view carries about where the run is or stopped. Presence is evidence, not text. */
export interface AudioPresentationStepEvidence {
  status: string
  /** Core's `phase`, when it reports one. */
  phase?: string | null
  /** Core's `preparation`; only its `step` is read, and only to tell an unfinished cut. */
  preparation?: { step: string } | null
  /** A transcript proves the first two steps ran; nothing is read out of it here. */
  transcript?: unknown | null
  /** A deck proves the render produced files. */
  artifact?: unknown | null
  /** The status line's own failure key for `error.code`, when it has one. */
  failureKey?: string | null
}

function pendingStrip(): AudioPresentationStepState[] {
  return Array.from(
    { length: AUDIO_PRESENTATION_STEP_COUNT },
    (): AudioPresentationStepState => 'pending'
  )
}

/** The step the job is in, from the finer of Core's two fields. Null when neither names one. */
function activeStep(evidence: AudioPresentationStepEvidence): number | null {
  const byPhase = evidence.phase ? STEP_BY_PHASE[evidence.phase] : undefined
  if (byPhase !== undefined) return byPhase
  const byStatus = STEP_BY_ACTIVE_STATUS[evidence.status]
  return byStatus === undefined ? null : byStatus
}

/**
 * How far the run provably got, from what the view carries rather than from a failure code.
 *
 * A preparation that never reported `ready` is a run that stopped inside step one; a transcript is
 * a run that got through the transcription and was reading the transcript when it ended; a deck is
 * a run that reached the render. Null means the view proves nothing, and then no step is marked —
 * a strip that points at a step nobody measured would be the one thing this module must not do.
 */
function provenStep(evidence: AudioPresentationStepEvidence): number | null {
  const preparation = evidence.preparation
  if (preparation && preparation.step !== 'ready') return 0
  if (evidence.transcript) return 2
  if (evidence.artifact) return 4
  return null
}

/** The step a failed job broke in: its own failure code first, then what the view proves. */
function failedStep(evidence: AudioPresentationStepEvidence): number | null {
  const byKey = evidence.failureKey ? FAILED_STEP_BY_FAILURE_KEY[evidence.failureKey] : undefined
  if (byKey !== undefined) return byKey
  return provenStep(evidence)
}

/**
 * The five step states of one job.
 *
 * A finished deck has all five done — also a `partial` one, because a partial job is a job that
 * made a deck and named its gap, and the gap is a sentence, not a step that broke. A `failed` job
 * marks the step it broke in and leaves the rest open; a `cancelled` job marks what it got through
 * and no step as failed, because nothing broke.
 */
export function audioPresentationStepStates(
  evidence: AudioPresentationStepEvidence
): AudioPresentationStepState[] {
  const states = pendingStrip()
  const status = evidence.status

  if (status === 'done' || status === 'partial') {
    return states.map((): AudioPresentationStepState => 'done')
  }

  if (status === 'failed') {
    const failed = failedStep(evidence)
    if (failed === null) return states
    return states.map(
      (state, index): AudioPresentationStepState =>
        index < failed ? 'done' : index === failed ? 'failed' : state
    )
  }

  if (status === 'cancelled') {
    const reached = provenStep(evidence)
    if (reached === null) return states
    return states.map(
      (state, index): AudioPresentationStepState => (index < reached ? 'done' : state)
    )
  }

  const active = activeStep(evidence)
  if (active === null) return states
  return states.map(
    (state, index): AudioPresentationStepState =>
      index < active ? 'done' : index === active ? 'current' : state
  )
}

/** Which clock the elapsed time is read from, named because the reader is told which one it is. */
export type AudioPresentationElapsedKind = 'running' | 'waiting'

export interface AudioPresentationElapsed {
  kind: AudioPresentationElapsedKind
  /** Whole minutes since the run began (`started_at`), or since it was created when it has not. */
  minutes: number
}

function minutesSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null
  const started = Date.parse(iso)
  if (!Number.isFinite(started)) return null
  return Math.max(0, Math.floor((now - started) / 60_000))
}

/**
 * How long the run has been going, in one natural line's worth of numbers.
 *
 * `started_at` is the run's own beginning; a job that has not been picked up yet has only
 * `created_at`, and the two are told apart in the line rather than silently mixed — waiting time
 * and working time are not the same number. Null only when the view carries neither timestamp.
 */
export function audioPresentationElapsed(
  job: { created_at: string; started_at: string | null },
  now: number = Date.now()
): AudioPresentationElapsed | null {
  const startedMinutes = minutesSince(job.started_at, now)
  if (startedMinutes !== null) return { kind: 'running', minutes: startedMinutes }
  const createdMinutes = minutesSince(job.created_at, now)
  if (createdMinutes !== null) return { kind: 'waiting', minutes: createdMinutes }
  return null
}

/**
 * What Core measured for the preparation, in whole seconds, or null when it measured nothing.
 *
 * `preparation.elapsed_ms` (download, pause analysis, cut) is the only per-step timing the job view
 * carries: the transcription's own per-piece timings went out with the reverted G2/G3. It is shown
 * behind "Details", on the step it belongs to, and never on the card's face.
 */
export function audioPresentationPreparationSeconds(
  elapsedMs: { download?: number; analyse?: number; split?: number } | null | undefined
): number | null {
  if (!elapsedMs) return null
  /* The explicit accumulator type is load-bearing: over `(number | undefined)[]` tsc infers the
     reduce accumulator as `number | undefined` and reports the sum as possibly undefined. */
  const total = [elapsedMs.download, elapsedMs.analyse, elapsedMs.split].reduce<number>(
    (sum, value) => (typeof value === 'number' && Number.isFinite(value) ? sum + value : sum),
    0
  )
  return total > 0 ? Math.round(total / 1000) : null
}

/**
 * How long the rest of the transcription will take, in whole minutes, or null when the job's own
 * numbers are too thin to say.
 *
 * The rate is measured, never assumed: pieces the job has finished, divided by the wall time it has
 * spent transcribing them — the time since `started_at` minus the preparation Core measured, because
 * the download and the cut are not transcription. The remaining pieces at that rate are the rest.
 *
 * It is only offered once at least two pieces are done (a first piece carries the whole startup in
 * its time, so a rate from it is a rate from nothing), only while pieces are still open, and only
 * for an estimate of one to two hours at most — beyond that the rate has plainly not settled and
 * the number would be a guess wearing a figure's clothes. It covers the transcription alone; the
 * outline and the render have no measured rate in the view, so they are not estimated at all.
 */
export interface AudioPresentationTranscriptionEstimate {
  minutes: number
}

const MIN_PIECES_FOR_A_RATE = 2
const MAX_HONEST_ESTIMATE_MINUTES = 120

export function audioPresentationTranscriptionEstimate(
  job: {
    status: string
    started_at: string | null
    progress: { segments_done: number; segments_total: number }
    preparation?: { elapsed_ms?: { download?: number; analyse?: number; split?: number } } | null
  },
  now: number = Date.now()
): AudioPresentationTranscriptionEstimate | null {
  if (job.status !== 'transcribing') return null
  const { segments_done: done, segments_total: total } = job.progress
  if (done < MIN_PIECES_FOR_A_RATE || total <= done) return null
  const started = Date.parse(job.started_at ?? '')
  if (!Number.isFinite(started)) return null
  const preparationSeconds = audioPresentationPreparationSeconds(job.preparation?.elapsed_ms) ?? 0
  const transcribingSeconds = Math.floor((now - started) / 1000) - preparationSeconds
  if (transcribingSeconds < 1) return null
  const remainingSeconds = ((total - done) * transcribingSeconds) / done
  const minutes = Math.ceil(remainingSeconds / 60)
  if (minutes < 1 || minutes > MAX_HONEST_ESTIMATE_MINUTES) return null
  return { minutes }
}
