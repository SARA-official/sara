import { beforeEach, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ service: vi.fn(), stopped: [] as string[], asked: true, open: true }))
vi.mock('./LongAudioTranscriptionService', () => ({ transcribeAudioAsset: ports.service }))
vi.mock('./VoiceInputTranscriptionService', () => ({ VoiceInputError: class extends Error {
  constructor(readonly code: string, message: string, readonly details?: object) { super(message) }
} }))
vi.mock('../AssetService', () => ({ AssetService: class { findAudioPresentationTranscript = async () => ({ source: null }) } }))
vi.mock('../prepared-metadata/PreparedObjectReadService', () => ({ resolvePreparedObjectMailboxAccess: async () => ({}) }))
vi.mock('../../db/operations/chatFileRights', () => ({ readableAssets: async () => ports.open ? [{}] : [] }))
vi.mock('../../config/database-connection-scope', () => ({ withIndependentDatabaseConnectionScope: (work: () => unknown) => work() }))
// The two questions to the database: did a person write the message, and which of these turns are not stopped.
vi.mock('kysely', () => ({ sql: (text: TemplateStringsArray, turns: string[]) => ({ execute: async () => ({ rows: text.join('').includes('cancel_requested_at')
  ? turns.filter(turn => !ports.stopped.includes(turn)) : ports.asked ? [{}] : [] }) }) }))
import { transcribeOnOpen } from './transcribeOnOpen'
import { VoiceInputError } from './VoiceInputTranscriptionService'

type Input = { signal: AbortSignal; beforePaidCall: () => Promise<void>; onProgress: (done: number, total: number) => void }
let version = 0
const recording = () => ({ tenantId: 't', userId: 'u', assetId: 'a', assetVersionId: 'v' + version++, turnId: 'turn', threadId: 'thread' })
beforeEach(() => { ports.stopped = []; ports.asked = true; ports.open = true; ports.service.mockReset(); vi.useRealTimers() })

it.each([['the user stopped', () => { ports.stopped = ['turn'] }], ['the recording was blocked', () => { ports.open = false }]])('sends no further piece after %s', async (_, change) => {
  ports.service.mockImplementation(async ({ signal, beforePaidCall }: Input) => {
    await beforePaidCall()
    expect(signal.aborted).toBe(false)
    change()
    await beforePaidCall()
    expect(signal.aborted).toBe(true)
    throw new VoiceInputError('VOICE_INPUT_CANCELLED', 'Stopped.')
  })
  expect(await transcribeOnOpen({} as never, recording())).toEqual({ available: false, reason: 'The recording was not transcribed. Stopped.' })
})

it('joins a transcription that is already running, and waits while it moves', async () => {
  vi.useFakeTimers()
  let input!: Input, finish!: (value: object) => void
  ports.service.mockImplementation((given: Input) => { input = given; return new Promise(resolve => { finish = resolve }) })
  const same = recording(), first = transcribeOnOpen({} as never, same)
  await vi.advanceTimersByTimeAsync(9_000)
  input.onProgress(1, 9)
  await vi.advanceTimersByTimeAsync(9_000)
  const second = transcribeOnOpen({} as never, same)
  // Nothing moved for ten seconds: the first read ends, the work does not.
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await first).toMatchObject({ available: false, reason: expect.stringContaining('That goes on, also after your answer.') })
  finish({ status: 'complete' })
  expect(await second).toEqual({ available: true, note: expect.stringContaining('transcribed just now, by this read. Names and rare words can be misheard') })
  expect(ports.service).toHaveBeenCalledOnce()
})

it('goes on for a second turn that waits for it, until that one is stopped too', async () => {
  let input!: Input, finish!: (value: object) => void
  ports.service.mockImplementation((given: Input) => { input = given; return new Promise(resolve => { finish = resolve }) })
  const same = recording(), first = transcribeOnOpen({} as never, same), second = transcribeOnOpen({} as never, { ...same, turnId: 'other' })
  await vi.waitFor(() => expect(input).toBeDefined())
  ports.stopped = ['turn']
  await input.beforePaidCall()
  expect(input.signal.aborted).toBe(false)
  ports.stopped = ['turn', 'other']
  await input.beforePaidCall()
  expect(input.signal.aborted).toBe(true)
  finish({ status: 'complete' })
  await Promise.all([first, second])
  expect(ports.service).toHaveBeenCalledOnce()
})

it('is not started by a turn that no person asked for', async () => {
  ports.asked = false
  expect(await transcribeOnOpen({} as never, recording())).toMatchObject({ available: false, reason: expect.stringContaining('has no transcript') })
  expect(ports.service).not.toHaveBeenCalled()
})

it('ends the wait at once when the read is stopped, without ending the work', async () => {
  let input!: Input
  ports.service.mockImplementation((given: Input) => { input = given; return new Promise(() => {}) })
  const read = new AbortController(), waiting = transcribeOnOpen({} as never, recording(), read.signal)
  await vi.waitFor(() => expect(input).toBeDefined())
  read.abort(new Error('stopped'))
  await expect(waiting).rejects.toThrow('stopped')
  expect(input.signal.aborted).toBe(false)
})

it('opens the pieces that came back before the provider refused', async () => {
  ports.service.mockRejectedValue(new VoiceInputError('AI_BUDGET_EXCEEDED', 'The budget is used up.', { partial_transcript: { persisted: true, completed_segments: 2 } }))
  expect(await transcribeOnOpen({} as never, recording())).toEqual({ available: true, reason: 'The recording was not transcribed. The budget is used up.' })
})

it('says in plain words that the service is not available when its account does not serve us', async () => {
  ports.service.mockRejectedValue(new VoiceInputError('VOICE_PROVIDER_KEY_ISSUE', 'The provider requires billing before it serves the stored key.', { provider_status: 402 }))
  const { available, reason } = await transcribeOnOpen({} as never, recording())
  expect(available).toBe(false)
  expect(reason).toContain('The service that transcribes recordings is not available at the moment.')
  expect(reason).not.toMatch(/402|billing|key|provider/i)
})

it('sends nothing of a recording that may not be used', async () => {
  ports.open = false
  expect(await transcribeOnOpen({} as never, recording())).toMatchObject({ available: false })
  expect(ports.service).not.toHaveBeenCalled()
})
