import { describe, expect, it, vi } from 'vitest'

// Collaborators that read the process environment or open connections on import. Everything the
// service uses is injected below, so the module graph only has to load.
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../lib/auth', () => ({ getSupabaseServiceClient: () => ({}) }))
vi.mock('../AssetService', () => ({ assetService: {} }))
vi.mock('../ProviderEgressPolicyService', () => ({ providerEgressPolicyService: {} }))
vi.mock('../TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../TenantSettingsService', () => ({ tenantSettingsService: {} }))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({}) },
}))
import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  CUT_WINDOW_SECONDS,
  LongAudioTranscriptionService,
  PIECE_ENCODE_CONCURRENCY,
  PIECE_NETWORK_BACKOFF_MS,
  PIECE_NETWORK_MAX_ATTEMPTS,
  SINGLE_REQUEST_MAX_BYTES,
  TRANSCRIPTION_CONCURRENCY,
  formatTimeMark,
  joinSegmentTranscripts,
  planAudioSegments,
  planAudioSegmentsByWindows,
  type AudioSilence,
  type AudioTools,
} from './LongAudioTranscriptionService'
import { VoiceInputError } from './VoiceInputTranscriptionService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const ASSET = '00000000-0000-4000-8000-000000000003'

const lengths = (segments: Array<{ from_seconds: number; to_seconds: number }>) =>
  segments.map((segment) => segment.to_seconds - segment.from_seconds)

describe('planAudioSegments', () => {
  it('hard-cuts 25 minutes without pauses into 600 / 600 / 300 s', () => {
    const plan = planAudioSegments({ durationSeconds: 1500 })
    expect(lengths(plan)).toEqual([600, 600, 300])
    expect(plan.map((segment) => segment.cut)).toEqual(['hard', 'hard', 'end'])
    expect(plan[0]).toMatchObject({ index: 0, from_seconds: 0, to_seconds: 600 })
    expect(plan[2]).toMatchObject({ index: 2, from_seconds: 1200, to_seconds: 1500 })
  })

  it('cuts in the middle of the pause closest to the boundary', () => {
    const silences: AudioSilence[] = [
      { start_seconds: 100, end_seconds: 104 }, // outside every window
      { start_seconds: 575, end_seconds: 577 },
      { start_seconds: 589, end_seconds: 591 }, // closest to 600
      { start_seconds: 1215, end_seconds: 1217 }, // 590 + 600 = 1190 -> 26 s away, in window
    ]
    const plan = planAudioSegments({ durationSeconds: 1840, silences })
    expect(plan.map((segment) => segment.to_seconds)).toEqual([590, 1216, 1840])
    expect(plan.map((segment) => segment.cut)).toEqual(['silence', 'silence', 'end'])
  })

  it('cuts exactly at the boundary when it lies inside a long pause', () => {
    const plan = planAudioSegments({
      durationSeconds: 1500,
      silences: [{ start_seconds: 0, end_seconds: 1500 }],
    })
    expect(plan.map((segment) => segment.to_seconds)).toEqual([600, 1200, 1500])
    expect(plan.map((segment) => segment.cut)).toEqual(['silence', 'silence', 'end'])
  })

  it('ignores a pause outside the window and keeps a short remainder in the last piece', () => {
    const plan = planAudioSegments({
      durationSeconds: 1225,
      silences: [{ start_seconds: 540, end_seconds: 542 }],
    })
    // 541 is 59 s from 600: hard cut. The remaining 625 s (<= 630) stay one piece.
    expect(plan.map((segment) => segment.to_seconds)).toEqual([600, 1225])
    expect(plan.map((segment) => segment.cut)).toEqual(['hard', 'end'])
  })

  it('covers the whole length without gaps or overlaps for 90 minutes', () => {
    const plan = planAudioSegments({ durationSeconds: 5400 })
    expect(plan).toHaveLength(9)
    expect(plan[0]!.from_seconds).toBe(0)
    expect(plan.at(-1)!.to_seconds).toBe(5400)
    for (let index = 1; index < plan.length; index += 1)
      expect(plan[index]!.from_seconds).toBe(plan[index - 1]!.to_seconds)
  })

  it('returns one piece for a short recording and none for an unknown length', () => {
    expect(planAudioSegments({ durationSeconds: 120 })).toEqual([
      { index: 0, from_seconds: 0, to_seconds: 120, cut: 'end' },
    ])
    expect(planAudioSegments({ durationSeconds: Number.NaN })).toEqual([])
  })
})

describe('planAudioSegmentsByWindows', () => {
  it('listens in one short window per planned cut and cuts in the pause it hears there', async () => {
    const heard: Array<[number, number]> = []
    const { plan, windows } = await planAudioSegmentsByWindows({
      durationSeconds: 5400,
      detectWindow: async (from, length) => {
        heard.push([from, length])
        // A pause ending exactly at the middle of the window, i.e. at the planned cut.
        const middle = from + length / 2
        return [{ start_seconds: middle - 2, end_seconds: middle }]
      },
    })
    // 90 minutes at a 600 s target: 8 planned cuts, so 8 windows — never one pass over the file.
    expect(windows).toBe(8)
    expect(heard).toHaveLength(8)
    expect(heard.every(([, length]) => length === CUT_WINDOW_SECONDS)).toBe(true)
    // Every window stays inside the recording, centred on its cut.
    expect(heard[0]).toEqual([590, CUT_WINDOW_SECONDS])
    expect(plan).toHaveLength(9)
    expect(plan.slice(0, -1).every((segment) => segment.cut === 'silence')).toBe(true)
    expect(plan.at(-1)!.cut).toBe('end')
    // The whole length, no gap and no overlap — the same invariant the whole-file plan keeps.
    expect(plan[0]!.from_seconds).toBe(0)
    expect(plan.at(-1)!.to_seconds).toBe(5400)
    for (let index = 1; index < plan.length; index += 1)
      expect(plan[index]!.from_seconds).toBe(plan[index - 1]!.to_seconds)
  })

  it('hard-cuts a window that hears no pause, and decodes nothing at all for one piece', async () => {
    const windows: number[] = []
    const noPauses = await planAudioSegmentsByWindows({
      durationSeconds: 1500,
      detectWindow: async (from) => {
        windows.push(from)
        return []
      },
    })
    expect(noPauses.plan.map((segment) => segment.to_seconds)).toEqual([600, 1200, 1500])
    expect(noPauses.plan.map((segment) => segment.cut)).toEqual(['hard', 'hard', 'end'])
    expect(noPauses.windows).toBe(2)
    expect(windows).toEqual([590, 1190])

    // A recording that fits in one piece needs no cut, so it must not be decoded even once.
    const onePiece = await planAudioSegmentsByWindows({
      durationSeconds: 540,
      detectWindow: async () => {
        throw new Error('a recording that needs no cut must not be decoded')
      },
    })
    expect(onePiece).toEqual({
      plan: [{ index: 0, from_seconds: 0, to_seconds: 540, cut: 'end' }],
      silences: [],
      windows: 0,
    })
  })

  it('a pause heard at one cut is never reached for by another', async () => {
    // One loud pause right at the FIRST cut only. Every later window hears nothing, so the later
    // cuts stay hard: a window's pauses decide its own cut and nobody else's.
    const { plan } = await planAudioSegmentsByWindows({
      durationSeconds: 2400,
      detectWindow: async (from) => (from < 600 ? [{ start_seconds: 605, end_seconds: 609 }] : []),
    })
    expect(plan.map((segment) => segment.to_seconds)).toEqual([607, 1207, 1807, 2400])
    expect(plan.map((segment) => segment.cut)).toEqual(['silence', 'hard', 'hard', 'end'])
  })
})

describe('joinSegmentTranscripts', () => {
  it('prefixes every piece with its start time and names a missing piece', () => {
    expect(formatTimeMark(3725.9)).toBe('[01:02:05]')
    expect(
      joinSegmentTranscripts([
        { from_seconds: 0, to_seconds: 590, text: ' Guten Morgen. ' },
        { from_seconds: 590, to_seconds: 1200, text: null },
        { from_seconds: 1200, to_seconds: 1500, text: 'Bis morgen.' },
      ])
    ).toBe(
      '[00:00:00] Guten Morgen.\n\n[00:09:50] [MISSING 00:09:50-00:20:00]\n\n[00:20:00] Bis morgen.'
    )
  })
})

const recording = {
  versionId: 'version-1',
  isWorkCapture: false,
  mime: 'audio/mp3',
  bucket: 'assets',
  path: 't/a/v1/meeting.mp3',
  durationMs: null as number | null,
  sizeBytes: (60 * 1024 * 1024) as number | null,
  name: 'Jour fixe',
}

function singleTranscription(overrides: Record<string, unknown> = {}): any {
  return {
    asset_id: ASSET,
    asset_version_id: 'version-1',
    request_id: null,
    started_at: '2026-10-09T08:00:00.000Z',
    text: 'kurze Notiz',
    language: 'de',
    provider: 'google',
    model: 'gemini-3.8-flash',
    model_used: 'gemini-3.8-flash',
    selected_model: 'gemini-3.8-flash',
    fallback_used: false,
    primary_failure: null,
    audio: { mime: 'audio/mp3', size_bytes: 1000, duration_ms: null },
    persisted: null,
    ...overrides,
  }
}

function build(
  options: {
    recording?: Partial<typeof recording>
    stored?: { text: string; language: string | null; complete: boolean; metadata: any } | null
    durationSeconds?: number | null
    downloadedBytes?: number
    silences?: AudioSilence[]
    /** Per piece (by index): a text, or an error to throw. */
    pieces?: Array<string | Error>
    onPiece?: (index: number) => void
    single?: any
    singleError?: Error
    writeFails?: boolean
    /** Derived files an earlier run left in the DAM: key -> text (`null` = an audio file). */
    damStored?: Record<string, string | null>
    damFailsFor?: (key: string) => boolean
    /** Audio tools added or overridden for one test, e.g. the windowed and per-piece-encode paths. */
    extraTools?: Partial<AudioTools>
    /** Holds the provider stand-in open per piece, so a test can watch what is in flight. */
    pieceDelayMs?: number
    /**
     * Fail the model call of ONE piece for its first `times` calls, found by name or by part of one:
     * the split path hands the model the piece file name (`piece-2`), the windowed path its encoded
     * output path (`segment_0002.ogg`, 0-based). Keyed by piece and not by call order, because a
     * retried piece calls the transport more than once and the ordinal then no longer says which
     * piece it was.
     */
    pieceCallFails?: Record<string, { error: Error; times: number }>
  } = {}
) {
  const calls = {
    single: 0,
    opened: 0,
    pieces: [] as string[],
    writes: [] as any[],
    downloads: 0,
    probes: 0,
    splits: [] as number[][],
    tempDirs: [] as string[],
    writeContext: null as unknown,
    damLists: 0,
    damStores: [] as any[],
    piecesInFlight: 0,
    maxPiecesInFlight: 0,
    /** Pieces in flight when the FIRST piece was asked for: 1 pins the probe the contracts need. */
    firstPieceInFlight: 0,
    /** Model calls per piece file name, retries included: what a retry costs, measured. */
    pieceAttempts: {} as Record<string, number>,
    /** The waits the service asked for between two attempts at one piece. */
    sleeps: [] as number[],
  }
  const service = new LongAudioTranscriptionService({
    voice: {
      authorizeRecording: async () => ({ ...recording, ...(options.recording ?? {}) }),
      openSegmentTranscriber: async () => {
        calls.opened += 1
        return {
          selected_model: 'gemini-3.8-flash',
          provider: 'google',
          transcribe: async ({ mime, bytes }) => {
            calls.piecesInFlight += 1
            calls.maxPiecesInFlight = Math.max(calls.maxPiecesInFlight, calls.piecesInFlight)
            const key = bytes.toString('utf8')
            // Counted by the piece's own file NAME, so both cutting paths report the same keys.
            const name = path.basename(key)
            const attempt = (calls.pieceAttempts[name] = (calls.pieceAttempts[name] ?? 0) + 1)
            // A staged transport failure lands BEFORE anything is recorded as a call, so
            // `calls.pieces` keeps meaning "the calls that reached the model, in order". It also
            // leaves the in-flight counter the way the `finally` below would have.
            const stagedName = Object.keys(options.pieceCallFails ?? {}).find((staged) =>
              key.includes(staged)
            )
            const staged = stagedName ? options.pieceCallFails![stagedName] : undefined
            if (staged && attempt <= staged.times) {
              calls.piecesInFlight -= 1
              throw staged.error
            }
            const index = calls.pieces.length
            if (index === 0) calls.firstPieceInFlight = calls.piecesInFlight
            try {
              calls.pieces.push(`${mime}:${bytes.toString('utf8')}`)
              options.onPiece?.(index)
              const piece = (options.pieces ?? [])[index] ?? `Teil ${index + 1}`
              if (piece instanceof Error) throw piece
              if (options.pieceDelayMs)
                await new Promise((resolve) => setTimeout(resolve, options.pieceDelayMs))
              return {
                text: piece,
                language: 'de',
                usage: null,
                provider: 'google',
                model: 'gemini-3.8-flash',
                selected_model: 'gemini-3.8-flash',
                fallback_used: false,
                primary_failure: null,
                provider_attempts: 1,
              }
            } finally {
              calls.piecesInFlight -= 1
            }
          },
        }
      },
      transcribe: async () => {
        calls.single += 1
        if (options.singleError) throw options.singleError
        return options.single ?? singleTranscription()
      },
    },
    store: {
      read: async () => options.stored ?? null,
      write: (async (input: any) => {
        calls.writeContext = getDatabaseTenantContext()
        if (options.writeFails) throw new Error('db down')
        calls.writes.push(input)
        return {} as any
      }) as any,
    },
    dam: {
      list: async () => {
        calls.damLists += 1
        return Object.keys(options.damStored ?? {}).map((key) => ({
          key,
          asset_id: `asset-${key}`,
          asset_version_id: `version-${key}`,
          mime: key.endsWith(':text') ? 'text/plain' : 'audio/ogg',
          storage_bucket: 'assets',
          storage_path: key,
        }))
      },
      readText: async (row) => (options.damStored ?? {})[row.storage_path] ?? null,
      store: async (file) => {
        if (options.damFailsFor?.(file.key)) throw new Error('storage unavailable')
        calls.damStores.push(file)
        return {
          asset_id: `new-${file.key}`,
          folder_id: file.placement === 'segment' ? 'folder-pieces' : 'folder-root',
          reused: false,
        }
      },
    },
    tools: {
      probeDurationSeconds: async () => {
        calls.probes += 1
        return options.durationSeconds === undefined ? 1500 : options.durationSeconds
      },
      detectSilences: async () => ({ silences: options.silences ?? [], decoded_seconds: 1500 }),
      splitToSegments: async (_file, outputDir, cutPoints) => {
        calls.splits.push(cutPoints)
        calls.tempDirs.push(path.dirname(outputDir))
        return Array.from({ length: cutPoints.length + 1 }, (_, index) => `piece-${index}`)
      },
      ...(options.extraTools ?? {}),
    },
    downloadToFile: async () => {
      calls.downloads += 1
      return options.downloadedBytes ?? 60 * 1024 * 1024
    },
    readFile: async (file) => Buffer.from(file),
    sleep: async (ms) => {
      calls.sleeps.push(ms)
    },
    tempRoot: os.tmpdir(),
  })
  const progress: Array<[number, number]> = []
  const run = (signal?: AbortSignal, forceFresh = false) =>
    service.transcribeAudioAsset({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
      signal,
      forceFresh,
      onProgress: (done, total) => progress.push([done, total]),
    })
  return { run, calls, progress }
}

async function failure(run: () => Promise<unknown>): Promise<VoiceInputError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(VoiceInputError)
    return error as VoiceInputError
  }
  throw new Error('expected a VoiceInputError')
}

describe('LongAudioTranscriptionService', () => {
  it('cuts a 25-minute recording, transcribes the pieces in order and joins them', async () => {
    const harness = build({ silences: [{ start_seconds: 589, end_seconds: 591 }] })
    const result = await harness.run()
    expect(harness.calls.splits).toEqual([[590, 1190]])
    expect(harness.calls.pieces).toEqual([
      'audio/ogg:piece-0',
      'audio/ogg:piece-1',
      'audio/ogg:piece-2',
    ])
    expect(result).toEqual({
      status: 'complete',
      text: '[00:00:00] Teil 1\n\n[00:09:50] Teil 2\n\n[00:19:50] Teil 3',
      language: 'de',
      duration_seconds: 1500,
      segments: [
        { index: 0, from_seconds: 0, to_seconds: 590, status: 'ok' },
        { index: 1, from_seconds: 590, to_seconds: 1190, status: 'ok' },
        { index: 2, from_seconds: 1190, to_seconds: 1500, status: 'ok' },
      ],
      missing_ranges: [],
      reused: false,
      dam: {
        transcript_asset_id: 'new-transcript',
        segment_folder_id: 'folder-pieces',
        stored_segment_files: 6,
        resumed_segments: 0,
        errors: [],
      },
    })
    // In the DAM: each piece as audio and as text in the pieces folder, then the transcript.
    // UPDATED for parallel pieces (task 12b).
    //   OLD expectation (sequential run): one piece at a time, so the stores interleaved per piece
    //     — audio1, text1, audio2, text2, audio3, text3.
    //   NEW expectation: piece 1 is the run's probe and still stores alone; pieces 2 and 3 then run
    //     at TRANSCRIPTION_CONCURRENCY, so both of their audios are stored before either transcript
    //     comes back — audio1, text1, audio2, audio3, text2, text3.
    // Only the ARRIVAL ORDER of the DAM writes moved. The keys, the file names and the transcript's
    // own order are unchanged: the transcript is assembled by plan index, never by arrival.
    expect(
      harness.calls.damStores.map((file) => [file.placement, file.key, file.filename])
    ).toEqual([
      ['segment', 'segment:0-590000:audio', 'segment-01_00-00-00.ogg'],
      ['segment', 'segment:0-590000:text', 'segment-01_00-00-00.txt'],
      ['segment', 'segment:590000-1190000:audio', 'segment-02_00-09-50.ogg'],
      ['segment', 'segment:1190000-1500000:audio', 'segment-03_00-19-50.ogg'],
      ['segment', 'segment:590000-1190000:text', 'segment-02_00-09-50.txt'],
      ['segment', 'segment:1190000-1500000:text', 'segment-03_00-19-50.txt'],
      ['transcript', 'transcript', 'Jour fixe.transcript.md'],
    ])
    const transcriptFile = harness.calls.damStores.at(-1)
    expect(transcriptFile).toMatchObject({
      audioAssetId: ASSET,
      audioVersionId: 'version-1',
      mime: 'text/markdown',
      replace: true,
    })
    expect(transcriptFile.bytes.toString('utf8')).toBe(
      '# Transkript: Jour fixe\n\n- Status: complete\n- Language: de\n- Duration: 00:25:00\n\n' +
        '[00:00:00] Teil 1\n\n[00:09:50] Teil 2\n\n[00:19:50] Teil 3\n'
    )
    expect(harness.calls.damStores[1].bytes.toString('utf8')).toBe('Teil 1')
    expect(harness.progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ])
    expect(harness.calls.single).toBe(0)
    // Stored once, as complete, for a non-capture asset, inside this tenant/user context.
    expect(harness.calls.writes).toHaveLength(1)
    expect(harness.calls.writes[0]).toMatchObject({
      tenantId: TENANT,
      userId: USER,
      assetId: ASSET,
      assetVersionId: 'version-1',
      text: result.text,
      coverage: 'complete',
      model: 'gemini-3.8-flash',
      longAudio: { durationSeconds: 1500, missingRanges: [] },
    })
    expect(harness.calls.writeContext).toMatchObject({ tenantId: TENANT, userId: USER })
    // The temp directory is gone.
    expect(harness.calls.tempDirs).toHaveLength(1)
    expect(existsSync(harness.calls.tempDirs[0]!)).toBe(false)
  })

  it('returns partial with the missing time range when a piece fails after the fallback', async () => {
    const harness = build({
      pieces: [
        'Teil 1',
        new VoiceInputError('VOICE_PROVIDER_BUSY', 'busy', {
          reason: 'PROVIDER_BUSY',
          fallback_attempted: true,
        }),
        'Teil 3',
      ],
    })
    const result = await harness.run()
    expect(result.status).toBe('partial')
    expect(result.missing_ranges).toEqual([
      { from_seconds: 600, to_seconds: 1200, reason: 'VOICE_PROVIDER_BUSY:PROVIDER_BUSY' },
    ])
    expect(result.segments.map((segment) => segment.status)).toEqual(['ok', 'missing', 'ok'])
    expect(result.text).toBe(
      '[00:00:00] Teil 1\n\n[00:10:00] [MISSING 00:10:00-00:20:00]\n\n[00:20:00] Teil 3'
    )
    // The piece after the failed one was still asked for, and progress counts all three.
    expect(harness.calls.pieces).toHaveLength(3)
    expect(harness.progress.at(-1)).toEqual([3, 3])
    expect(harness.calls.writes[0]).toMatchObject({
      coverage: 'partial',
      longAudio: { missingRanges: result.missing_ranges },
    })
  })

  it('ends the run with the typed error on a key issue and keeps what was transcribed', async () => {
    const harness = build({
      pieces: [
        'Teil 1',
        new VoiceInputError('VOICE_PROVIDER_KEY_ISSUE', 'billing', {
          reason: 'PROVIDER_BILLING_REQUIRED',
        }),
      ],
    })
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_KEY_ISSUE')
    // UPDATED for parallel pieces (task 12b).
    //   OLD expectation (sequential run): the key issue on piece 2 stopped the run before piece 3
    //     was ever started, so completed_segments was 1 and BOTH later pieces were missing ranges
    //     (600-1200 and 1200-1500, each NOT_ATTEMPTED).
    //   NEW expectation: piece 3 was ALREADY IN FLIGHT at TRANSCRIPTION_CONCURRENCY when the key
    //     issue landed on piece 2. Its transcript was paid for, so it is kept, not thrown away:
    //     completed_segments is 2 and only the piece that actually failed (600-1200) is missing.
    //     No piece is STARTED after the refusal — the pool stops the moment runEnding is set — but
    //     a piece already running is finished, because dropping a paid transcript would be the
    //     silent truncation this file exists to prevent.
    expect(error.details).toMatchObject({
      reason: 'PROVIDER_BILLING_REQUIRED',
      partial_transcript: {
        persisted: true,
        completed_segments: 2,
        total_segments: 3,
        missing_ranges: [
          {
            from_seconds: 600,
            to_seconds: 1200,
            reason: 'NOT_ATTEMPTED:VOICE_PROVIDER_KEY_ISSUE:PROVIDER_BILLING_REQUIRED',
          },
        ],
      },
    })
    // The third request WAS made (it was in flight before the refusal), and the stored transcript
    // is marked partial.
    expect(harness.calls.pieces).toHaveLength(3)
    expect(harness.calls.writes[0]).toMatchObject({ coverage: 'partial' })
    // What was paid for is in the transcript: piece 1 and piece 3, with piece 2 named as the gap.
    expect(harness.calls.writes[0].text).toBe(
      '[00:00:00] Teil 1\n\n[00:10:00] [MISSING 00:10:00-00:20:00]\n\n[00:20:00] Teil 3'
    )
  })

  it('surfaces a budget refusal on the first piece unchanged and stores nothing', async () => {
    const budget = new VoiceInputError('AI_BUDGET_EXCEEDED', 'AI budget exceeded.')
    const harness = build({ pieces: [budget] })
    expect(await failure(harness.run)).toBe(budget)
    expect(harness.calls.writes).toHaveLength(0)
  })

  it('throws instead of returning a transcript when every piece failed', async () => {
    const down = new VoiceInputError('VOICE_INPUT_PROVIDER_ERROR', 'down', {
      reason: 'PROVIDER_SERVER_ERROR',
    })
    const harness = build({ pieces: [down, down, down] })
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_INPUT_PROVIDER_ERROR')
    expect(error.details).toMatchObject({ reason: 'ALL_SEGMENTS_FAILED', total_segments: 3 })
    expect(harness.calls.writes).toHaveLength(0)
  })

  it('returns a complete stored transcript without download, ffmpeg or a model call', async () => {
    const harness = build({
      stored: {
        text: '[00:00:00] Teil 1\n\n[00:10:00] Teil 2',
        language: 'de',
        complete: true,
        metadata: {
          duration_seconds: 900,
          segments: [
            { index: 0, from_seconds: 0, to_seconds: 600, status: 'ok' },
            { index: 1, from_seconds: 600, to_seconds: 900, status: 'ok' },
          ],
        },
      },
    })
    const result = await harness.run()
    expect(result).toMatchObject({
      status: 'complete',
      reused: true,
      text: '[00:00:00] Teil 1\n\n[00:10:00] Teil 2',
      language: 'de',
      duration_seconds: 900,
      missing_ranges: [],
    })
    expect(result.segments).toHaveLength(2)
    expect(harness.calls).toMatchObject({ downloads: 0, probes: 0, single: 0, opened: 0 })
    expect(harness.calls.pieces).toHaveLength(0)
    expect(harness.calls.writes).toHaveLength(0)
    // The transcript file is made sure of (a transcript from before the DAM files has none);
    // an existing file is kept, never replaced by a reuse.
    expect(harness.calls.damStores.map((file) => [file.key, file.replace])).toEqual([
      ['transcript', false],
    ])
    expect(result.dam).toMatchObject({ stored_segment_files: 0, errors: [] })
  })

  it('does not treat a stored partial transcript as complete', async () => {
    const harness = build({
      stored: { text: '[00:00:00] Teil 1', language: 'de', complete: false, metadata: {} },
    })
    const result = await harness.run()
    expect(result.reused).toBe(false)
    expect(result.status).toBe('complete')
    expect(harness.calls.pieces).toHaveLength(3)
    expect(harness.calls.writes[0]).toMatchObject({ coverage: 'complete' })
  })

  it('stops before the next piece when the caller cancels', async () => {
    const controller = new AbortController()
    const harness = build({ onPiece: (index) => index === 0 && controller.abort() })
    const error = await failure(() => harness.run(controller.signal))
    expect(error.code).toBe('VOICE_INPUT_CANCELLED')
    expect(error.details).toMatchObject({ completed_segments: 1, total_segments: 3 })
    expect(harness.calls.pieces).toHaveLength(1)
    expect(harness.calls.writes).toHaveLength(0)
    expect(existsSync(harness.calls.tempDirs[0]!)).toBe(false)
  })

  it('does nothing at all when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const harness = build()
    expect((await failure(() => harness.run(controller.signal))).code).toBe('VOICE_INPUT_CANCELLED')
    expect(harness.calls).toMatchObject({ downloads: 0, opened: 0, single: 0 })
  })

  it('passes a short recording to the existing single request without ffmpeg', async () => {
    const harness = build({ recording: { durationMs: 16_000, sizeBytes: 200_000 } })
    const result = await harness.run()
    expect(result).toEqual({
      status: 'complete',
      text: 'kurze Notiz',
      language: 'de',
      duration_seconds: 16,
      segments: [{ index: 0, from_seconds: 0, to_seconds: 16, status: 'ok' }],
      missing_ranges: [],
      reused: false,
      dam: {
        transcript_asset_id: 'new-transcript',
        segment_folder_id: null,
        stored_segment_files: 0,
        resumed_segments: 0,
        errors: [],
      },
    })
    // The transcript file is in the DAM; a single request has no pieces.
    expect(harness.calls.damStores.map((file) => file.key)).toEqual(['transcript'])
    expect(harness.calls).toMatchObject({ single: 1, downloads: 0, probes: 0, opened: 0 })
    expect(harness.progress).toEqual([
      [0, 1],
      [1, 1],
    ])
    // Not a Work capture: the existing path stored nothing, so it is stored here, as complete.
    expect(harness.calls.writes).toHaveLength(1)
    expect(harness.calls.writes[0]).toMatchObject({ coverage: 'complete', text: 'kurze Notiz' })
    expect(harness.calls.writes[0].longAudio).toBeUndefined()
  })

  it('probes when the stored facts do not say the length, and still passes a short file', async () => {
    const harness = build({ durationSeconds: 240, downloadedBytes: 3_000_000 })
    const result = await harness.run()
    expect(result.duration_seconds).toBe(240)
    expect(harness.calls).toMatchObject({ single: 1, downloads: 1, probes: 1, opened: 0 })
    expect(harness.calls.splits).toHaveLength(0)
  })

  it('does not store a second time what the single request stored for a Work capture', async () => {
    const harness = build({
      recording: { durationMs: 16_000, sizeBytes: 200_000, isWorkCapture: true },
      single: singleTranscription({ persisted: { coverage: 'complete', empty: false } }),
    })
    const result = await harness.run()
    expect(harness.calls.writes).toHaveLength(0)
    // The transcript file of a Work capture goes into the DAM as well; AssetService keeps it
    // private to the owner by putting it into the capture.
    expect(harness.calls.damStores.map((file) => file.key)).toEqual(['transcript'])
    expect(result.dam?.errors).toEqual([])
  })

  it('cuts a short but large file (over the inline size) instead of sending it inline', async () => {
    const harness = build({ durationSeconds: 540, downloadedBytes: SINGLE_REQUEST_MAX_BYTES + 1 })
    const result = await harness.run()
    expect(harness.calls.single).toBe(0)
    expect(harness.calls.splits).toEqual([[]])
    expect(result.segments).toEqual([{ index: 0, from_seconds: 0, to_seconds: 540, status: 'ok' }])
    expect(result.text).toBe('[00:00:00] Teil 1')
  })

  it('reports a transcript that could not be stored, with the paid transcript attached', async () => {
    const harness = build({ writeFails: true })
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED')
    expect((error.details?.transcript as any).text).toContain('[00:10:00] Teil 2')
  })

  it('after a partial run transcribes only the pieces without a stored transcript', async () => {
    const harness = build({
      stored: {
        text: '[00:00:00] Erster Teil',
        language: 'de',
        complete: false,
        metadata: { provider: 'google', model: 'gemini-3.8-flash' },
      },
      damStored: {
        'segment:0-600000:audio': null,
        'segment:0-600000:text': 'Erster Teil',
        'segment:600000-1200000:audio': null,
        'segment:1200000-1500000:audio': null,
        'segment:1200000-1500000:text': 'Dritter Teil',
        // A piece of another cut does not match any planned range and is ignored.
        'segment:0-900000:text': 'anderer Schnitt',
        transcript: null,
      },
    })
    const result = await harness.run()
    // One model call, for the one piece that had no transcript.
    expect(harness.calls.pieces).toEqual(['audio/ogg:piece-1'])
    expect(result.status).toBe('complete')
    // ("Teil 1" is what the provider stand-in answers to its first call.)
    expect(result.text).toBe(
      '[00:00:00] Erster Teil\n\n[00:10:00] Teil 1\n\n[00:20:00] Dritter Teil'
    )
    expect(result.dam).toMatchObject({ resumed_segments: 2, stored_segment_files: 1, errors: [] })
    // Only the new piece transcript and the replaced transcript file are written.
    expect(harness.calls.damStores.map((file) => file.key)).toEqual([
      'segment:600000-1200000:text',
      'transcript',
    ])
    expect(harness.progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ])
    expect(harness.calls.writes[0]).toMatchObject({ coverage: 'complete', language: 'de' })
  })

  it('needs no model, key or cut when every piece is already stored', async () => {
    const harness = build({
      stored: {
        text: 'x',
        language: 'de',
        complete: false,
        metadata: {
          provider: 'google',
          model: 'gemini-3.5-flash',
          selected_model: 'gemini-3.8-flash',
        },
      },
      damStored: {
        'segment:0-600000:audio': null,
        'segment:0-600000:text': 'A',
        'segment:600000-1200000:audio': null,
        'segment:600000-1200000:text': '',
        'segment:1200000-1500000:audio': null,
        'segment:1200000-1500000:text': 'C',
      },
    })
    const result = await harness.run()
    expect(harness.calls).toMatchObject({ opened: 0, single: 0 })
    expect(harness.calls.splits).toHaveLength(0)
    expect(harness.calls.pieces).toHaveLength(0)
    expect(result.status).toBe('complete')
    // An empty stored piece (silence) is a transcript, not a gap.
    expect(result.text).toBe('[00:00:00] A\n\n[00:10:00]\n\n[00:20:00] C')
    expect(harness.calls.writes[0]).toMatchObject({
      provider: 'google',
      model: 'gemini-3.5-flash',
      selectedModel: 'gemini-3.8-flash',
    })
  })

  it('keeps the pieces of a partial run in the DAM and marks the transcript file as partial', async () => {
    const harness = build({
      pieces: [
        'Teil 1',
        new VoiceInputError('VOICE_PROVIDER_BUSY', 'busy', { reason: 'PROVIDER_BUSY' }),
      ],
    })
    const result = await harness.run()
    expect(result.status).toBe('partial')
    // Audio of all three pieces, text only of the two that were transcribed.
    expect(harness.calls.damStores.map((file) => file.key)).toEqual([
      'segment:0-600000:audio',
      'segment:0-600000:text',
      'segment:600000-1200000:audio',
      'segment:1200000-1500000:audio',
      'segment:1200000-1500000:text',
      'transcript',
    ])
    const file = harness.calls.damStores.at(-1).bytes.toString('utf8')
    expect(file).toContain('- Status: partial')
    expect(file).toContain('- Missing: 00:10:00-00:20:00 (VOICE_PROVIDER_BUSY:PROVIDER_BUSY)')
  })

  it('names a derived file that could not be stored and still returns the transcript', async () => {
    const harness = build({ damFailsFor: (key) => key.endsWith(':audio') })
    const result = await harness.run()
    expect(result.status).toBe('complete')
    expect(result.dam?.errors).toEqual([
      'segment:0-600000:audio: storage unavailable',
      'segment:600000-1200000:audio: storage unavailable',
      'segment:1200000-1500000:audio: storage unavailable',
    ])
    expect(result.dam).toMatchObject({
      stored_segment_files: 3,
      transcript_asset_id: 'new-transcript',
    })
    expect(harness.calls.writes).toHaveLength(1)
  })

  it('refuses a caller whose database context is another user', async () => {
    const harness = build()
    const error = await failure(() =>
      runWithDatabaseTenantContext({ tenantId: TENANT, userId: 'someone-else' }, () =>
        harness.run()
      )
    )
    expect(error.code).toBe('ASSET_NOT_FOUND')
    expect(harness.calls.downloads).toBe(0)
  })

  it('leaves no temp directory behind when cutting fails', async () => {
    const before = (await fs.readdir(os.tmpdir())).filter((name) =>
      name.startsWith('sara-long-audio-')
    )
    const service = new LongAudioTranscriptionService({
      voice: {
        authorizeRecording: async () => recording,
        openSegmentTranscriber: async () => {
          throw new Error('not reached')
        },
        transcribe: async () => {
          throw new Error('not reached')
        },
      },
      store: { read: async () => null, write: (async () => ({})) as any },
      tools: {
        probeDurationSeconds: async () => 1500,
        detectSilences: async () => ({ silences: [], decoded_seconds: 1500 }),
        splitToSegments: async () => {
          throw new VoiceInputError('AUDIO_PREPARATION_FAILED', 'broken file')
        },
      },
      downloadToFile: async () => 60 * 1024 * 1024,
    })
    const error = await failure(() =>
      service.transcribeAudioAsset({ tenantId: TENANT, userId: USER, assetId: ASSET })
    )
    expect(error.code).toBe('AUDIO_PREPARATION_FAILED')
    const after = (await fs.readdir(os.tmpdir())).filter((name) =>
      name.startsWith('sara-long-audio-')
    )
    expect(after).toEqual(before)
  })
})

/**
 * The two levers of task 12b, through the service: the cuts are found in short windows instead of
 * one pass over the whole file, and the pieces are ENCODED three at a time instead of in one
 * whole-file re-encode. The wall-clock win itself is measured with the real binaries, not here —
 * internal notes. What is pinned here is the SHAPE: bounded
 * concurrency, no whole-file pass, and a result whose order is the plan's and not the arrival's.
 */
describe('LongAudioTranscriptionService with windowed cuts and parallel pieces', () => {
  /** A 90-minute recording: nine pieces, eight planned cuts, no pause so every cut stays planned. */
  const ninetyMinutes = { durationSeconds: 5400, downloadedBytes: 124 * 1024 * 1024 }
  const planStarts = [0, 600, 1200, 1800, 2400, 3000, 3600, 4200, 4800]
  const planRanges: Array<[number, number]> = planStarts.map((from, index) => [
    from,
    planStarts[index + 1] ?? 5400,
  ])

  /**
   * The windowed cut-finder and the per-piece encode. Both whole-file passes are REFUSED, so a test
   * using these tools fails loudly if the service ever falls back to decoding the whole recording.
   */
  function parallelTools(
    stats: { maxEncodeInFlight: number },
    instrument: {
      onEncode?: (from: number, to: number, output: string) => void
      /** Milliseconds this piece's encode takes, by its start; a test can invert the finish order. */
      encodeMs?: (from: number) => number
    } = {}
  ): Partial<AudioTools> {
    let inFlight = 0
    return {
      detectSilences: async () => {
        throw new Error('the windowed path must not decode the whole recording')
      },
      encodeAndDetectSilences: async () => {
        throw new Error('the windowed path must not re-encode the whole recording')
      },
      detectSilencesInWindow: async () => [],
      encodeSegment: async (_file, output, from, to) => {
        inFlight += 1
        stats.maxEncodeInFlight = Math.max(stats.maxEncodeInFlight, inFlight)
        instrument.onEncode?.(from, to, output)
        await new Promise((resolve) => setTimeout(resolve, instrument.encodeMs?.(from) ?? 0))
        // A real ffmpeg writes the piece; the service refuses one that came back empty.
        await fs.writeFile(output, Buffer.from('opus-bytes'))
        inFlight -= 1
      },
    }
  }

  it('encodes the pieces three at a time and hands them to the model in plan order', async () => {
    const stats = { maxEncodeInFlight: 0 }
    const encoded: Array<[number, number]> = []
    const tempDirs: string[] = []
    const harness = build({
      ...ninetyMinutes,
      pieceDelayMs: 1,
      extraTools: parallelTools(stats, {
        onEncode: (from, to, output) => {
          encoded.push([from, to])
          tempDirs.push(path.dirname(path.dirname(output)))
        },
        // The FIRST piece is by far the slowest, so the encodes finish in the reverse of the order
        // they were started in — exactly the case a plan-ordered result has to survive.
        encodeMs: (from) => (from === 0 ? 30 : 1),
      }),
    })
    const result = await harness.run()

    // Bounded, and genuinely parallel: exactly the named constant, never an unbounded Promise.all.
    expect(stats.maxEncodeInFlight).toBe(PIECE_ENCODE_CONCURRENCY)
    // Neither whole-file pass ran: no re-encode of the recording and no segment-muxer split.
    expect(harness.calls.splits).toEqual([])
    // Nine pieces, each encoded exactly once over its own planned range, started in plan order.
    expect(encoded).toEqual(planRanges)
    // The result is in PLAN order whatever order the encodes finished in: the slow first piece is
    // still the first segment of the transcript, and the whole length is covered with no gap.
    expect(result.status).toBe('complete')
    expect(result.duration_seconds).toBe(5400)
    expect(result.segments.map((segment) => segment.from_seconds)).toEqual(planStarts)
    expect(result.segments.every((segment) => segment.status === 'ok')).toBe(true)
    expect(result.segments.at(-1)!.to_seconds).toBe(5400)
    // Every planned piece file reached the model exactly once, named by its plan index.
    expect(
      harness.calls.pieces.map((call) => path.basename(call.slice('audio/ogg:'.length))).sort()
    ).toEqual(planStarts.map((_, index) => `segment_${String(index).padStart(4, '0')}.ogg`))
    // The transcript's first paragraph is the first piece's, not the last one to arrive.
    expect(result.text.startsWith('[00:00:00] ')).toBe(true)
    expect(result.text).toContain('[01:20:00] ')
    // And the temp directory is still cleaned up on the parallel path.
    expect(new Set(tempDirs).size).toBe(1)
    expect(existsSync(tempDirs[0]!)).toBe(false)
  })

  it('sends the first piece alone as the probe and the rest at TRANSCRIPTION_CONCURRENCY', async () => {
    const harness = build({
      ...ninetyMinutes,
      pieceDelayMs: 5,
      extraTools: parallelTools({ maxEncodeInFlight: 0 }),
    })
    const result = await harness.run()
    expect(result.status).toBe('complete')
    // THE PROBE. When the first piece was asked for, it was the ONLY one in flight — that is what
    // makes a budget refusal on the first piece the whole story (nothing stored, the identical
    // error) and a cancel that arrives during it land before any other paid call starts.
    expect(harness.calls.firstPieceInFlight).toBe(1)
    // After the probe the run is parallel, bounded at the named constant.
    expect(harness.calls.maxPiecesInFlight).toBe(TRANSCRIPTION_CONCURRENCY)
    // ONE transcriber for the run, not one per piece in flight.
    expect(harness.calls.opened).toBe(1)
    expect(harness.calls.pieces).toHaveLength(9)
    expect(harness.progress.at(-1)).toEqual([9, 9])
  })

  it('drops to one piece at a time for the rest of the run after a piece stayed busy', async () => {
    const inFlightWhenStarted: number[] = []
    let piecesInFlight = () => 0
    const harness = build({
      ...ninetyMinutes,
      pieceDelayMs: 2,
      // The second piece is the one the provider refuses as busy.
      pieces: [
        'Teil 1',
        new VoiceInputError('VOICE_PROVIDER_BUSY', 'busy', { reason: 'PROVIDER_BUSY' }),
      ],
      extraTools: parallelTools({ maxEncodeInFlight: 0 }),
      onPiece: (index) => {
        inFlightWhenStarted[index] = piecesInFlight()
      },
    })
    piecesInFlight = () => harness.calls.piecesInFlight
    const result = await harness.run()
    // The busy piece is a named gap, and the run still finishes every other piece: a throttle is
    // not a truncation.
    expect(result.status).toBe('partial')
    expect(result.missing_ranges).toEqual([
      { from_seconds: 600, to_seconds: 1200, reason: 'VOICE_PROVIDER_BUSY:PROVIDER_BUSY' },
    ])
    expect(harness.calls.pieces).toHaveLength(9)
    // The probe ran alone, and from the busy refusal on every remaining piece ran ONE at a time.
    // (This run never reaches TRANSCRIPTION_CONCURRENCY: the stand-in throws the busy refusal
    // immediately, so it lands before the pieces started beside it reach the model. That the
    // parallel run does reach the constant is the previous test's claim, not this one's.)
    expect(inFlightWhenStarted[0]).toBe(1)
    expect(inFlightWhenStarted.slice(4)).toEqual([1, 1, 1, 1, 1])
  })

  /**
   * The failure that killed job `79aea1a4` (owner's 90-minute recording, 2026-10-10): ONE piece of a
   * parallel run lost the transport, and the raw `TypeError: fetch failed` was named by nothing on
   * the way up, so it ended the whole job — unlogged, with zero of nine pieces kept. What follows
   * pins what happens now: the piece is retried, then it is a gap, and the run always finishes.
   */
  function capturedWarnings() {
    const lines: Array<{ message: string; fields: Record<string, unknown> }> = []
    const spy = vi
      .spyOn(console, 'warn')
      .mockImplementation((message?: unknown, fields?: unknown) => {
        lines.push({
          message: typeof message === 'string' ? message : String(message),
          fields: (fields ?? {}) as Record<string, unknown>,
        })
      })
    return {
      lines,
      of: (message: string) => lines.filter((line) => line.message === message),
      restore: () => spy.mockRestore(),
    }
  }

  it('retries a piece whose call lost the transport and keeps every other piece', async () => {
    const warnings = capturedWarnings()
    try {
      const harness = build({
        // Piece 3 of 3 loses the wire on its first call — the measured shape, a bare `TypeError`.
        pieceCallFails: { 'piece-2': { error: new TypeError('fetch failed'), times: 1 } },
      })
      const result = await harness.run()
      // The run is COMPLETE: the piece was asked again and answered, so nothing is missing and the
      // job is not failed.
      expect(result.status).toBe('complete')
      expect(result.missing_ranges).toEqual([])
      expect(result.segments.map((segment) => segment.status)).toEqual(['ok', 'ok', 'ok'])
      // The broken piece was called twice, every other piece exactly once: a retry is that piece's
      // own business and costs the others nothing.
      expect(harness.calls.pieceAttempts).toEqual({ 'piece-0': 1, 'piece-1': 1, 'piece-2': 2 })
      // The wait between the two attempts is the named backoff, taken through the seam.
      expect(harness.calls.sleeps).toEqual([PIECE_NETWORK_BACKOFF_MS[0]])
      // EVERY failed piece call is logged: which piece of how many, which step, which attempt, and
      // what broke — the four things the missing line made unanswerable.
      const failed = warnings.of('[long-audio] a piece call failed')
      expect(failed).toHaveLength(1)
      expect(failed[0]!.fields).toMatchObject({
        tenant_id: TENANT,
        segment: 3,
        total_segments: 3,
        step: 'transcribe',
        attempt: 1,
        max_attempts: PIECE_NETWORK_MAX_ATTEMPTS,
        error_name: 'TypeError',
        cause_code: 'FETCH_FAILED',
        retried: true,
      })
      // And the line carries nothing that could leak: no header, no URL (a provider URL can carry a
      // key), no payload, no stack.
      const logged = JSON.stringify(failed[0]!.fields)
      for (const forbidden of ['x-goog-api-key', 'https://', 'Bearer', 'audio/ogg', 'piece-2'])
        expect(logged).not.toContain(forbidden)
      expect(failed[0]!.fields).not.toHaveProperty('stack')
    } finally {
      warnings.restore()
    }
  })

  it('makes a piece a named gap when every attempt at it lost the transport', async () => {
    const warnings = capturedWarnings()
    try {
      // The shape undici actually throws: the wrapper's message, the reason as the cause's code.
      const broke = Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      })
      const harness = build({
        pieceCallFails: { 'piece-1': { error: broke, times: PIECE_NETWORK_MAX_ATTEMPTS } },
      })
      const result = await harness.run()
      // The run still finishes, and the piece that never answered is a NAMED gap — the sequential
      // path's semantics, instead of a job that ends with nothing.
      expect(result.status).toBe('partial')
      expect(result.missing_ranges).toEqual([
        { from_seconds: 600, to_seconds: 1200, reason: 'NETWORK:UND_ERR_SOCKET' },
      ])
      expect(result.segments.map((segment) => segment.status)).toEqual(['ok', 'missing', 'ok'])
      expect(result.text).toContain('Teil 1')
      expect(result.text).toContain('[MISSING')
      // Bounded: exactly the named number of attempts, with the named waits between them and none
      // after the last.
      expect(harness.calls.pieceAttempts['piece-1']).toBe(PIECE_NETWORK_MAX_ATTEMPTS)
      expect(harness.calls.sleeps).toEqual(
        PIECE_NETWORK_BACKOFF_MS.slice(0, PIECE_NETWORK_MAX_ATTEMPTS - 1)
      )
      // Each of the three calls is logged, the last one as not retried, all with the cause's code.
      const failed = warnings.of('[long-audio] a piece call failed')
      expect(failed).toHaveLength(PIECE_NETWORK_MAX_ATTEMPTS)
      expect(failed.map((line) => line.fields.attempt)).toEqual([1, 2, 3])
      expect(failed[2]!.fields).toMatchObject({
        segment: 2,
        step: 'transcribe',
        error_name: 'TypeError',
        cause_code: 'UND_ERR_SOCKET',
        retried: false,
      })
      // The gap is logged once more as the gap it became, with the reason the transcript carries.
      expect(
        warnings.of('[long-audio] a piece was not transcribed; the result will be partial')
      ).toHaveLength(1)
    } finally {
      warnings.restore()
    }
  })

  it('drops to one piece at a time for the rest of the run after a piece lost the transport', async () => {
    const inFlightWhenStarted: number[] = []
    let piecesInFlight = () => 0
    const harness = build({
      ...ninetyMinutes,
      pieceDelayMs: 2,
      // The second piece is the one whose call breaks; it is retried and answers the second time.
      // The windowed path names a piece by its encoded file (`segment_0001.ogg`, 0-based), so that
      // is what is matched here.
      pieceCallFails: { segment_0001: { error: new TypeError('fetch failed'), times: 1 } },
      extraTools: parallelTools({ maxEncodeInFlight: 0 }),
      onPiece: (index) => {
        inFlightWhenStarted[index] = piecesInFlight()
      },
    })
    piecesInFlight = () => harness.calls.piecesInFlight
    const result = await harness.run()
    // The retried piece answered, so the run is complete — and its broken socket is the reason the
    // rest of the run stopped offering the provider three large uploads at a time.
    expect(result.status).toBe('complete')
    // One piece was asked twice because its first call broke; all eight others exactly once.
    const attempts = Object.values(harness.calls.pieceAttempts)
    expect(attempts).toHaveLength(9)
    expect(attempts.filter((count) => count === 2)).toHaveLength(1)
    expect(attempts.filter((count) => count === 1)).toHaveLength(8)
    // The probe ran alone, and from the transport failure on every remaining piece ran ONE at a
    // time — the same answer the `sequential_after_busy` path gives, now for this class too.
    expect(inFlightWhenStarted[0]).toBe(1)
    expect(inFlightWhenStarted.slice(4)).toEqual([1, 1, 1, 1, 1])
  })
})

/**
 * Real ffmpeg/ffprobe, no provider: opt-in with `LONG_AUDIO_REAL_FILE=<audio file>` (and
 * `LONG_AUDIO_REAL_EXPECT=<cut,cut,...>`), because CI runners do not carry the binaries.
 */
describe('real ffmpeg probe and split', () => {
  const file = process.env.LONG_AUDIO_REAL_FILE
  it.skipIf(!file)(
    'probes, finds the pause and writes the planned pieces',
    async () => {
      const { createFfmpegAudioTools } = await import('./LongAudioTranscriptionService')
      const tools = createFfmpegAudioTools()
      const duration = await tools.probeDurationSeconds(file!)
      const detected = await tools.detectSilences(file!)
      const plan = planAudioSegments({ durationSeconds: duration!, silences: detected.silences })
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sara-long-audio-real-'))
      try {
        const files = await tools.splitToSegments(
          file!,
          dir,
          plan.slice(0, -1).map((segment) => segment.to_seconds)
        )
        const written: number[] = []
        for (const piece of files) written.push((await tools.probeDurationSeconds(piece))!)
        const sizes: number[] = []
        for (const piece of files) sizes.push((await fs.stat(piece)).size)
        console.info(
          JSON.stringify({
            duration,
            decoded: detected.decoded_seconds,
            silences: detected.silences,
            plan,
            written,
            sizes,
          })
        )
        expect(files).toHaveLength(plan.length)
        plan.forEach((segment, index) =>
          expect(
            Math.abs(written[index]! - (segment.to_seconds - segment.from_seconds))
          ).toBeLessThan(0.5)
        )
        if (process.env.LONG_AUDIO_REAL_EXPECT)
          expect(plan.slice(0, -1).map((segment) => segment.to_seconds)).toEqual(
            process.env.LONG_AUDIO_REAL_EXPECT.split(',').map(Number)
          )
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    },
    300_000
  )

  it.skipIf(!file)(
    'one pass: finds the same pause while encoding, then cuts the copy into the same pieces',
    async () => {
      const { createFfmpegAudioTools } = await import('./LongAudioTranscriptionService')
      const tools = createFfmpegAudioTools()
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sara-long-audio-real-'))
      try {
        const encoded = path.join(dir, 'encoded.ogg')
        const pieces = path.join(dir, 'pieces')
        await fs.mkdir(pieces)
        const startedAt = Date.now()
        const detected = await tools.encodeAndDetectSilences!(file!, encoded)
        const analysedAt = Date.now()
        const duration = (await tools.probeDurationSeconds(file!))!
        const plan = planAudioSegments({ durationSeconds: duration, silences: detected.silences })
        const files = await tools.splitToSegments(
          encoded,
          pieces,
          plan.slice(0, -1).map((segment) => segment.to_seconds),
          undefined,
          { copy: true }
        )
        const written: number[] = []
        for (const piece of files) written.push((await tools.probeDurationSeconds(piece))!)
        console.info(
          JSON.stringify({
            analyse_ms: analysedAt - startedAt,
            split_ms: Date.now() - analysedAt,
            silences: detected.silences,
            plan,
            written,
          })
        )
        expect(files).toHaveLength(plan.length)
        plan.forEach((segment, index) =>
          expect(
            Math.abs(written[index]! - (segment.to_seconds - segment.from_seconds))
          ).toBeLessThan(0.5)
        )
        if (process.env.LONG_AUDIO_REAL_EXPECT)
          expect(plan.slice(0, -1).map((segment) => segment.to_seconds)).toEqual(
            process.env.LONG_AUDIO_REAL_EXPECT.split(',').map(Number)
          )
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    },
    300_000
  )

  /**
   * The cut window and the per-piece encode both SEEK (`-ss` before `-i`) — decoding everything
   * before the piece is exactly what made the old preparation slow. But a seek on a container whose
   * index is a byte estimate is not exact: MEASURED on this host, a plain `-ss` on a VBR MP3 landed
   * ~100 ms early, which would move a piece's boundary and quietly lose that much speech. Both paths
   * therefore aim early and drop the margin with `atrim` (`PIECE_SEEK_MARGIN_SECONDS`). This checks
   * them against a sequential decode of the same span, which contains no seek at all.
   *
   * Opt in with `LONG_AUDIO_SEEK_FILE=<audio file>`; a VBR MP3 is the file that exercises it.
   */
  const seekFile = process.env.LONG_AUDIO_SEEK_FILE
  it.skipIf(!seekFile)(
    'lands a seeked window and a seeked piece where a sequential decode puts them',
    async () => {
      const { createFfmpegAudioTools } = await import('./LongAudioTranscriptionService')
      const ffmpeg = process.env.SARA_FFMPEG_PATH?.trim() || '/usr/bin/ffmpeg'
      const tools = createFfmpegAudioTools()
      const duration = (await tools.probeDurationSeconds(seekFile!))!
      const from = duration > 660 ? 600 : Math.floor(duration / 3)
      const length = 60
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sara-long-audio-seek-'))
      /** The pauses ffmpeg logs, as [start, end] pairs, closing a trailing one as the service does. */
      const parse = (stderr: string): Array<[number, number]> => {
        const heard: Array<[number, number]> = []
        let open: number | null = null
        let decoded: number | null = null
        for (const line of stderr.split(/[\r\n]/)) {
          const started = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line)
          if (started) open = Number(started[1])
          const ended = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line)
          if (ended && open !== null) {
            heard.push([open, Number(ended[1])])
            open = null
          }
          const progress = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line)
          if (progress)
            decoded = Number(progress[1]) * 3600 + Number(progress[2]) * 60 + Number(progress[3])
        }
        if (open !== null && decoded !== null && decoded > open) heard.push([open, decoded])
        return heard
      }
      const runFfmpeg = (args: string[]): Promise<string> =>
        new Promise((resolve, reject) => {
          execFile(ffmpeg, args, { maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) =>
            error ? reject(error) : resolve(stderr)
          )
        })

      try {
        // GROUND TRUTH: one sequential decode of exactly that span. No seek anywhere in it.
        const truth = parse(
          await runFfmpeg([
            '-hide_banner',
            '-nostdin',
            '-i',
            seekFile!,
            '-vn',
            '-af',
            `atrim=start=${from}:end=${from + length},asetpts=PTS-STARTPTS,${'silencedetect=noise=-35dB:d=0.4'}`,
            '-f',
            'null',
            '-',
          ])
        )

        // The seeked WINDOW, in absolute seconds, so the span lines up with the truth.
        const heard = (await tools.detectSilencesInWindow!(seekFile!, from, length)).map(
          (silence) =>
            [silence.start_seconds - from, silence.end_seconds - from] as [number, number]
        )

        // The seeked PIECE, re-encoded: read back with a sequential pass over the piece itself.
        const piece = path.join(dir, 'piece.ogg')
        await tools.encodeSegment!(seekFile!, piece, from, from + length)
        const pieceDuration = (await tools.probeDurationSeconds(piece))!
        const pieceHeard = (await tools.detectSilences(piece)).silences.map(
          (silence) => [silence.start_seconds, silence.end_seconds] as [number, number]
        )

        console.info(
          JSON.stringify({ seekFile, from, length, truth, heard, pieceHeard, pieceDuration })
        )
        // The window is original-to-original, so ANY difference here is the seek: it must be within
        // a packet, not within a tenth of a second.
        expect(heard).toHaveLength(truth.length)
        truth.forEach(([, end], index) => {
          expect(Math.abs(heard[index]![1] - end), `window pause ${index}`).toBeLessThan(0.03)
        })
        // The piece was also re-encoded to 16 kHz mono Opus, which adds its own priming: the same
        // check, one packet wider.
        expect(Math.abs(pieceDuration - length)).toBeLessThan(0.05)
        expect(pieceHeard).toHaveLength(truth.length)
        truth.forEach(([, end], index) => {
          expect(Math.abs(pieceHeard[index]![1] - end), `piece pause ${index}`).toBeLessThan(0.06)
        })
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    },
    300_000
  )
})

describe('LongAudioTranscriptionService as a step of a background job', () => {
  function jobService(options: {
    stored?: { text: string; language: string | null; complete: boolean; metadata: any } | null
    recording?: Partial<typeof recording>
    filed?: string[]
    onePass?: boolean
    failSegmentAt?: number
  }) {
    const seen = {
      contexts: [] as any[],
      singleOptions: [] as any[],
      pieces: 0,
      tools: [] as string[],
      splitArgs: [] as any[],
      storedWrites: [] as any[],
      transcriptFiles: [] as any[],
    }
    const service = new LongAudioTranscriptionService({
      voice: {
        authorizeRecording: async (_asset, context) => {
          seen.contexts.push(context)
          return { ...recording, ...(options.recording ?? {}) }
        },
        openSegmentTranscriber: async (_asset, context) => {
          seen.contexts.push(context)
          return {
            selected_model: 'm',
            provider: 'google',
            transcribe: async () => {
              seen.pieces += 1
              if (seen.pieces === options.failSegmentAt) throw new Error('provider failed')
              return {
                text: `Teil ${seen.pieces}`,
                language: 'de',
                usage: null,
                provider: 'google',
                model: 'm',
                selected_model: 'm',
                fallback_used: false,
                primary_failure: null,
                provider_attempts: 1,
              }
            },
          }
        },
        transcribe: async (_asset, context, singleOptions) => {
          seen.contexts.push(context)
          seen.singleOptions.push(singleOptions)
          return singleTranscription()
        },
      },
      store: {
        read: async () => options.stored ?? null,
        write: (async (value: unknown) => { seen.storedWrites.push(value); return {} }) as any,
      },
      dam: {
        list: async () =>
          (options.filed ?? []).map((key) => ({
            key,
            asset_id: `asset-${key}`,
            asset_version_id: `version-${key}`,
            mime: 'text/markdown',
            storage_bucket: 'assets',
            storage_path: key,
          })),
        readText: async () => null,
        store: async (file) => {
          if (file.key === 'transcript') seen.transcriptFiles.push(file)
          return { asset_id: `new-${file.key}`, folder_id: 'f', reused: false }
        },
      },
      tools: {
        probeDurationSeconds: async () => 1500,
        detectSilences: async () => {
          seen.tools.push('detect')
          return { silences: [], decoded_seconds: 1500 }
        },
        splitToSegments: async (file, _dir, cutPoints, _signal, splitOptions) => {
          seen.tools.push('split')
          seen.splitArgs.push({ file: path.basename(file), copy: splitOptions?.copy === true })
          return Array.from({ length: cutPoints.length + 1 }, (_, index) => `piece-${index}`)
        },
        ...(options.onePass
          ? {
              encodeAndDetectSilences: async (_file: string, output: string) => {
                seen.tools.push(`encode+detect:${path.basename(output)}`)
                return { silences: [], decoded_seconds: 1500 }
              },
            }
          : {}),
      },
      downloadToFile: async (_bucket, _path, _destination, _signal, onBytes) => {
        onBytes?.(30 * 1024 * 1024, 60 * 1024 * 1024)
        return 60 * 1024 * 1024
      },
      readFile: async (file) => Buffer.from(file),
      tempRoot: os.tmpdir(),
    })
    return { service, seen }
  }
  const base = { tenantId: TENANT, userId: USER, assetId: ASSET }

  it('starts no further piece once the caller says stop, and stores nothing', async () => {
    const { service, seen } = jobService({})
    const controller = new AbortController()
    let asked = 0
    const attempt = service.transcribeAudioAsset({
      ...base,
      signal: controller.signal,
      // The caller's check before every paid request: the cancel arrives after the first piece.
      beforePaidCall: async () => {
        asked += 1
        if (asked === 2) controller.abort()
      },
    })
    const error = await failure(() => attempt)
    expect(error.code).toBe('VOICE_INPUT_CANCELLED')
    expect(error.details).toMatchObject({ completed_segments: 1, total_segments: 3 })
    expect(seen.pieces).toBe(1)
  })

  it('asks before the single request of a short recording too', async () => {
    const { service, seen } = jobService({
      recording: { durationMs: 16_000, sizeBytes: 250_000 },
    })
    const controller = new AbortController()
    const error = await failure(() =>
      service.transcribeAudioAsset({
        ...base,
        signal: controller.signal,
        beforePaidCall: async () => controller.abort(),
      })
    )
    expect(error.code).toBe('VOICE_INPUT_CANCELLED')
    expect(seen.singleOptions).toHaveLength(0)
  })

  it('reads a short recording once for a job and leaves compare mode to the voice note', async () => {
    const short = { recording: { durationMs: 16_000, sizeBytes: 250_000 } }
    const job = jobService(short)
    await job.service.transcribeAudioAsset({ ...base, compare: false, jobId: 'job-7' })
    expect(job.seen.singleOptions).toEqual([{ compare: false }])
    // The job id reaches every provider call through the context.
    expect(job.seen.contexts.every((context) => context.jobId === 'job-7')).toBe(true)

    const note = jobService(short)
    await note.service.transcribeAudioAsset(base)
    expect(note.seen.singleOptions).toEqual([undefined])
    expect(note.seen.contexts.every((context) => context.jobId === null)).toBe(true)
  })

  it('returns the filed transcript and the piece count when a stored transcript is reused', async () => {
    const stored = {
      text: '[00:00:00] Teil 1\n\n[00:10:00] Teil 2\n\n[00:20:00] Teil 3',
      language: 'de',
      complete: true,
      metadata: {
        duration_seconds: 1438,
        segments: [
          { index: 0, from_seconds: 0, to_seconds: 606, status: 'ok' },
          { index: 1, from_seconds: 606, to_seconds: 1197, status: 'ok' },
          { index: 2, from_seconds: 1197, to_seconds: 1438, status: 'ok' },
        ],
      },
    }
    const { service, seen } = jobService({
      stored,
      filed: ['segment:0-606000:audio', 'transcript'],
    })
    const progress: Array<[number, number]> = []
    const result = await service.transcribeAudioAsset({
      ...base,
      onProgress: (done, total) => progress.push([done, total]),
    })
    expect(result).toMatchObject({
      reused: true,
      duration_seconds: 1438,
      // The transcript file of the recording (kept when it exists, filed when it does not).
      dam: { transcript_asset_id: 'new-transcript', stored_segment_files: 0, errors: [] },
    })
    expect(result.segments).toHaveLength(3)
    expect(progress).toEqual([[3, 3]])
    expect(seen.pieces).toBe(0)
  })

  it('keeps an existing complete transcript when an explicitly fresh run is incomplete', async () => {
    const stored = {
      text: 'previous complete transcript',
      language: 'de',
      complete: true,
      metadata: { coverage_status: 'complete_for_request' },
    }
    const { service, seen } = jobService({ stored, failSegmentAt: 2 })
    const result = await service.transcribeAudioAsset({ ...base, forceFresh: true })
    expect(result.status).toBe('partial')
    expect(result.persisted).toBe(false)
    expect(seen.pieces).toBeGreaterThan(1)
    expect(seen.storedWrites).toHaveLength(0)
    expect(seen.transcriptFiles).toHaveLength(0)
    expect(stored.text).toBe('previous complete transcript')
  })

  it('stores a complete fresh transcript through the existing writer and replaces its DAM file', async () => {
    const stored = {
      text: 'previous complete transcript',
      language: 'de',
      complete: true,
      metadata: { coverage_status: 'complete_for_request' },
    }
    const { service, seen } = jobService({ stored, filed: ['transcript'], onePass: true })
    const result = await service.transcribeAudioAsset({ ...base, forceFresh: true })
    expect(result.status).toBe('complete')
    expect(result.persisted).not.toBe(false)
    expect(seen.storedWrites).toHaveLength(1)
    expect(seen.transcriptFiles).toHaveLength(1)
    expect(seen.pieces).toBeGreaterThan(0)
    expect(seen.storedWrites[0]).toMatchObject({ coverage: 'complete' })
    expect(seen.transcriptFiles[0]).toMatchObject({ key: 'transcript', replace: true })
    expect(seen.transcriptFiles[0].bytes.toString()).toContain('Teil 1')
    expect(stored.text).toBe('previous complete transcript')
  })

  it('keeps the previous transcript when an explicitly fresh single-request run fails', async () => {
    const stored = {
      text: 'previous complete transcript',
      language: 'de',
      complete: true,
      metadata: { coverage_status: 'complete_for_request' },
    }
    const harness = build({
      stored,
      recording: { durationMs: 60_000, sizeBytes: 1024 * 1024 },
      singleError: new VoiceInputError('VOICE_INPUT_PROVIDER_ERROR', 'provider failed'),
    })
    const error = await failure(() => harness.run(undefined, true))
    expect(error.code).toBe('VOICE_INPUT_PROVIDER_ERROR')
    expect(harness.calls.single).toBe(1)
    expect(harness.calls.writes).toHaveLength(0)
    expect(harness.calls.damStores).toHaveLength(0)
    expect(stored.text).toBe('previous complete transcript')
  })

  it('stores a fresh single-request transcript through the canonical writer and replaces the DAM file', async () => {
    const stored = {
      text: 'previous complete transcript',
      language: 'de',
      complete: true,
      metadata: { coverage_status: 'complete_for_request' },
    }
    const harness = build({
      stored,
      recording: { durationMs: 60_000, sizeBytes: 1024 * 1024 },
      single: singleTranscription({ text: 'new complete transcript' }),
    })
    const result = await harness.run(undefined, true)
    expect(result).toMatchObject({ status: 'complete', text: 'new complete transcript' })
    expect(harness.calls.writes).toHaveLength(1)
    expect(harness.calls.damStores).toHaveLength(1)
    expect(harness.calls.damStores[0]).toMatchObject({ key: 'transcript', replace: true })
    expect(harness.calls.damStores[0].bytes.toString()).toContain('new complete transcript')
    expect(stored.text).toBe('previous complete transcript')
  })

  it('prepares a long recording in one decode pass and reports what it is doing', async () => {
    const { service, seen } = jobService({ onePass: true })
    const events: any[] = []
    const progress: Array<[number, number]> = []
    await service.transcribeAudioAsset({
      ...base,
      onPreparation: (event) => events.push(event),
      onProgress: (done, total) => progress.push([done, total]),
    })
    // Pauses and the Opus copy in ONE pass; the pieces are then cut from that copy, not decoded
    // from the original a second time.
    expect(seen.tools).toEqual(['encode+detect:encoded.ogg', 'split'])
    expect(seen.splitArgs).toEqual([{ file: 'encoded.ogg', copy: true }])
    expect(events.map((event) => event.step)).toEqual([
      'download',
      'download',
      'analyse',
      'split',
      'ready',
    ])
    expect(events[0]).toEqual({
      step: 'download',
      downloaded_bytes: 0,
      total_bytes: 60 * 1024 * 1024,
    })
    expect(events[1]).toMatchObject({ downloaded_bytes: 30 * 1024 * 1024 })
    expect(Object.keys(events[4].elapsed_ms).sort()).toEqual(['analyse', 'download', 'split'])
    // The preparation is over before the first piece is counted.
    expect(progress[0]).toEqual([0, 3])
  })

  it('keeps the two-pass way for tools that offer no combined pass', async () => {
    const { service, seen } = jobService({})
    await service.transcribeAudioAsset(base)
    expect(seen.tools).toEqual(['detect', 'split'])
    expect(seen.splitArgs).toEqual([{ file: 'source', copy: false }])
  })
})
