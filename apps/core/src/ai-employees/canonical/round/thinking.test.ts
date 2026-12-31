import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { emit, flush } = vi.hoisted(() => ({ emit: vi.fn(async (_part: { offset: number; content: string; streamId: string }) => true), flush: vi.fn(async () => undefined) }))
vi.mock('../runtime/loopLifecycle', () => ({ emitChatReasoningDelta: emit, flushChatReplyStreamBuffers: flush }))
const { createThinkingStream, presentThinkingLine } = await import('./thinking')

const scope = { db: {} as never, tenantId: 't', threadId: 'th', userMessageId: 'm', turnId: 'tu', sessionId: 's', runId: 'r' }
const open = (enabled = true) => {
  const abort = new AbortController(), assertActive = vi.fn(async () => undefined)
  return { abort, assertActive, stream: createThinkingStream(scope, { enabled: Promise.resolve(enabled), signal: abort.signal, assertActive }) }
}
const sent = () => emit.mock.calls.map(([part]) => part.content).join('')
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => undefined) })
afterEach(() => vi.useRealTimers())

it('delivers every line once, in one stream with continuous offsets across rounds', async () => {
  const { stream } = open()
  stream.consume('Erste Zeile\nZwei'); await vi.advanceTimersByTimeAsync(1)
  expect(sent()).toBe('Erste Zeile\n')
  stream.consume('te 👍 Zeile\nRest'); await stream.endRound()
  stream.consume('Runde zwei'); await stream.endRound()
  expect(sent()).toBe('Erste Zeile\nZweite 👍 Zeile\nRest\n\nRunde zwei\n\n')
  let offset = 0
  for (const [part] of emit.mock.calls) {
    expect(part).toMatchObject({ streamId: 'r:reasoning', offset })
    offset += Array.from(part.content).length
  }
  expect(flush).toHaveBeenCalledTimes(2)
})

it('masks a secret that arrives in pieces', async () => {
  const { stream } = open()
  for (const piece of ['Das Pass', 'wort lautet: Hun', 'ter2x und api_key=abcd', 'efgh1234 gilt\n']) stream.consume(piece)
  await stream.endRound()
  expect(sent()).not.toMatch(/Hun|ter2x|abcd|efgh/)
  expect(sent()).toContain('gilt')
  expect(presentThinkingLine('Der Kunde fragt nach dem Preis.')).toBe('Der Kunde fragt nach dem Preis.')
})

it('writes nothing while the switch is off or cannot be read', async () => {
  const off = open(false)
  off.stream.consume('geheim\n'); await off.stream.endRound()
  const broken = createThinkingStream(scope, { enabled: Promise.reject(new Error('db')), signal: new AbortController().signal, assertActive: vi.fn() })
  broken.consume('geheim\n'); await broken.endRound()
  expect(emit).not.toHaveBeenCalled()
})

it('adds no line after a stop or a lost lease, and never fails the turn', async () => {
  const stopped = open()
  stopped.stream.consume('eins\n'); stopped.abort.abort(); await vi.advanceTimersByTimeAsync(600)
  stopped.stream.consume('zwei\n'); await stopped.stream.endRound()
  const lost = open(); lost.assertActive.mockRejectedValue(new Error('lease'))
  lost.stream.consume('drei\n'); await expect(lost.stream.endRound()).resolves.toBeUndefined()
  expect(emit).not.toHaveBeenCalled()
})

it('hands the stored reply exactly what was shown, also when the live stream broke', async () => {
  const { stream } = open()
  stream.consume('Erste Zeile\nZwei'); await vi.advanceTimersByTimeAsync(1)
  stream.consume('te Zeile\nDas Passwort lautet: Hunter2x\n'); await stream.endRound()
  stream.consume('Runde zwei'); await stream.endRound()
  expect(await stream.text()).toBe(sent().trim())
  expect(await stream.text()).not.toContain('Hunter2x')

  vi.clearAllMocks()
  const broken = open()
  emit.mockRejectedValueOnce(new Error('status row failed'))
  broken.stream.consume('eins\n'); await broken.stream.endRound()
  broken.stream.consume('zwei\u0000\n'); await broken.stream.endRound()
  expect(await broken.stream.text()).toBe('eins\n\nzwei')
})

it('stores no thinking while the switch is off or cannot be read, and none for a silent model', async () => {
  const off = open(false)
  off.stream.consume('geheim\n'); await off.stream.endRound()
  expect(await off.stream.text()).toBeNull()
  const unknown = createThinkingStream(scope, { enabled: Promise.reject(new Error('db')), signal: new AbortController().signal, assertActive: vi.fn() })
  unknown.consume('geheim\n'); await unknown.endRound()
  expect(await unknown.text()).toBeNull()
  const silent = open()
  await silent.stream.endRound()
  expect(await silent.stream.text()).toBeNull()
})
