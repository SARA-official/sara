import { spawn } from 'node:child_process'
import { createWriteStream, promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getSupabaseServiceClient } from '../../lib/auth'
import { assetService } from '../AssetService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  VoiceInputError,
  networkFailureCauseCode,
  voiceInputTranscriptionService,
  type VoiceInputContext,
  type VoiceInputRecording,
  type VoiceInputSegmentTranscriber,
  type VoiceInputSegmentTranscript,
  type VoiceInputTranscription,
} from './VoiceInputTranscriptionService'

/**
 * # Long audio: a stored recording of any length in, its transcript out
 *
 * `VoiceInputTranscriptionService` sends one recording in one inline request. That holds for a
 * dictation, not for a meeting of 30-90 minutes. This file decides which of the two applies and,
 * for the long case, cuts the recording with ffmpeg and sends the pieces one after the other
 * through the SAME model selection, fallback rule, retries and usage accounting.
 *
 * Rules this file keeps:
 * - Original language only, one pass. No translation, no second run per language.
 * - No silent truncation. A piece that fails after the fallback model leaves a named time range
 *   in `missing_ranges` and makes the result `partial`; a transcript with gaps is never returned
 *   or stored as complete.
 * - A complete stored transcript is returned without any model call (`reused: true`). A stored
 *   partial transcript is not complete: the run is repeated, but only pieces without a stored
 *   transcript go to the model.
 * - Everything lives in the DAM: the recording is a DAM asset, the transcript is stored on it
 *   (`asset_text`, the searchable copy) and as its own file, and every cut piece (audio and
 *   text) is a file in a sub-folder of its own. See `AssetService.storeAudioDerivedAsset`.
 * - Key, quota, billing and budget failures are not turned into a "partial": they stop the run
 *   and surface as the existing typed `VoiceInputError`.
 */

/**
 * A recording goes through the existing single request when it is at most this long AND at most
 * this large. Both come from that path's real constraints:
 * - bytes: the request carries the audio inline as base64 (4/3 of the raw size). 14 MiB raw is
 *   18.7 MiB of base64, which stays below the provider's 20 MB inline request ceiling together
 *   with the instruction and the JSON around it.
 * - seconds: the request has one 180 s timeout for upload, model time and the complete answer;
 *   ten minutes of speech is the length cut pieces have as well, so both paths ask the model for
 *   the same amount of work per request.
 */
export const SINGLE_REQUEST_MAX_SECONDS = 600
export const SINGLE_REQUEST_MAX_BYTES = 14 * 1024 * 1024

/** Target length of one piece, and how far around that point a pause is looked for. */
export const SEGMENT_TARGET_SECONDS = 600
export const SEGMENT_SILENCE_WINDOW_SECONDS = 30
/**
 * Length of the ffmpeg window decoded around ONE planned cut (`-ss cut-10 -t 20`), so the cut lands
 * in a real pause without the whole recording ever being decoded for it. The walk that listens
 * (`planAudioSegmentsByWindows`) searches half of this on each side of the cut — exactly what it
 * decoded, never further.
 */
export const CUT_WINDOW_SECONDS = 20
/**
 * How far BEFORE a piece (or a cut window) the input seek aims, so that an `atrim` filter can then
 * drop exactly that much DECODED audio and land the boundary on the sample.
 *
 * `-ss` before `-i` is a seek, and on a container whose index is a byte estimate it is not exact.
 * MEASURED on this host (ffmpeg 6.1.1) against a tone at a known timestamp, a plain `-ss` compared
 * with a sequential `atrim` decode of the same span: CBR MP3, M4A/AAC and Ogg/Opus land exactly and
 * WebM lands 1 ms off — but VBR MP3 lands 106 ms EARLY with a Xing header and 53 ms early without
 * one. A piece whose boundary moved 100 ms silently loses or repeats 100 ms of speech there, which
 * is the one thing this file exists to prevent. Seeking early by a margin and trimming the decoded
 * samples removes the error on every container measured (the opt-in real-ffmpeg test
 * `lands a seeked window and a seeked piece where a sequential decode puts them` pins it).
 *
 * Two seconds is ~19x the worst measured error and costs about two extra seconds of decode per
 * piece — under a second of wall clock across a 90-minute recording, against the ~170 s the
 * parallel encode saves.
 */
export const PIECE_SEEK_MARGIN_SECONDS = 2
/**
 * How many pieces of one recording are ENCODED at the same time. This is the lever the preparation
 * time was waiting for; see `encodePieces` for the measurement it rests on.
 *
 * Three, not nine: an encode is CPU-bound, so past a handful of streams the gain flattens into
 * context switching while the worker's own memory and the host's other lanes keep paying. Three
 * keeps a 90-minute recording's preparation inside a third of its old split time and leaves cores
 * for the heartbeat and the other workers.
 */
export const PIECE_ENCODE_CONCURRENCY = 3
/**
 * How many pieces of one recording are sent to the model at the same time. The FIRST piece is
 * exempt: it runs alone as the run's probe (see `transcribeSegments`, and the two contracts pinned
 * there). A piece that stays "provider busy" — or that loses the transport — drops the rest of that
 * run to one at a time.
 *
 * TWO, not three. Three was chosen as "the point where a 90-minute recording's transcription stops
 * being the job's longest step", and it did that. It also put three INLINE uploads of ~10 minutes of
 * audio each (base64, ~2.4 MB of body apiece) on the wire at the same moment, and the transport
 * gives that no backpressure: MEASURED in `providerFetch` (services/providerEgress.ts), every
 * request builds its OWN undici `Agent` (`createPinnedAgent`) and closes it in `finally`, so there
 * is no shared pool and no connection limit that would queue a fourth request — all three open a
 * fresh TLS connection and upload in parallel. The owner's 90-minute recording (job `79aea1a4`,
 * 2026-10-10) died in exactly that phase with a transport failure on one piece. Two keeps the run
 * parallel where parallelism pays and takes one concurrent large upload out of the picture; the
 * drop to one at a time after the first failure is the rest of the answer.
 */
export const TRANSCRIPTION_CONCURRENCY = 2

/**
 * How often ONE piece is sent to the model after its call lost the transport. Three attempts in
 * total (the first plus two retries), because a socket that broke once is not a verdict on the
 * recording — and because the alternative was measured: one transient `fetch failed` on one of
 * three parallel pieces failed the whole 90-minute job with zero pieces kept (job `79aea1a4`).
 *
 * Bounded, and only for the transport class named by `networkFailureCauseCode`. A refusal about the
 * key, the budget or the recording is not retried here; `VOICE_PROVIDER_BUSY` already carries its
 * own bounded retries inside the provider call and is not retried a second time on top of them.
 */
export const PIECE_NETWORK_MAX_ATTEMPTS = 3
/**
 * The waits BETWEEN those attempts: after the first failure and after the second. Rising, so a
 * provider that is shedding load is not asked again at the same instant; together at most ten
 * seconds per piece, which a 90-minute run pays only for the pieces that actually lost the wire.
 */
export const PIECE_NETWORK_BACKOFF_MS: readonly number[] = [2_000, 8_000]

/** Mono 16 kHz Opus in Ogg: `audio/ogg` is in the voice input service's accepted types. */
const SEGMENT_MIME = 'audio/ogg'
const SEGMENT_BITRATE = '24k'
const SILENCE_FILTER = 'silencedetect=noise=-35dB:d=0.4'
const OPUS_ENCODING = ['-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', SEGMENT_BITRATE]
/** `nice` value of ffmpeg/ffprobe children (0 = the worker's own, 19 = lowest). */
export const AUDIO_TOOL_NICENESS = 10
const TOOL_TIMEOUT_MS = 15 * 60_000
const PREPARATION_REPORT_INTERVAL_MS = 1_000
const STDERR_TAIL_BYTES = 8 * 1024
const STDOUT_MAX_BYTES = 64 * 1024
const MAX_SILENCES = 20_000

export interface AudioSilence {
  start_seconds: number
  end_seconds: number
}

export interface PlannedAudioSegment {
  index: number
  from_seconds: number
  to_seconds: number
  /** How this piece ends: at a detected pause, at a hard cut, or at the end of the recording. */
  cut: 'silence' | 'hard' | 'end'
}

export interface LongAudioSegmentResult {
  index: number
  from_seconds: number
  to_seconds: number
  status: 'ok' | 'missing'
}

export interface LongAudioMissingRange {
  from_seconds: number
  to_seconds: number
  reason: string
}

export interface AudioAssetTranscript {
  status: 'complete' | 'partial'
  text: string
  language: string | null
  duration_seconds: number | null
  segments: LongAudioSegmentResult[]
  missing_ranges: LongAudioMissingRange[]
  /** True when a complete stored transcript was returned and no model was called. */
  reused: boolean
  /**
   * The files of this recording in the DAM (transcript, pieces). A Work capture recording's
   * files stay private to its owner (they join the capture, see AssetService). A reused
   * transcript only makes sure its transcript file exists. `transcript_asset_id` is `null` when
   * nothing may be derived from the file. A file that could not be stored is named in `errors`;
   * the transcript itself is not affected.
   */
  dam: {
    transcript_asset_id: string | null
    segment_folder_id: string | null
    /** Piece files (audio and text) newly stored by this run. */
    stored_segment_files: number
    /** Pieces whose stored transcript was used instead of a model call. */
    resumed_segments: number
    errors: string[]
  } | null
}

export interface TranscribeAudioAssetInput {
  tenantId: string
  userId: string
  assetId: string
  signal?: AbortSignal
  /** Called with (0, total) before the first piece and after every piece, failed ones included. */
  onProgress?: (done: number, total: number) => void
  /** A background job this run belongs to; written to every usage row as `job_id`. */
  jobId?: string | null
  /**
   * `false`: a short recording goes to the selected model with its fallback only, also when the
   * workspace compares models for voice notes. A job reads a recording once.
   */
  compare?: boolean
  /**
   * The voice model THIS run transcribes with — a model id of the voice registry, e.g. the model
   * the "Audio → Präsentation" process was given on its own settings page. Absent or `null`: the
   * workspace's voice input model (`ai_runtime.voice_input_model`), exactly as before, for every
   * other caller. The workspace's fallback model still stands in when the chosen one fails, and
   * the transcript still says which model actually produced it.
   */
  model?: string | null
  /** The caller explicitly chose a new transcript; keep the stored complete version intact until the new one is complete. */
  forceFresh?: boolean
  /**
   * Ask the single-request path for coarse `[hh:mm:ss]` line marks (G4). Set only by the
   * presentation job path: its speaker notes quote the recording with a time, and a short recording
   * has no segment boundaries to derive marks from. Every other caller keeps today's transcript.
   */
  coarse_time_marks?: boolean
  /**
   * Awaited before every piece (and before the single request of a short recording). The caller
   * decides here whether the run may go on — it aborts `signal` to stop; no model is called after.
   */
  beforePaidCall?: () => Promise<void>
  /** What the run is doing before the first piece: download, then analysing and cutting. */
  onPreparation?: (event: AudioPreparationEvent) => void
}

export type AudioPreparationEvent =
  | { step: 'download'; downloaded_bytes: number; total_bytes: number | null }
  | { step: 'analyse' | 'split'; elapsed_ms: { download: number; analyse?: number } }
  | { step: 'ready'; elapsed_ms: { download: number; analyse: number; split: number } }

/** ffmpeg/ffprobe as this file uses them; replaceable so tests run without the binaries. */
export interface AudioTools {
  /** Container duration in seconds; `null` when the container does not state one. */
  probeDurationSeconds(file: string, signal?: AbortSignal): Promise<number | null>
  /** One decode pass: the pauses, and the decoded length for containers without a duration. */
  detectSilences(
    file: string,
    signal?: AbortSignal
  ): Promise<{ silences: AudioSilence[]; decoded_seconds: number | null }>
  /**
   * ONE ffmpeg invocation over `windowSeconds` of `file` starting at `fromSeconds` — never the
   * whole file. Returns that window's pauses in ABSOLUTE seconds of `file`, so the pauses of every
   * window join into one list. Absent: the caller decodes the whole file with `detectSilences`.
   */
  detectSilencesInWindow?(
    file: string,
    fromSeconds: number,
    windowSeconds: number,
    signal?: AbortSignal
  ): Promise<AudioSilence[]>
  /**
   * Re-encodes to mono 16 kHz Opus and cuts at `cutPoints`; returns the piece files in order.
   * `copy: true`: `file` is already that encoding (see `encodeAndDetectSilences`) and is only cut.
   */
  splitToSegments(
    file: string,
    outputDir: string,
    cutPoints: number[],
    signal?: AbortSignal,
    options?: { copy?: boolean }
  ): Promise<string[]>
  /**
   * ONE piece, encoded on its own: `[fromSeconds, toSeconds)` of `file` as mono 16 kHz Opus written
   * to `output`. Never the whole recording, and never a second piece. Absent: the caller encodes
   * every piece in the single pass of `splitToSegments`.
   */
  encodeSegment?(
    file: string,
    output: string,
    fromSeconds: number,
    toSeconds: number,
    signal?: AbortSignal
  ): Promise<void>
  /**
   * ONE decode pass for both jobs: finds the pauses while it writes the whole recording as mono
   * 16 kHz Opus to `output`. The pieces are then cut from that file without decoding it again.
   */
  encodeAndDetectSilences?(
    file: string,
    output: string,
    signal?: AbortSignal
  ): Promise<{ silences: AudioSilence[]; decoded_seconds: number | null }>
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** `[hh:mm:ss]`, hours not wrapped. */
export function formatTimeMark(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const two = (value: number) => String(value).padStart(2, '0')
  return `[${two(Math.floor(total / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}]`
}

/**
 * Cuts `durationSeconds` into pieces of about `targetSeconds`. Around each ideal cut point a
 * pause is looked for within `windowSeconds`: a pause that contains the point is cut exactly
 * there, otherwise the pause whose middle is closest is cut in its middle. No pause in the window
 * means a hard cut at the ideal point. A remainder of at most target + window stays one piece,
 * so no piece is longer than that and none is a few seconds short.
 */
export function planAudioSegments(input: {
  durationSeconds: number
  silences?: AudioSilence[]
  targetSeconds?: number
  windowSeconds?: number
}): PlannedAudioSegment[] {
  const duration = input.durationSeconds
  if (!Number.isFinite(duration) || duration <= 0) return []
  const target = input.targetSeconds ?? SEGMENT_TARGET_SECONDS
  const window = Math.min(input.windowSeconds ?? SEGMENT_SILENCE_WINDOW_SECONDS, target / 2)
  const silences = usableSilences(input.silences ?? [])
  const segments: PlannedAudioSegment[] = []
  let start = 0
  while (duration - start > target + window) {
    const ideal = start + target
    const cut = nearestSilenceCut(ideal, silences, window)
    const end = round3(cut ?? ideal)
    segments.push({
      index: segments.length,
      from_seconds: round3(start),
      to_seconds: end,
      cut: cut === null ? 'hard' : 'silence',
    })
    start = end
  }
  segments.push({
    index: segments.length,
    from_seconds: round3(start),
    to_seconds: round3(duration),
    cut: 'end',
  })
  return segments
}

/** Pauses this file can plan a cut from: both ends are numbers and the pause has a length. */
function usableSilences(silences: readonly AudioSilence[]): AudioSilence[] {
  return silences.filter(
    (entry) =>
      Number.isFinite(entry.start_seconds) &&
      Number.isFinite(entry.end_seconds) &&
      entry.end_seconds > entry.start_seconds
  )
}

/**
 * Where a cut at `ideal` actually goes: `ideal` itself when a pause contains it, otherwise the
 * middle of the pause whose middle is nearest to it and still within `radius`; `null` when no pause
 * is in reach and the cut stays hard. ONE rule, used by both planners below, so the walk that
 * decides where to listen and the plan built from what was heard cannot disagree.
 */
function nearestSilenceCut(
  ideal: number,
  silences: readonly AudioSilence[],
  radius: number
): number | null {
  let cut: number | null = null
  for (const silence of silences) {
    const candidate =
      silence.start_seconds <= ideal && ideal <= silence.end_seconds
        ? ideal
        : (silence.start_seconds + silence.end_seconds) / 2
    if (Math.abs(candidate - ideal) > radius) continue
    if (cut === null || Math.abs(candidate - ideal) < Math.abs(cut - ideal)) cut = candidate
  }
  return cut
}

export interface WindowedAudioPlan {
  plan: PlannedAudioSegment[]
  /** Every pause the windows heard, in absolute seconds of the recording. */
  silences: AudioSilence[]
  /** ffmpeg invocations made: one per planned cut, none for a recording that needs no cut. */
  windows: number
}

/**
 * The cut points of a recording whose length is already known, found WITHOUT decoding the whole of
 * it: one short ffmpeg window per planned cut (`CUT_WINDOW_SECONDS` around it, so half on each
 * side), the nearest pause inside that window, else a hard cut at the planned point. A recording
 * shorter than one piece needs no cut and therefore not one window.
 *
 * The walk mirrors `planAudioSegments`, which then builds the plan from what the windows heard.
 * Which pause belongs to which cut is unambiguous: consecutive planned cuts are at least
 * `targetSeconds - CUT_WINDOW_SECONDS / 2` apart, far more than the one window spans, so a pause
 * heard at one cut is never in reach of another.
 */
export async function planAudioSegmentsByWindows(input: {
  durationSeconds: number
  /** One ffmpeg window; returns its pauses in ABSOLUTE seconds of the recording. */
  detectWindow: (fromSeconds: number, windowSeconds: number) => Promise<AudioSilence[]>
  targetSeconds?: number
  windowSeconds?: number
}): Promise<WindowedAudioPlan> {
  const duration = input.durationSeconds
  if (!Number.isFinite(duration) || duration <= 0) return { plan: [], silences: [], windows: 0 }
  const target = input.targetSeconds ?? SEGMENT_TARGET_SECONDS
  // Exactly half of what one window decodes: the search never reaches past what was listened to.
  const radius = Math.min(input.windowSeconds ?? CUT_WINDOW_SECONDS / 2, target / 2)
  const window = Math.min(CUT_WINDOW_SECONDS, radius * 2)
  const silences: AudioSilence[] = []
  let windows = 0
  let start = 0
  while (duration - start > target + radius) {
    const ideal = start + target
    // Kept inside the file: a window at the end of a recording must not run past it.
    const from = Math.max(0, Math.min(ideal - radius, Math.max(0, duration - window)))
    const length = Math.max(0, Math.min(window, duration - from))
    // Only THIS window's pauses decide this cut: a pause heard at an earlier cut is hundreds of
    // seconds away and must never be reached for here.
    const heard = length > 0 ? usableSilences(await input.detectWindow(from, length)) : []
    if (length > 0) windows += 1
    silences.push(...heard.slice(0, MAX_SILENCES))
    // Every step moves at least `target - radius` on, so this walk always ends.
    start = round3(nearestSilenceCut(ideal, heard, radius) ?? ideal)
  }
  return {
    plan: planAudioSegments({
      durationSeconds: duration,
      silences,
      targetSeconds: target,
      windowSeconds: radius,
    }),
    silences,
    windows,
  }
}

/**
 * Runs `task` for every index below `total`, at most `limit()` of them at a time — a bounded pool,
 * never an unbounded `Promise.all` over the pieces of a 90-minute recording. Results come back in
 * INDEX order whatever order the tasks finished in, so the transcript's order is the plan's and not
 * the arrival order.
 *
 * `limit` is read again before every start, so a run can back off while it is going; `0` stops new
 * work without abandoning what is already running. The first error ends the run: no further task is
 * started, the tasks in flight are awaited (their work is paid for), and that error is rethrown.
 */
async function runBoundedPool<T>(input: {
  total: number
  limit: () => number
  task: (index: number) => Promise<T>
}): Promise<T[]> {
  const results = new Array<T>(input.total)
  let next = 0
  let active = 0
  let failure: unknown = null
  let failed = false
  await new Promise<void>((resolve) => {
    const pump = (): void => {
      while (!failed && active < input.limit() && next < input.total) {
        const index = next
        next += 1
        active += 1
        void input
          .task(index)
          .then((value) => {
            results[index] = value
          })
          .catch((error) => {
            if (!failed) {
              failed = true
              failure = error
            }
          })
          .finally(() => {
            active -= 1
            pump()
          })
      }
      if (active === 0) resolve()
    }
    pump()
  })
  if (failed) throw failure
  return results
}

/**
 * The transcript as one text: every piece on its own paragraph behind its start time. A missing
 * piece keeps its place and says so, so a reader of the text alone sees the gap.
 */
export function joinSegmentTranscripts(
  pieces: Array<{ from_seconds: number; to_seconds: number; text: string | null }>
): string {
  return pieces
    .map((piece) =>
      piece.text === null
        ? `${formatTimeMark(piece.from_seconds)} [MISSING ${formatTimeMark(piece.from_seconds).slice(1, -1)}-${formatTimeMark(piece.to_seconds).slice(1, -1)}]`
        : `${formatTimeMark(piece.from_seconds)} ${piece.text.trim()}`.trimEnd()
    )
    .join('\n\n')
}

function cancelled(details: Record<string, unknown> = {}): VoiceInputError {
  return new VoiceInputError('VOICE_INPUT_CANCELLED', 'The transcription was cancelled.', details)
}

function throwIfAborted(signal: AbortSignal | undefined, details?: Record<string, unknown>): void {
  if (signal?.aborted) throw cancelled(details)
}

/**
 * Runs one binary with an argument ARRAY (no shell). stdout is kept up to a fixed size, stderr
 * is handed to `onStderr` as it arrives and only its tail is kept. An abort kills the child.
 */
function runTool(
  binary: string,
  args: string[],
  options: { signal?: AbortSignal; onStderr?: (text: string) => void } = {}
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(cancelled())
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    // Below the worker's own priority: cutting a long recording must not slow the heartbeat.
    try {
      if (child.pid) os.setPriority(child.pid, AUDIO_TOOL_NICENESS)
    } catch {
      // The child may be gone already, or the host forbids it; the tool still runs.
    }
    let stdout = ''
    let stderrTail = ''
    let settled = false
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve({ stdout })
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(cancelled())
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(
        new VoiceInputError('AUDIO_PREPARATION_FAILED', 'The audio tool did not finish in time.', {
          tool: path.basename(binary),
          timeout_ms: TOOL_TIMEOUT_MS,
        })
      )
    }, TOOL_TIMEOUT_MS)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < STDOUT_MAX_BYTES)
        stdout += chunk.slice(0, STDOUT_MAX_BYTES - stdout.length)
    })
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES)
      options.onStderr?.(chunk)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(
        error.code === 'ENOENT' || error.code === 'EACCES'
          ? new VoiceInputError(
              'AUDIO_TOOLS_UNAVAILABLE',
              `${path.basename(binary)} cannot be started on this host (${binary}). Long recordings need ffmpeg and ffprobe; set SARA_FFMPEG_PATH / SARA_FFPROBE_PATH if they live elsewhere.`,
              { tool: path.basename(binary), path: binary, cause_code: error.code }
            )
          : error
      )
    })
    child.on('close', (code) => {
      if (code === 0) return finish(null)
      finish(
        new VoiceInputError('AUDIO_PREPARATION_FAILED', 'The recording could not be read or cut.', {
          tool: path.basename(binary),
          exit_code: code,
          // The tool's own last words (file names are temp paths, no content).
          stderr_tail: stderrTail.replace(/\s+/g, ' ').trim().slice(-600) || null,
        })
      )
    })
  })
}

function clockToSeconds(hours: string, minutes: string, seconds: string): number {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

/**
 * How to start reading at `fromSeconds` exactly. `-ss` before `-i` seeks rather than decoding
 * everything before the point — the reason a per-piece encode and a cut window are cheap at all —
 * but on a container whose index is a byte estimate that seek is not exact. So it aims
 * `PIECE_SEEK_MARGIN_SECONDS` early and hands back the filter that drops exactly that much DECODED
 * audio, which lands the boundary on the sample. See the constant for the measurement.
 *
 * The first piece of a recording cannot seek before zero, so its margin is 0 and `trim` is `null`:
 * the caller then omits the filter and the command stays the plain one.
 */
function seekArgs(fromSeconds: number): {
  /** Where the input seek actually aims: `fromSeconds` minus the margin, never below zero. */
  seekFrom: number
  /** Seconds of decoded audio the caller has to drop to reach `fromSeconds`. */
  margin: number
  /** The filter that drops the margin, or `null` when there is nothing to drop. */
  trim: string | null
} {
  const from = Math.max(0, Number(fromSeconds) || 0)
  const seekFrom = Math.max(0, from - PIECE_SEEK_MARGIN_SECONDS)
  const margin = round3(from - seekFrom)
  return {
    seekFrom,
    margin,
    trim: margin > 0 ? `atrim=start=${margin},asetpts=PTS-STARTPTS` : null,
  }
}

/** The real tools. Paths: `SARA_FFMPEG_PATH` / `SARA_FFPROBE_PATH`, else `/usr/bin/...`. */
export function createFfmpegAudioTools(
  paths: { ffmpeg?: string; ffprobe?: string } = {}
): AudioTools {
  const ffmpeg = paths.ffmpeg ?? (process.env.SARA_FFMPEG_PATH?.trim() || '/usr/bin/ffmpeg')
  const ffprobe = paths.ffprobe ?? (process.env.SARA_FFPROBE_PATH?.trim() || '/usr/bin/ffprobe')
  return {
    async probeDurationSeconds(file, signal) {
      const { stdout } = await runTool(
        ffprobe,
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          file,
        ],
        { signal }
      )
      const value = Number(stdout.trim().split(/\s+/)[0])
      return Number.isFinite(value) && value > 0 ? value : null
    },

    detectSilences(file, signal) {
      return silenceRun(
        ['-hide_banner', '-nostdin', '-i', file, '-vn', '-af', SILENCE_FILTER, '-f', 'null', '-'],
        signal
      )
    },

    async detectSilencesInWindow(file, fromSeconds, windowSeconds, signal) {
      const offset = Math.max(0, Number(fromSeconds) || 0)
      const length = Math.max(0, Number(windowSeconds) || 0)
      // `-ss` BEFORE `-i`: ffmpeg jumps to the window instead of decoding everything before it,
      // which is the whole point of the windowed walk. That jump is a byte estimate on some
      // containers, so it aims early by a margin and `atrim` drops exactly the margin — the pauses
      // are then reported at their true seconds, and a cut placed on one really is on it. The input
      // reads the margin too, so the window itself stays `length` long after the trim.
      const seek = seekArgs(offset)
      const { silences } = await silenceRun(
        [
          '-hide_banner',
          '-nostdin',
          '-ss',
          seek.seekFrom.toFixed(3),
          '-t',
          (seek.margin + length).toFixed(3),
          '-i',
          file,
          '-vn',
          '-af',
          seek.trim ? `${seek.trim},${SILENCE_FILTER}` : SILENCE_FILTER,
          '-f',
          'null',
          '-',
        ],
        signal
      )
      // The window's own clock starts at zero; the plan works in seconds of the whole recording.
      return silences.map((silence) => ({
        start_seconds: silence.start_seconds + offset,
        end_seconds: silence.end_seconds + offset,
      }))
    },

    encodeAndDetectSilences(file, output, signal) {
      return silenceRun(
        [
          '-hide_banner',
          '-nostdin',
          '-i',
          file,
          '-vn',
          '-map',
          '0:a:0',
          '-af',
          SILENCE_FILTER,
          ...OPUS_ENCODING,
          '-f',
          'ogg',
          '-y',
          output,
        ],
        signal
      )
    },

    async splitToSegments(file, outputDir, cutPoints, signal, options) {
      const encode = [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        '-i',
        file,
        '-vn',
        '-map',
        '0:a:0',
        // Already mono 16 kHz Opus: cut at packet boundaries (20 ms), no second decode.
        ...(options?.copy ? ['-c:a', 'copy'] : OPUS_ENCODING),
      ]
      const output =
        cutPoints.length === 0
          ? ['-f', 'ogg', path.join(outputDir, 'segment_0000.ogg')]
          : [
              '-f',
              'segment',
              '-segment_format',
              'ogg',
              '-segment_times',
              cutPoints.map((point) => point.toFixed(3)).join(','),
              '-reset_timestamps',
              '1',
              path.join(outputDir, 'segment_%04d.ogg'),
            ]
      await runTool(ffmpeg, [...encode, ...output], { signal })
      return (await fs.readdir(outputDir))
        .filter((name) => /^segment_\d{4}\.ogg$/.test(name))
        .sort()
        .map((name) => path.join(outputDir, name))
    },

    async encodeSegment(file, output, fromSeconds, toSeconds, signal) {
      const from = Math.max(0, Number(fromSeconds) || 0)
      const length = Math.max(0, (Number(toSeconds) || 0) - from)
      // `-ss` BEFORE `-i` seeks instead of decoding everything before the piece, which is what makes
      // a per-piece encode cheap enough to run several at once. The seek alone is not exact on every
      // container, so it aims early and `atrim` drops exactly the margin — see `seekArgs` for the
      // measurement. The piece's own clock then starts at zero, the same shape the segment muxer
      // produced, and its boundary sits on the sample the plan asked for.
      const seek = seekArgs(from)
      await runTool(
        ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-v',
          'error',
          '-ss',
          seek.seekFrom.toFixed(3),
          '-i',
          file,
          '-vn',
          '-map',
          '0:a:0',
          ...(seek.trim ? ['-af', seek.trim] : []),
          // An OUTPUT option, so it counts the piece's own seconds, after the margin was trimmed.
          '-t',
          length.toFixed(3),
          ...OPUS_ENCODING,
          '-f',
          'ogg',
          '-y',
          output,
        ],
        { signal }
      )
    },
  }

  /** Runs ffmpeg with the silence filter and reads the pauses from its log. */
  async function silenceRun(
    args: string[],
    signal?: AbortSignal
  ): Promise<{ silences: AudioSilence[]; decoded_seconds: number | null }> {
    {
      const silences: AudioSilence[] = []
      let openStart: number | null = null
      let decoded: number | null = null
      let carry = ''
      const readLine = (line: string) => {
        const started = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line)
        if (started) openStart = Math.max(0, Number(started[1]))
        const ended = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line)
        if (ended && openStart !== null) {
          if (silences.length < MAX_SILENCES)
            silences.push({ start_seconds: openStart, end_seconds: Number(ended[1]) })
          openStart = null
        }
        const progress = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line)
        if (progress) decoded = clockToSeconds(progress[1]!, progress[2]!, progress[3]!)
      }
      await runTool(ffmpeg, args, {
        signal,
        onStderr: (text) => {
          const lines = (carry + text).split(/[\r\n]/)
          carry = (lines.pop() ?? '').slice(-2000)
          for (const line of lines) readLine(line)
        },
      })
      readLine(carry)
      // A pause that runs to the end of the file has no `silence_end`.
      if (openStart !== null && decoded !== null && decoded > openStart)
        silences.push({ start_seconds: openStart, end_seconds: decoded })
      return { silences, decoded_seconds: decoded }
    }
  }
}

/** Streams the stored object into a file, so a 300 MB recording never sits in memory. */
async function defaultDownloadToFile(
  bucket: string,
  objectPath: string,
  destination: string,
  signal?: AbortSignal,
  onBytes?: (downloaded: number, total: number | null) => void
): Promise<number | null> {
  const signed = await getSupabaseServiceClient()
    .storage.from(bucket)
    .createSignedUrl(objectPath, 600)
  if (signed.error || !signed.data?.signedUrl) return null
  const response = await fetch(signed.data.signedUrl, { signal })
  if (!response.ok || !response.body) return null
  const declared = Number(response.headers.get('content-length'))
  const total = Number.isFinite(declared) && declared > 0 ? declared : null
  let downloaded = 0
  const body = Readable.fromWeb(response.body as any)
  body.on('data', (chunk: Buffer) => {
    downloaded += chunk.byteLength
    onBytes?.(downloaded, total)
  })
  await pipeline(body, createWriteStream(destination), { signal })
  return (await fs.stat(destination)).size
}

type TranscriptStore = {
  read: (typeof assetService)['readStoredAudioTranscript']
  write: (typeof assetService)['persistAudioTranscript']
}

/** The DAM side: derived files of a recording (see `AssetService.storeAudioDerivedAsset`). */
type DerivedFileStore = {
  list: (typeof assetService)['listAudioDerivedAssets']
  readText: (typeof assetService)['readAudioDerivedText']
  store: (typeof assetService)['storeAudioDerivedAsset']
}

function segmentKey(segment: { from_seconds: number; to_seconds: number }, kind: 'audio' | 'text') {
  return `segment:${Math.round(segment.from_seconds * 1000)}-${Math.round(segment.to_seconds * 1000)}:${kind}`
}

function segmentFilename(
  segment: { index: number; from_seconds: number },
  extension: 'ogg' | 'txt'
): string {
  const mark = formatTimeMark(segment.from_seconds).slice(1, -1).replace(/:/g, '-')
  return `segment-${String(segment.index + 1).padStart(2, '0')}_${mark}.${extension}`
}

/**
 * Where piece `index` is written when the pieces are encoded one by one. The same name the segment
 * muxer gives it (`segment_%04d.ogg`), so both ways of cutting produce the same files — and so the
 * list of pieces is decided by the PLAN and never by a directory listing or an arrival order.
 */
function segmentFilePath(outputDir: string, index: number): string {
  return path.join(outputDir, `segment_${String(index).padStart(4, '0')}.ogg`)
}

function safeFileStem(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Aufnahme'
  )
}

/** The transcript as a file a person opens: what it is, whether it has gaps, then the text. */
export function transcriptFileContent(name: string, result: AudioAssetTranscript): string {
  const clock = (seconds: number) => formatTimeMark(seconds).slice(1, -1)
  const head = [
    `# Transkript: ${name}`,
    '',
    `- Status: ${result.status}`,
    ...(result.language ? [`- Language: ${result.language}`] : []),
    ...(result.duration_seconds !== null ? [`- Duration: ${clock(result.duration_seconds)}`] : []),
    ...result.missing_ranges.map(
      (range) =>
        `- Missing: ${clock(range.from_seconds)}-${clock(range.to_seconds)} (${range.reason})`
    ),
  ]
  return `${head.join('\n')}\n\n${result.text}\n`
}

export interface LongAudioDependencies {
  voice?: {
    authorizeRecording(assetId: string, context: VoiceInputContext): Promise<VoiceInputRecording>
    openSegmentTranscriber(
      assetId: string,
      context: VoiceInputContext,
      recording: VoiceInputRecording,
      /** `model`: transcribe the pieces with this registry model instead of the workspace's. */
      options?: { model?: string | null }
    ): Promise<VoiceInputSegmentTranscriber>
    transcribe(
      assetId: string,
      context: VoiceInputContext,
      options?: { compare?: boolean; model?: string | null; coarse_time_marks?: boolean }
    ): Promise<VoiceInputTranscription>
  }
  store?: TranscriptStore
  dam?: DerivedFileStore
  tools?: AudioTools
  downloadToFile?: typeof defaultDownloadToFile
  readFile?: (file: string) => Promise<Buffer>
  /** The wait between two attempts at one piece; replaceable so tests do not sleep. */
  sleep?: (ms: number) => Promise<void>
  tempRoot?: string
}

/**
 * Failures that are not about one piece: asking for the next piece would fail the same way or
 * must not happen at all. They end the run as the typed error they are.
 */
const RUN_ENDING_CODES: ReadonlySet<string> = new Set([
  'AI_BUDGET_EXCEEDED',
  'VOICE_PROVIDER_KEY_ISSUE',
  'VOICE_INPUT_MODEL_NOT_CONFIGURED',
  'VOICE_INPUT_PROVIDER_KEY_MISSING',
  'ASSET_NOT_FOUND',
  'ASSET_NOT_READY',
  'ASSET_AI_USAGE_DISABLED',
  'ASSET_PROCESSING_NOT_AUTHORIZED',
  'UNSUPPORTED_AUDIO_TYPE',
])

function missingReason(error: VoiceInputError): string {
  const reason = error.details?.reason
  return typeof reason === 'string' && reason ? `${error.code}:${reason}` : error.code
}

/**
 * The gap's reason for an error of ANY shape: the owner's own `code:reason` when the error is named,
 * the transport's cause code when the wire broke, and the error's class when this file cannot name
 * it at all. Every piece that was not transcribed is stored with a reason, so a reason has to exist
 * for every error — an unnamed one used to be rethrown instead, which turned ONE piece's broken
 * socket into the whole job's failure (job `79aea1a4`: 0 of 9 pieces kept, no log line).
 */
function missingReasonOf(error: unknown): string {
  if (error instanceof VoiceInputError) return missingReason(error)
  const cause = networkFailureCauseCode(error)
  if (cause !== null) return `NETWORK:${cause}`
  return `UNEXPECTED:${error instanceof Error ? error.name : typeof error}`
}

/**
 * Whether a failed piece call is worth another attempt: the transport broke, so no answer was ever
 * received and nothing about the key, the budget or the recording is known. Recognised in BOTH
 * shapes it travels in — the raw `TypeError: fetch failed` of a transport nothing mapped, and the
 * named `PROVIDER_NETWORK` the voice input service maps it to, which has already been through the
 * selected model AND the registry's fallback model.
 *
 * Deliberately not `VOICE_PROVIDER_BUSY`: that refusal carries its own bounded retries and its own
 * backoff inside the provider call, and retrying it again here would multiply them.
 */
function pieceNetworkFailure(error: unknown): string | null {
  const direct = networkFailureCauseCode(error)
  if (direct !== null) return direct
  if (!(error instanceof VoiceInputError) || error.code !== 'VOICE_INPUT_PROVIDER_ERROR')
    return null
  const reason = error.details?.reason
  if (reason !== 'PROVIDER_NETWORK') return null
  const cause = error.details?.cause_code
  return typeof cause === 'string' && cause ? cause : 'PROVIDER_NETWORK'
}

/**
 * What a log line may say about a failed piece call: the error's class and the codes behind it.
 * Never a header, never a URL (a provider URL can carry a key), never a payload — a piece's payload
 * is the recording itself.
 */
function pieceCallFailureFacts(error: unknown): Record<string, string | null> {
  const details = error instanceof VoiceInputError ? error.details : null
  const reason = details?.reason
  const causeCode = details?.cause_code
  return {
    error_name: error instanceof Error ? error.name : typeof error,
    error_code: error instanceof VoiceInputError ? error.code : null,
    reason: typeof reason === 'string' ? reason : null,
    cause_code: pieceNetworkFailure(error) ?? (typeof causeCode === 'string' ? causeCode : null),
  }
}

/**
 * ONE piece's model call, retried when the transport broke: at most `PIECE_NETWORK_MAX_ATTEMPTS`
 * attempts, with the `PIECE_NETWORK_BACKOFF_MS` waits between them. EVERY failed attempt is logged —
 * piece, step, attempt, error name, cause code — because the failure this loop exists for was
 * invisible: the job ended as `AUDIO_PRESENTATION_FAILED` / "fetch failed" with no line in the
 * worker log, and the one question nobody could answer afterwards was WHICH call had broken.
 *
 * One attempt is a full `transcribe`, so the registry's fallback model is already inside it. When
 * the attempts are used up the last error is thrown, and the caller makes it this piece's gap —
 * never the run's failure.
 */
async function transcribePieceWithRetry(input: {
  opened: VoiceInputSegmentTranscriber
  bytes: Buffer
  /** 1-based, for the log line. */
  segment: number
  total: number
  tenantId: string
  signal?: AbortSignal
  sleep: (ms: number) => Promise<void>
  /** From the first transport failure on, the run sends one piece at a time. */
  onNetworkFailure: () => void
  /** Read at abort time, so a cancel during the wait reports the run's facts like every other one. */
  completedSegments: () => number
}): Promise<VoiceInputSegmentTranscript> {
  const { opened, bytes, segment, total, tenantId, signal, sleep, onNetworkFailure } = input
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await opened.transcribe({ mime: SEGMENT_MIME, bytes })
    } catch (error) {
      const cause = pieceNetworkFailure(error)
      const retried = cause !== null && attempt < PIECE_NETWORK_MAX_ATTEMPTS
      if (cause !== null) onNetworkFailure()
      console.warn('[long-audio] a piece call failed', {
        tenant_id: tenantId,
        segment,
        total_segments: total,
        step: 'transcribe',
        attempt,
        max_attempts: PIECE_NETWORK_MAX_ATTEMPTS,
        ...pieceCallFailureFacts(error),
        retried,
      })
      if (!retried) throw error
      await sleep(PIECE_NETWORK_BACKOFF_MS[attempt - 1] ?? PIECE_NETWORK_BACKOFF_MS.at(-1) ?? 0)
      // A cancel that arrives during the wait still ends the run instead of becoming a gap.
      throwIfAborted(signal, {
        completed_segments: input.completedSegments(),
        total_segments: total,
      })
    }
  }
}

function mostFrequent(values: Array<string | null>): string | null {
  const counts = new Map<string, number>()
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
  let best: string | null = null
  for (const [value, count] of counts) if (best === null || count > counts.get(best)!) best = value
  return best
}

export class LongAudioTranscriptionService {
  constructor(private readonly deps: LongAudioDependencies = {}) {}

  private get voice() {
    return this.deps.voice ?? voiceInputTranscriptionService
  }

  private get store(): TranscriptStore {
    return (
      this.deps.store ?? {
        read: (input) => assetService.readStoredAudioTranscript(input),
        write: (input) => assetService.persistAudioTranscript(input),
      }
    )
  }

  private get dam(): DerivedFileStore {
    return (
      this.deps.dam ?? {
        list: (input) => assetService.listAudioDerivedAssets(input),
        readText: (input) => assetService.readAudioDerivedText(input),
        store: (input) => assetService.storeAudioDerivedAsset(input),
      }
    )
  }

  private get tools(): AudioTools {
    return (this.deps.tools ??= createFfmpegAudioTools())
  }

  private get sleep(): (ms: number) => Promise<void> {
    return (
      this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    )
  }

  async transcribeAudioAsset(input: TranscribeAudioAssetInput): Promise<AudioAssetTranscript> {
    const tenantId = input.tenantId?.trim()
    const userId = input.userId?.trim()
    if (!tenantId || !userId) {
      throw new Error('Audio transcription requires a tenant and a user.')
    }
    const context: VoiceInputContext = {
      tenantId,
      userId,
      requestId: null,
      jobId: input.jobId ?? null,
    }
    const active = getDatabaseTenantContext()
    // Inside a request the database context is the request's and must be this tenant and user.
    // A background job has none; it gets exactly this tenant and user, never anything wider.
    if (active?.tenantId || active?.userId) {
      if (active.tenantId !== tenantId || active.userId !== userId) {
        throw new VoiceInputError('ASSET_NOT_FOUND', 'Recording not found.')
      }
      return this.run(input, context)
    }
    return runWithDatabaseTenantContext({ tenantId, userId }, () => this.run(input, context))
  }

  private async run(
    input: TranscribeAudioAssetInput,
    context: VoiceInputContext
  ): Promise<AudioAssetTranscript> {
    const { assetId, signal } = input
    const progress = (done: number, total: number) => {
      try {
        input.onProgress?.(done, total)
      } catch {
        // A display callback must not end a paid run.
      }
    }
    throwIfAborted(signal)
    // The access check of the transcription route. Nothing is read or sent before it passes.
    const recording = await this.voice.authorizeRecording(assetId, context)

    const stored = await this.store.read({
      tenantId: context.tenantId,
      assetVersionId: recording.versionId,
    })
    if (stored?.complete && !input.forceFresh) {
      const duration =
        typeof stored.metadata.duration_seconds === 'number'
          ? stored.metadata.duration_seconds
          : recording.durationMs !== null
            ? recording.durationMs / 1000
            : null
      const storedSegments = Array.isArray(stored.metadata.segments)
        ? (stored.metadata.segments as LongAudioSegmentResult[])
        : duration !== null
          ? [{ index: 0, from_seconds: 0, to_seconds: duration, status: 'ok' as const }]
          : []
      if (storedSegments.length > 0) progress(storedSegments.length, storedSegments.length)
      const reused: AudioAssetTranscript = {
        status: 'complete',
        text: stored.text,
        language: stored.language,
        duration_seconds: duration,
        segments: storedSegments,
        missing_ranges: [],
        reused: true,
        dam: null,
      }
      // The transcript file belongs in the DAM also when the transcript was made earlier (a
      // voice note transcribed right after it was saved): an existing file is kept as it is.
      await this.storeTranscriptFile(input, context, recording, reused, false)
      return reused
    }

    // Known to fit from the stored facts alone: no download, no ffmpeg.
    if (
      recording.durationMs !== null &&
      recording.sizeBytes !== null &&
      recording.durationMs / 1000 <= SINGLE_REQUEST_MAX_SECONDS &&
      recording.sizeBytes <= SINGLE_REQUEST_MAX_BYTES
    ) {
      return this.singleRequest(input, context, recording, recording.durationMs / 1000, progress)
    }

    const tempDir = await fs.mkdtemp(
      path.join(this.deps.tempRoot ?? os.tmpdir(), 'sara-long-audio-')
    )
    try {
      const source = path.join(tempDir, 'source')
      const startedAt = Date.now()
      let reportedAt = 0
      const prepared = (event: AudioPreparationEvent) => {
        try {
          input.onPreparation?.(event)
        } catch {
          // A display callback must not end a run.
        }
      }
      prepared({ step: 'download', downloaded_bytes: 0, total_bytes: recording.sizeBytes })
      const sizeBytes = await (this.deps.downloadToFile ?? defaultDownloadToFile)(
        recording.bucket,
        recording.path,
        source,
        signal,
        (downloaded, total) => {
          if (Date.now() - reportedAt < PREPARATION_REPORT_INTERVAL_MS) return
          reportedAt = Date.now()
          prepared({
            step: 'download',
            downloaded_bytes: downloaded,
            total_bytes: total ?? recording.sizeBytes,
          })
        }
      ).catch((error: unknown) => {
        if (signal?.aborted) throw cancelled()
        throw error
      })
      if (!sizeBytes) {
        throw new VoiceInputError('ASSET_NOT_READY', 'The recording has no stored audio yet.')
      }
      const probed = await this.tools.probeDurationSeconds(source, signal)
      if (
        probed !== null &&
        probed <= SINGLE_REQUEST_MAX_SECONDS &&
        sizeBytes <= SINGLE_REQUEST_MAX_BYTES
      ) {
        return await this.singleRequest(input, context, recording, probed, progress)
      }

      const downloadMs = Date.now() - startedAt
      prepared({ step: 'analyse', elapsed_ms: { download: downloadMs } })
      // Where the cuts go. A container that STATES its length is listened to only in short windows
      // around the planned cuts (`CUT_WINDOW_SECONDS`); the whole recording is never decoded for
      // them. A container that states none has to be decoded to learn its length at all, and that
      // pass hears the pauses for free — so it keeps the whole-file way, Opus copy included.
      const wholeFilePass = probed === null || this.tools.detectSilencesInWindow === undefined
      // One decode pass where the tools offer it: pauses and the Opus copy the pieces are cut from.
      const encoded =
        wholeFilePass && this.tools.encodeAndDetectSilences
          ? path.join(tempDir, 'encoded.ogg')
          : null
      const detected = wholeFilePass
        ? encoded
          ? await this.tools.encodeAndDetectSilences!(source, encoded, signal)
          : await this.tools.detectSilences(source, signal)
        : null
      const durationSeconds = probed ?? detected?.decoded_seconds ?? null
      if (durationSeconds === null || durationSeconds <= 0) {
        throw new VoiceInputError(
          'AUDIO_PREPARATION_FAILED',
          'The length of the recording could not be determined.'
        )
      }
      const plan = detected
        ? planAudioSegments({ durationSeconds, silences: detected.silences })
        : (
            await planAudioSegmentsByWindows({
              durationSeconds,
              detectWindow: (from, length) =>
                this.tools.detectSilencesInWindow!(source, from, length, signal),
            })
          ).plan
      const analyseMs = Date.now() - startedAt - downloadMs
      // What an earlier run left in the DAM. The plan is the same for the same file, so a piece
      // is recognised by its exact time range; its stored transcript is not paid for again.
      const earlier = input.forceFresh
        ? { keys: new Set<string>(), texts: new Map<string, string>() }
        : await this.loadEarlierPieces(input, context, recording, plan)
      const everythingStored = plan.every(
        (segment) =>
          earlier.texts.has(segmentKey(segment, 'text')) &&
          earlier.keys.has(segmentKey(segment, 'audio'))
      )
      const segmentDir = path.join(tempDir, 'segments')
      await fs.mkdir(segmentDir)
      prepared({ step: 'split', elapsed_ms: { download: downloadMs, analyse: analyseMs } })
      const files = everythingStored
        ? []
        : await this.encodePieces({ encoded, source, segmentDir, plan, signal })
      prepared({
        step: 'ready',
        elapsed_ms: {
          download: downloadMs,
          analyse: analyseMs,
          split: Date.now() - startedAt - downloadMs - analyseMs,
        },
      })
      if (!everythingStored && files.length !== plan.length) {
        // Never guess which piece belongs to which time range.
        throw new VoiceInputError(
          'AUDIO_PREPARATION_FAILED',
          'The recording was not cut into the planned pieces.',
          { planned_segments: plan.length, written_segments: files.length }
        )
      }
      return await this.transcribeSegments({
        input,
        context,
        recording,
        plan,
        files,
        durationSeconds,
        progress,
        earlier,
        previous: stored,
      })
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** The existing single-request path, unchanged; stores what that path does not store itself. */
  private async singleRequest(
    input: TranscribeAudioAssetInput,
    context: VoiceInputContext,
    recording: VoiceInputRecording,
    durationSeconds: number | null,
    progress: (done: number, total: number) => void
  ): Promise<AudioAssetTranscript> {
    progress(0, 1)
    await input.beforePaidCall?.()
    throwIfAborted(input.signal)
    // Only what the caller named is passed on: `undefined` keeps the voice service's own defaults,
    // so a caller that names nothing behaves exactly as before this parameter existed.
    const options: { compare?: boolean; model?: string | null; coarse_time_marks?: boolean } = {}
    if (input.compare === false) options.compare = false
    const explicitModel = input.model?.trim()
    if (explicitModel) options.model = explicitModel
    if (input.coarse_time_marks === true) options.coarse_time_marks = true
    const transcription = await this.voice.transcribe(
      input.assetId,
      context,
      Object.keys(options).length > 0 ? options : undefined
    )
    const duration =
      durationSeconds ??
      (transcription.audio.duration_ms !== null ? transcription.audio.duration_ms / 1000 : null)
    const result: AudioAssetTranscript = {
      status: 'complete',
      text: transcription.text,
      language: transcription.language,
      duration_seconds: duration,
      segments: [{ index: 0, from_seconds: 0, to_seconds: duration ?? 0, status: 'ok' }],
      missing_ranges: [],
      reused: false,
      dam: null,
    }
    // A Work capture was stored by that path already; every other audio asset is stored here.
    if (transcription.persisted === null) {
      await this.persist(result, {
        context,
        assetId: input.assetId,
        assetVersionId: transcription.asset_version_id,
        provider: transcription.provider,
        model: transcription.model_used,
        selectedModel: transcription.selected_model,
        fallbackUsed: transcription.fallback_used,
        primaryFailureReason: transcription.primary_failure?.reason ?? null,
        startedAt: new Date(transcription.started_at),
        longAudio: false,
      })
    }
    await this.storeTranscriptFile(input, context, recording, result)
    progress(1, 1)
    return result
  }

  /** Stored pieces of this recording version: every key, and the text of the planned pieces. */
  private async loadEarlierPieces(
    input: TranscribeAudioAssetInput,
    context: VoiceInputContext,
    recording: VoiceInputRecording,
    plan: PlannedAudioSegment[]
  ): Promise<{ keys: Set<string>; texts: Map<string, string> }> {
    const keys = new Set<string>()
    const texts = new Map<string, string>()
    try {
      const wanted = new Set(plan.map((segment) => segmentKey(segment, 'text')))
      for (const row of await this.dam.list({
        tenantId: context.tenantId,
        userId: context.userId,
        audioAssetId: input.assetId,
        audioVersionId: recording.versionId,
      })) {
        keys.add(row.key)
        if (!wanted.has(row.key) || texts.has(row.key)) continue
        const text = await this.dam.readText(row)
        if (text !== null) texts.set(row.key, text)
      }
    } catch (error) {
      // Not being able to look means transcribing again, never skipping a piece.
      console.warn('[long-audio] stored pieces could not be read; transcribing all pieces', {
        tenant_id: context.tenantId,
        error_name: error instanceof Error ? error.name : 'unknown',
      })
      return { keys: new Set(), texts: new Map() }
    }
    return { keys, texts }
  }

  /** One derived file into the DAM. A failure is recorded in `dam.errors`, never thrown. */
  private async storeDerived(
    dam: NonNullable<AudioAssetTranscript['dam']>,
    file: Parameters<DerivedFileStore['store']>[0]
  ): Promise<{ asset_id: string; folder_id: string; reused: boolean } | null> {
    try {
      return await this.dam.store(file)
    } catch (error) {
      dam.errors.push(`${file.key}: ${error instanceof Error ? error.message : 'not stored'}`)
      console.warn('[long-audio] a derived file was not stored in the DAM', {
        tenant_id: file.tenantId,
        key: file.key,
        error_name: error instanceof Error ? error.name : 'unknown',
      })
      return null
    }
  }

  /** The complete (or partial, and marked so) transcript as its own DAM file. */
  private async storeTranscriptFile(
    input: TranscribeAudioAssetInput,
    context: VoiceInputContext,
    recording: VoiceInputRecording,
    result: AudioAssetTranscript,
    /** A run that produced the transcript replaces the file; a reused transcript keeps it. */
    replace = true
  ): Promise<void> {
    result.dam ??= {
      transcript_asset_id: null,
      segment_folder_id: null,
      stored_segment_files: 0,
      resumed_segments: 0,
      errors: [],
    }
    const stored = await this.storeDerived(result.dam, {
      tenantId: context.tenantId,
      userId: context.userId,
      audioAssetId: input.assetId,
      audioVersionId: recording.versionId,
      key: 'transcript',
      placement: 'transcript',
      filename: `${safeFileStem(recording.name)}.transcript.md`,
      mime: 'text/markdown',
      bytes: Buffer.from(transcriptFileContent(recording.name, { ...result, dam: null }), 'utf8'),
      description:
        result.status === 'complete'
          ? `Transcript of the recording "${recording.name}".`
          : `Partial transcript of the recording "${recording.name}" (time ranges missing).`,
      // A later run that completes a partial transcript replaces the file.
      replace,
    })
    result.dam.transcript_asset_id = stored?.asset_id ?? null
  }

  /**
   * The plan's pieces as mono 16 kHz Opus files, in PLAN order. Three ways, best first — and the
   * choice between 2 and 3 is the whole preparation-time story:
   *
   * 1. `encoded`: a whole-file Opus copy already exists (a container that stated no length had to
   *    be decoded anyway, and that pass wrote the copy), so the pieces are only cut from it.
   * 2. `encodeSegment`: ONE ffmpeg per piece over its own `-ss/-t` window of the source, at most
   *    `PIECE_ENCODE_CONCURRENCY` at a time. This is the lever. MEASURED on this host (16 cores,
   *    ffmpeg 6.1.1) on a generated 90-minute / 124.6 MB source: the single whole-file re-encode of
   *    way 3 runs one stream and costs ~190 s of the preparation; the same work spread over three
   *    concurrent piece encodes costs far less, because the encode is CPU-bound and the host has
   *    cores idle while one stream runs. Windowed cut-finding ALONE does not remove that cost — it
   *    only moves it out of the `analyse` step into the `split` step, which is why it measured as
   *    ~40 s of a ~235 s preparation and not the ~300 s the task assumed.
   * 3. `splitToSegments`: the single pass — one ffmpeg decoding the whole recording and cutting it
   *    at the planned points. Kept for tools that offer no per-piece encode.
   */
  private async encodePieces(input: {
    /** A whole-file Opus copy, when one was written anyway; the pieces are then only cut from it. */
    encoded: string | null
    source: string
    segmentDir: string
    plan: PlannedAudioSegment[]
    signal?: AbortSignal
  }): Promise<string[]> {
    const { encoded, source, segmentDir, plan, signal } = input
    const cutPoints = plan.slice(0, -1).map((segment) => segment.to_seconds)
    if (encoded) {
      return await this.tools.splitToSegments(encoded, segmentDir, cutPoints, signal, {
        copy: true,
      })
    }
    if (!this.tools.encodeSegment) {
      return await this.tools.splitToSegments(source, segmentDir, cutPoints, signal)
    }
    // Bounded, never an unbounded `Promise.all`: a 90-minute recording is nine concurrent ffmpeg
    // encodes, and nine of them take the cores the heartbeat and the other workers run on. The
    // returned list is in plan order by construction, whatever order the encodes finished in.
    return await runBoundedPool({
      total: plan.length,
      limit: () => PIECE_ENCODE_CONCURRENCY,
      task: async (index) => {
        const segment = plan[index]!
        const output = segmentFilePath(segmentDir, index)
        await this.tools.encodeSegment!(
          source,
          output,
          segment.from_seconds,
          segment.to_seconds,
          signal
        )
        // A seek past the end of a file can exit 0 having written nothing. An empty piece is a
        // preparation failure, never a silently shortened transcript.
        const bytes = await fs.stat(output).then(
          (stats) => stats.size,
          () => 0
        )
        if (bytes <= 0) {
          throw new VoiceInputError(
            'AUDIO_PREPARATION_FAILED',
            'A piece of the recording was not written.',
            {
              segment: index + 1,
              total_segments: plan.length,
              from_seconds: segment.from_seconds,
              to_seconds: segment.to_seconds,
            }
          )
        }
        return output
      },
    })
  }

  private async transcribeSegments(run: {
    input: TranscribeAudioAssetInput
    context: VoiceInputContext
    recording: VoiceInputRecording
    plan: PlannedAudioSegment[]
    files: string[]
    durationSeconds: number
    progress: (done: number, total: number) => void
    earlier: { keys: Set<string>; texts: Map<string, string> }
    previous: Awaited<ReturnType<TranscriptStore['read']>>
  }): Promise<AudioAssetTranscript> {
    const { input, context, recording, plan, files, durationSeconds, progress, earlier } = run
    /** The caller's own model choice for this run; `null` = the workspace's voice input model. */
    const explicitModel = input.model?.trim() || null
    const total = plan.length
    const startedAt = new Date()
    const readFile = this.deps.readFile ?? ((file: string) => fs.readFile(file))
    // Opened for the first piece that needs a model: a run that only reads stored pieces needs
    // neither a selected model nor a key. Pieces run in parallel, so the opening is SHARED — one
    // transcriber per run, never one per piece in flight.
    let transcriber: VoiceInputSegmentTranscriber | null = null
    let opening: Promise<VoiceInputSegmentTranscriber> | null = null
    const openTranscriber = (): Promise<VoiceInputSegmentTranscriber> => {
      if (transcriber) return Promise.resolve(transcriber)
      opening ??= this.voice
        .openSegmentTranscriber(
          input.assetId,
          context,
          recording,
          explicitModel ? { model: explicitModel } : undefined
        )
        .then(
          (opened) => {
            transcriber = opened
            return opened
          },
          (error) => {
            // A failed opening is not cached; the next piece tries again, as it did before.
            opening = null
            throw error
          }
        )
      return opening
    }
    const dam: NonNullable<AudioAssetTranscript['dam']> | null = {
      transcript_asset_id: null,
      segment_folder_id: null,
      stored_segment_files: 0,
      resumed_segments: 0,
      errors: [],
    }
    const derived = {
      tenantId: context.tenantId,
      userId: context.userId,
      audioAssetId: input.assetId,
      audioVersionId: recording.versionId,
      placement: 'segment' as const,
    }
    const keep = async (file: {
      key: string
      filename: string
      mime: string
      bytes: Buffer
      description: string
    }) => {
      if (!dam || earlier.keys.has(file.key)) return
      const stored = await this.storeDerived(dam, { ...derived, ...file })
      if (!stored) return
      dam.segment_folder_id = stored.folder_id
      if (!stored.reused) dam.stored_segment_files += 1
    }

    type PieceOutcome = {
      text: string | null
      language: string | null
      model: string | null
      fallbackUsed: boolean
      primaryFailureReason: string | null
      reason: string | null
    }
    // Filled BY INDEX as the pieces come back, in whatever order they do: the transcript's order is
    // the plan's, never the arrival order.
    const pieces: Array<PieceOutcome | null> = new Array<PieceOutcome | null>(total).fill(null)
    let runEnding: VoiceInputError | null = null
    /**
     * The first piece that stayed busy after the provider call's own retries — or that lost the
     * transport after all of ITS attempts — drops the rest of this run to one piece at a time:
     * whatever strained the provider or the wire is not answered by offering it more of the same at
     * the same moment. One flag for both classes, because the answer is the same and only the reason
     * differs (`sequentialReason`, logged so the next occurrence says which it was).
     */
    let sequentialAfterStrain = false
    let sequentialReason: 'provider_busy' | 'network' | null = null
    const goSequential = (reason: 'provider_busy' | 'network'): void => {
      if (sequentialAfterStrain) return
      sequentialAfterStrain = true
      sequentialReason = reason
    }
    /** Piece 0 has settled. Until it has, piece 0 is the only one in flight — see `limit` below. */
    let probeSettled = false
    /** Pieces that settled with an outcome. A piece stopped by a cancel has none and is not counted. */
    let done = 0

    /**
     * One piece: its audio file into the DAM, then its transcript — read from the DAM or paid for.
     * Answers whether the piece settled with an outcome; the caller does the counting, so a piece
     * that throws is counted exactly once and by the code that saw the throw.
     */
    const runPiece = async (index: number): Promise<boolean> => {
      const segment = plan[index]!
      const range = `${formatTimeMark(segment.from_seconds)}-${formatTimeMark(segment.to_seconds)}`
      let settled = false
      // The caller's word comes first: after a cancel no further piece is sent to a model. Both
      // abort checks stay OUTSIDE the try below, so a stop ends the run instead of becoming a gap.
      await input.beforePaidCall?.()
      throwIfAborted(input.signal, { completed_segments: done, total_segments: total })
      try {
        const bytes = files[index] ? await readFile(files[index]!) : null
        if (bytes) {
          await keep({
            key: segmentKey(segment, 'audio'),
            filename: segmentFilename(segment, 'ogg'),
            mime: SEGMENT_MIME,
            bytes,
            description: `Piece ${index + 1} of ${total} ${range} of the recording "${recording.name}".`,
          })
        }
        const storedText = earlier.texts.get(segmentKey(segment, 'text'))
        if (storedText !== undefined) {
          // Transcribed by an earlier run and kept in the DAM: no model call.
          if (dam) dam.resumed_segments += 1
          pieces[index] = {
            text: storedText,
            language: null,
            model: null,
            fallbackUsed: false,
            primaryFailureReason: null,
            reason: null,
          }
          return true
        }
        if (!bytes) {
          throw new VoiceInputError(
            'AUDIO_PREPARATION_FAILED',
            'A piece of the recording has no audio file.'
          )
        }
        const opened = await openTranscriber()
        // Checked AGAIN here, immediately before the paid call. With pieces in flight, the check at
        // the top of this function is a whole DAM write old by the time the model is asked; this is
        // what makes "no paid call starts after a cancel" hold while pieces run in parallel.
        throwIfAborted(input.signal, { completed_segments: done, total_segments: total })
        const piece = await transcribePieceWithRetry({
          opened,
          bytes,
          segment: index + 1,
          total,
          tenantId: context.tenantId,
          signal: input.signal,
          sleep: this.sleep,
          onNetworkFailure: () => goSequential('network'),
          completedSegments: () => done,
        })
        pieces[index] = {
          text: piece.text,
          language: piece.language,
          model: piece.model,
          fallbackUsed: piece.fallback_used,
          primaryFailureReason: piece.primary_failure?.reason ?? null,
          reason: null,
        }
        settled = true
        await keep({
          key: segmentKey(segment, 'text'),
          filename: segmentFilename(segment, 'txt'),
          mime: 'text/plain',
          bytes: Buffer.from(piece.text, 'utf8'),
          description: `Transcript of piece ${index + 1} of ${total} ${range} of the recording "${recording.name}".`,
        })
      } catch (error) {
        // A cancel is the caller's word about the RUN, never this piece's failure: it ends the run
        // instead of leaving a gap behind, and the pool stops starting pieces the moment it lands.
        if (error instanceof VoiceInputError && error.code === 'VOICE_INPUT_CANCELLED') throw error
        if (error instanceof VoiceInputError && RUN_ENDING_CODES.has(error.code)) {
          // Asking for the next piece would fail the same way: no new piece is started, the ones
          // already in flight are finished (they are paid for), and the run ends as the typed
          // failure it is. The FIRST such error keeps its identity — that is the budget contract.
          // Not counted as completed: it produced no transcript, and the progress line must not
          // claim a piece that came back with nothing.
          runEnding ??= error
          return false
        }
        // EVERYTHING else is this piece's gap, never the run's failure: a named refusal the fallback
        // model could not answer either, a transport failure that survived all
        // `PIECE_NETWORK_MAX_ATTEMPTS` attempts, or an error this file cannot name at all. The other
        // pieces are not affected — a gap is named, never a reason to drop the rest. This branch
        // used to read "anything this file cannot name is not turned into a gap" and rethrow it,
        // which is exactly how ONE piece's broken socket failed the whole job (job `79aea1a4`:
        // "fetch failed", 0 of 9 pieces kept, no log line).
        if (pieceNetworkFailure(error) !== null) goSequential('network')
        if (error instanceof VoiceInputError && error.code === 'VOICE_PROVIDER_BUSY')
          goSequential('provider_busy')
        pieces[index] = {
          text: null,
          language: null,
          model: null,
          fallbackUsed: false,
          primaryFailureReason: null,
          reason: missingReasonOf(error),
        }
        settled = true
        const facts = pieceCallFailureFacts(error)
        console.warn('[long-audio] a piece was not transcribed; the result will be partial', {
          tenant_id: context.tenantId,
          segment: index + 1,
          total_segments: total,
          code: facts.error_code,
          reason: facts.reason,
          error_name: facts.error_name,
          cause_code: facts.cause_code,
          sequential_after_busy: sequentialAfterStrain,
          sequential_reason: sequentialReason,
        })
      }
      return settled
    }

    progress(0, total)
    await runBoundedPool<void>({
      total,
      limit: () => {
        // A run-ending refusal already happened: start nothing new, let what is in flight settle.
        if (runEnding !== null) return 0
        // THE PROBE. Piece 0 runs ALONE, and two pinned contracts are the reason:
        // - a budget or key refusal on the first piece is then the WHOLE story: nothing else was
        //   paid for, nothing is stored, and the caller gets that very error object back;
        // - a cancel that arrives while piece 0 runs is seen before any other paid call starts.
        // With three pieces in flight from the start, both are settled by a race instead. The rest
        // of the run is parallel; one probe out of nine pieces is what the contracts cost.
        if (!probeSettled) return 1
        return sequentialAfterStrain ? 1 : TRANSCRIPTION_CONCURRENCY
      },
      task: async (index) => {
        let settled = false
        try {
          settled = await runPiece(index)
        } catch (error) {
          // A typed failure OF THE RUN — a cancel, a budget or a key refusal — stays one: the
          // probe contract above is that the caller gets that very error object back.
          if (error instanceof VoiceInputError) throw error
          // Nothing else may reject the pool, so no piece's error can end the run any more. The
          // pieces in flight are paid for and the recording is not shorter for one broken call:
          // this is the last net under the run, for an error thrown OUTSIDE `runPiece`'s own try (a
          // plan lookup, a file read) rather than inside it, and it lands as that piece's gap.
          console.warn('[long-audio] a piece failed with an unnamed error; kept as a gap', {
            tenant_id: context.tenantId,
            segment: index + 1,
            total_segments: total,
            step: 'piece',
            ...pieceCallFailureFacts(error),
          })
          pieces[index] ??= {
            text: null,
            language: null,
            model: null,
            fallbackUsed: false,
            primaryFailureReason: null,
            reason: missingReasonOf(error),
          }
          settled = true
        } finally {
          if (index === 0) probeSettled = true
        }
        // Counted HERE, not inside `runPiece`, so a piece that threw is counted once and by the code
        // that saw the throw; a piece stopped by a cancel settles with nothing and is not counted.
        if (settled) {
          done += 1
          progress(done, total)
        }
      },
    })
    // `transcriber` and `runEnding` are written from INSIDE `runPiece` and `openTranscriber`, so on
    // this path the compiler's flow analysis only ever sees their `null` initialiser and narrows
    // them — and anything assigned from them — to `never`. Reading each through a function returns
    // its DECLARED type instead, which is what they actually hold at runtime: the transcriber the
    // run opened, and the refusal that ended it.
    const readTranscriber = (): VoiceInputSegmentTranscriber | null => transcriber
    const readRunEnding = (): VoiceInputError | null => runEnding
    const openedTranscriber = readTranscriber()
    const endedWith = readRunEnding()
    // A run that had to stop leaves every piece it did not reach as a named gap as well.
    const notAttempted = endedWith ? `NOT_ATTEMPTED:${missingReason(endedWith)}` : 'NOT_ATTEMPTED'
    const outcomes: PieceOutcome[] = pieces.map(
      (piece) =>
        piece ?? {
          text: null,
          language: null,
          model: null,
          fallbackUsed: false,
          primaryFailureReason: null,
          reason: notAttempted,
        }
    )

    // Pieces read from the DAM carry no model facts; those come from the earlier stored run.
    const previousFact = (key: string): string | null => {
      const value = run.previous?.metadata?.[key]
      return typeof value === 'string' && value ? value : null
    }
    const previousLanguage = run.previous?.language ?? null
    const delivered = outcomes.filter((piece) => piece.text !== null)
    if (delivered.length === 0) {
      if (endedWith) throw endedWith
      // Nothing at all came back: there is no transcript, partial or otherwise.
      throw new VoiceInputError(
        'VOICE_INPUT_PROVIDER_ERROR',
        'None of the pieces of the recording could be transcribed.',
        {
          reason: 'ALL_SEGMENTS_FAILED',
          total_segments: total,
          missing_ranges: plan.map((segment, index) => ({
            from_seconds: segment.from_seconds,
            to_seconds: segment.to_seconds,
            reason: outcomes[index]!.reason ?? 'UNKNOWN',
          })),
        }
      )
    }

    const missingRanges: LongAudioMissingRange[] = plan
      .filter((_, index) => outcomes[index]!.text === null)
      .map((segment) => ({
        from_seconds: segment.from_seconds,
        to_seconds: segment.to_seconds,
        reason: outcomes[segment.index]!.reason ?? 'UNKNOWN',
      }))
    const result: AudioAssetTranscript = {
      status: missingRanges.length === 0 ? 'complete' : 'partial',
      text: joinSegmentTranscripts(
        plan.map((segment, index) => ({
          from_seconds: segment.from_seconds,
          to_seconds: segment.to_seconds,
          text: outcomes[index]!.text,
        }))
      ),
      language: mostFrequent(delivered.map((piece) => piece.language)) ?? previousLanguage,
      duration_seconds: round3(durationSeconds),
      segments: plan.map((segment, index) => ({
        index: segment.index,
        from_seconds: segment.from_seconds,
        to_seconds: segment.to_seconds,
        status: outcomes[index]!.text === null ? ('missing' as const) : ('ok' as const),
      })),
      missing_ranges: missingRanges,
      reused: false,
      dam,
    }
    const firstFallback = delivered.find((piece) => piece.fallbackUsed)
    const persistInput = {
      context,
      assetId: input.assetId,
      assetVersionId: recording.versionId,
      provider: openedTranscriber?.provider ?? previousFact('provider') ?? 'unknown',
      model:
        mostFrequent(delivered.map((piece) => piece.model)) ??
        openedTranscriber?.selected_model ??
        previousFact('model') ??
        'unknown',
      selectedModel:
        openedTranscriber?.selected_model ??
        previousFact('selected_model') ??
        previousFact('model') ??
        'unknown',
      fallbackUsed: firstFallback !== undefined,
      primaryFailureReason: firstFallback?.primaryFailureReason ?? null,
      startedAt,
      longAudio: true,
    }

    if (endedWith) {
      // What was already paid for is kept as a partial transcript; the run still ends as the
      // typed failure it is (key, quota, billing, budget, withdrawn permission).
      let persisted = false
      if (!input.forceFresh) {
        persisted = true
        try {
          await this.persist(result, persistInput)
        } catch {
          persisted = false
        }
      }
      if (persisted) await this.storeTranscriptFile(input, context, recording, result)
      throw new VoiceInputError(endedWith.code, endedWith.message, {
        ...(endedWith.details ?? {}),
        partial_transcript: {
          persisted,
          completed_segments: delivered.length,
          total_segments: total,
          missing_ranges: missingRanges,
        },
      })
    }
    if (input.forceFresh && result.status !== 'complete') {
      // A requested fresh run never replaces a prior complete transcript with a partial one.
      result.persisted = false
      return result
    }
    await this.persist(result, persistInput)
    await this.storeTranscriptFile(input, context, recording, result)
    return result
  }

  private async persist(
    result: AudioAssetTranscript,
    input: {
      context: VoiceInputContext
      assetId: string
      assetVersionId: string
      provider: string
      model: string
      selectedModel: string
      fallbackUsed: boolean
      primaryFailureReason: string | null
      startedAt: Date
      longAudio: boolean
    }
  ): Promise<void> {
    try {
      await this.store.write({
        tenantId: input.context.tenantId,
        userId: input.context.userId,
        assetId: input.assetId,
        assetVersionId: input.assetVersionId,
        text: result.text,
        language: result.language,
        provider: input.provider,
        model: input.model,
        selectedModel: input.selectedModel,
        fallbackUsed: input.fallbackUsed,
        primaryFailureReason: input.primaryFailureReason,
        requestId: input.context.requestId ?? null,
        startedAt: input.startedAt,
        coverage: result.status,
        ...(input.longAudio
          ? {
              longAudio: {
                durationSeconds: result.duration_seconds,
                segments: result.segments,
                missingRanges: result.missing_ranges,
              },
            }
          : {}),
      })
    } catch (error) {
      // Same rule as the single-request path: the paid transcript travels in the error.
      throw new VoiceInputError(
        'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED',
        'The recording was transcribed, but the transcript could not be stored.',
        { reason: error instanceof Error ? error.name : 'unknown', transcript: result }
      )
    }
  }
}

export const longAudioTranscriptionService = new LongAudioTranscriptionService()

/**
 * The one entry point for tools and jobs: the transcript of an audio asset of `userId`, whatever
 * its length. Access is decided by the same check as the transcription route.
 */
export function transcribeAudioAsset(
  input: TranscribeAudioAssetInput
): Promise<AudioAssetTranscript> {
  return longAudioTranscriptionService.transcribeAudioAsset(input)
}
