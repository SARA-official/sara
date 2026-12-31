import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  spam: { discover: vi.fn(), claim: vi.fn(), dispatch: vi.fn() },
  gate: { discover: vi.fn(), claim: vi.fn(), dispatch: vi.fn() },
  spamQueue: {}, gateQueue: {},
}))
vi.mock('../settings/HeartbeatEmailCanarySettingsService', () => ({
  heartbeatEmailCanarySettingsService: { getSnapshot: mocks.snapshot },
}))
vi.mock('../queues', () => ({
  getHeartbeatSpamQueue: () => mocks.spamQueue,
  getHeartbeatGateQueue: () => mocks.gateQueue,
}))
vi.mock('./lanes/emailSpamLane', () => ({ getEmailSpamLane: () => mocks.spam }))
vi.mock('./lanes/emailGateLane', () => ({ getEmailGateLane: () => mocks.gate }))
import { dispatchImmediateEmail } from './immediateEmailDispatch'

const item = { tenant_id: 'tenant', id: 'mail', message_id: 'mail', lane: 'email.spam_scan' }
const input = { db: {} as any, tenantId: 'tenant', messageId: 'mail' }

describe('Immediate email queue handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('HEARTBEAT_ENABLED', 'true')
    vi.stubEnv('HEARTBEAT_ENABLED_LANES', 'email.spam_scan,email.gate')
    mocks.snapshot.mockResolvedValue({ state: 'existing-snapshot' })
    for (const lane of [mocks.spam, mocks.gate]) {
      lane.discover.mockResolvedValue({ items: [item], has_more: false })
      lane.claim.mockResolvedValue({ claimed: true, item })
      lane.dispatch.mockResolvedValue({ dispatched: 1, errors: [] })
    }
  })
  afterEach(() => vi.unstubAllEnvs())

  it.each(['email.spam_scan', 'email.gate'] as const)('uses the existing %s discovery, claim and queue', async (name) => {
    await dispatchImmediateEmail({ ...input, lane: name })
    const lane = name === 'email.spam_scan' ? mocks.spam : mocks.gate
    const options = lane.discover.mock.calls[0][0]
    expect(options).toMatchObject({
      db: input.db,
      queue: name === 'email.spam_scan' ? mocks.spamQueue : mocks.gateQueue,
      email_message_scope: { tenant_id: 'tenant', message_id: 'mail' },
      email_canary_snapshot: { state: 'existing-snapshot' },
    })
    expect(lane.claim).toHaveBeenCalledWith(item, options)
    expect(lane.dispatch).toHaveBeenCalledWith([item], options)
  })

  it('does not dispatch a mail already claimed by a tick or another handoff', async () => {
    mocks.spam.claim.mockResolvedValueOnce({ claimed: false, item })
    await dispatchImmediateEmail({ ...input, lane: 'email.spam_scan' })
    expect(mocks.spam.dispatch).not.toHaveBeenCalled()
  })

  it('does not bypass canonical discovery denial', async () => {
    mocks.gate.discover.mockResolvedValueOnce({ items: [], has_more: false })
    await dispatchImmediateEmail({ ...input, lane: 'email.gate' })
    expect(mocks.gate.claim).not.toHaveBeenCalled()
    expect(mocks.gate.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed if the canary settings cannot be loaded', async () => {
    mocks.snapshot.mockRejectedValueOnce(new Error('unavailable'))
    await expect(dispatchImmediateEmail({ ...input, lane: 'email.gate' })).rejects.toThrow('unavailable')
    expect(mocks.gate.discover).not.toHaveBeenCalled()
    expect(mocks.gate.dispatch).not.toHaveBeenCalled()
  })

  it.each(['heartbeat', 'lane'])('respects the disabled %s', async (gate) => {
    if (gate === 'heartbeat') vi.stubEnv('HEARTBEAT_ENABLED', 'false')
    else vi.stubEnv('HEARTBEAT_ENABLED_LANES', 'email.gate')
    await dispatchImmediateEmail({ ...input, lane: 'email.spam_scan' })
    expect(mocks.snapshot).not.toHaveBeenCalled()
    expect(mocks.spam.discover).not.toHaveBeenCalled()
  })
})
