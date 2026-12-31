import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SignInCheckUnavailableError, SignInSessions } from './SignInSessions'

const USER = '11111111-1111-4111-8111-111111111111'
const PHONE = { sessionId: '22222222-2222-4222-8222-222222222222', userId: USER }
const LAPTOP = { sessionId: '33333333-3333-4333-8333-333333333333', userId: USER }

function setup(ask = vi.fn(async (): Promise<boolean> => true)) {
  const clock = { ms: 100_000 }
  return { clock, ask, sessions: new SignInSessions(ask, () => clock.ms) }
}

describe('sign-ins behind access tokens', () => {
  it('asks once for many requests at the same time and again after five seconds', async () => {
    const { clock, ask, sessions } = setup()
    expect(await Promise.all(Array.from({ length: 20 }, () => sessions.isActive(PHONE)))).toEqual(Array(20).fill(true))
    clock.ms += 4_999
    await sessions.isActive(PHONE)
    expect(ask).toHaveBeenCalledTimes(1)
    clock.ms += 1
    ask.mockResolvedValue(false)
    expect(await sessions.isActive(PHONE)).toBe(false)
  })

  it('leaves tokens without a session to their signature', async () => {
    const { ask, sessions } = setup(vi.fn(async (): Promise<boolean> => false))
    expect(await sessions.isActive({ userId: USER })).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it.each(['42883', '42P01'])('works by signature while the functions are missing (%s) and switches over by itself', async (code) => {
    const { clock, ask, sessions } = setup(vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { code })))
    expect(await sessions.isActive(PHONE)).toBe(true)
    expect(await sessions.isActive(LAPTOP)).toBe(true)
    expect(ask).toHaveBeenCalledTimes(1)
    clock.ms += 30_000
    ask.mockResolvedValue(false)
    expect(await sessions.isActive(PHONE)).toBe(false)
  })

  it('keeps a recent yes when the database does not answer, then refuses only the request', async () => {
    const { clock, ask, sessions } = setup()
    await sessions.isActive(PHONE)
    ask.mockRejectedValue(new Error('down'))
    clock.ms += 11_999
    expect(await sessions.isActive(PHONE)).toBe(true)
    clock.ms += 1
    await expect(sessions.isActive(PHONE)).rejects.toBeInstanceOf(SignInCheckUnavailableError)
    await expect(sessions.isActive(LAPTOP)).rejects.toBeInstanceOf(SignInCheckUnavailableError)
    ask.mockResolvedValue(true)
    expect(await sessions.isActive(PHONE)).toBe(true)
  })

  it('does not remember an answer that started before a sign-in was ended here', async () => {
    let answer!: (active: boolean) => void
    const { ask, sessions } = setup(vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve })))
    const early = sessions.isActive(PHONE)
    sessions.forget()
    answer(true)
    await early
    ask.mockResolvedValue(false)
    expect(await sessions.isActive(PHONE)).toBe(false)
  })

  it('cuts open responses of the ended sign-in only, and none while the database is silent', async () => {
    const { clock, ask, sessions } = setup()
    const response = () => ({ destroy: vi.fn(), once: vi.fn() })
    const [phone, laptop] = [response(), response()]
    sessions.watch(PHONE, phone)
    sessions.watch(LAPTOP, laptop)
    ask.mockRejectedValue(new Error('down'))
    await sessions.checkOpenResponses()
    expect(phone.destroy).not.toHaveBeenCalled()
    clock.ms += 4_000
    ask.mockImplementation((async (signIn: typeof PHONE) => signIn.sessionId !== PHONE.sessionId) as never)
    await sessions.checkOpenResponses()
    expect(phone.destroy).toHaveBeenCalledOnce()
    expect(laptop.destroy).not.toHaveBeenCalled()
    for (const { once } of [phone, laptop]) once.mock.calls[0]![1]()
  })

  it('does not watch a response whose browser has already left', async () => {
    const { ask, sessions } = setup()
    const gone = { destroy: vi.fn(), once: vi.fn(), destroyed: true }
    sessions.watch(PHONE, gone)
    await sessions.checkOpenResponses()
    expect(gone.once).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  describe('when an answer takes long', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })
    const slow = (ms: number) => () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), ms))

    it('waits as long as the pool does if there is no recent yes', async () => {
      const { sessions } = setup(vi.fn(slow(9_000)))
      const answer = sessions.isActive(PHONE)
      await vi.advanceTimersByTimeAsync(9_000)
      expect(await answer).toBe(true)
    })

    it('goes on with a recent yes after three seconds', async () => {
      const { clock, ask, sessions } = setup()
      await sessions.isActive(PHONE)
      clock.ms += 6_000
      ask.mockImplementation(slow(9_000))
      const settled = vi.fn()
      void sessions.isActive(PHONE).then(settled)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith(true)
    })

    it('asks anew after an answer that never came', async () => {
      const { ask, sessions } = setup(vi.fn(() => new Promise<boolean>(() => undefined)))
      const lost = expect(sessions.isActive(PHONE)).rejects.toBeInstanceOf(SignInCheckUnavailableError)
      await vi.advanceTimersByTimeAsync(10_000)
      await lost
      ask.mockResolvedValue(true)
      expect(await sessions.isActive(PHONE)).toBe(true)
      expect(ask).toHaveBeenCalledTimes(2)
    })
  })
})
