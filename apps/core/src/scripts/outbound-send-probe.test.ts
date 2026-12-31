import { describe, expect, it, vi } from 'vitest'
import type { OutboundSendStatusRead } from '@sara/contracts'
import {
  maskAddress,
  parseProbeArgs,
  probeRequestId,
  probeSubject,
  runSendProbe,
  type ProbeDeps,
  type ProbeState,
} from './outbound-send-probe'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'
const account = '00000000-0000-4000-8000-000000000003'
const other = '00000000-0000-4000-8000-000000000004'

function state(overrides: Partial<ProbeState> = {}): ProbeState {
  return {
    senders: [
      {
        account_id: other,
        provider: 'microsoft',
        address: { email: 'old@example.test' },
        label: null,
        state: 'reauth_required',
      },
      {
        account_id: account,
        provider: 'google',
        address: { email: 'owner@example.test' },
        label: 'Work',
        state: 'ready',
      },
    ],
    delivery: { automatic: 'active', reason_code: null, observed_at: '2030-01-01T00:00:00.000Z' },
    binding: { schema: 'ready', pending_migration: null },
    outboundReady: true,
    drainFlag: false,
    ...overrides,
  }
}

function status(
  state: OutboundSendStatusRead['state'],
  extra: Partial<OutboundSendStatusRead> = {}
) {
  return {
    id: 'send-1',
    state,
    attempts: state === 'queued' ? 0 : 1,
    provider_reference: state === 'sent' ? 'gmail-abc' : null,
    sent_at: state === 'sent' ? '2030-01-01T00:01:00.000Z' : null,
    error: null,
    ...extra,
  } as unknown as OutboundSendStatusRead
}

function deps(overrides: Partial<ProbeDeps> = {}) {
  let clock = 0
  const fake: ProbeDeps = {
    readState: vi.fn(async () => state()),
    markerUses: vi.fn(async () => ({ drafts: 0, sends: 0 })),
    createDraft: vi.fn(async () => ({ id: 'draft-1', version: 1 })),
    queueSend: vi.fn(async () => ({ id: 'send-1' })),
    sendStatus: vi
      .fn()
      .mockResolvedValueOnce(status('queued'))
      .mockResolvedValueOnce(status('sending'))
      .mockResolvedValue(status('sent')),
    ingested: vi.fn(async () => []),
    sleep: vi.fn(async (ms: number) => {
      clock += ms
    }),
    now: () => clock,
    newMarker: () => 'probe-marker-0001',
    log: vi.fn(),
    ...overrides,
  }
  return fake
}

const base = ['--tenant', tenant, '--user', user]

describe('send probe arguments', () => {
  it('needs the owner principal and never accepts a recipient', () => {
    expect(parseProbeArgs(base)).toMatchObject({ mode: 'dry_run', tenantId: tenant, userId: user })
    expect(() => parseProbeArgs(['--user', user])).toThrow('--tenant')
    expect(() => parseProbeArgs([...base, '--to', 'someone@example.test'])).toThrow(
      'Unknown option --to'
    )
    expect(() => parseProbeArgs([...base, '--recipient=someone@example.test'])).toThrow(
      'Unknown option --recipient'
    )
    expect(() => parseProbeArgs([...base, '--send', '--verify', 'probe-marker-0001'])).toThrow(
      'either --send or --verify'
    )
    expect(() => parseProbeArgs([...base, '--marker', 'probe-marker-0001'])).toThrow('needs --send')
    expect(() => parseProbeArgs([...base, '--send', '--marker', 'x y'])).toThrow('marker')
    expect(parseProbeArgs([...base, '--verify', 'probe-marker-0001'])).toMatchObject({
      mode: 'verify',
      marker: 'probe-marker-0001',
    })
  })

  it('masks the recipient and derives stable request ids per marker and step', () => {
    expect(maskAddress('owner@example.test')).toBe('o***@e***.test')
    expect(probeSubject('m-12345678')).toBe('SARA send probe m-12345678')
    const create = probeRequestId('m-12345678', 'create')
    expect(create).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(probeRequestId('m-12345678', 'create')).toBe(create)
    expect(probeRequestId('m-12345678', 'send')).not.toBe(create)
  })
})

describe('send probe', () => {
  it('dry run reports the account, a masked recipient and readiness, and writes nothing', async () => {
    const fake = deps()
    const result = await runSendProbe(parseProbeArgs(base), fake)
    expect(result.ok).toBe(true)
    expect(result.report).toMatchObject({
      mode: 'dry_run',
      account: {
        id: account,
        provider: 'google',
        state: 'ready',
        recipient_masked: 'o***@e***.test',
      },
      drain: { heartbeat: { automatic: 'active' }, env_flag_in_this_process: false },
      schema: { outbound_tables: true, delivery_commands: 'ready' },
      send_allowed: true,
      refusals: [],
    })
    expect(JSON.stringify(result.report)).not.toContain('owner@example.test')
    expect(fake.createDraft).not.toHaveBeenCalled()
    expect(fake.queueSend).not.toHaveBeenCalled()
    expect(fake.markerUses).not.toHaveBeenCalled()
  })

  it('refuses to send while the heartbeat does not show the drain running', async () => {
    const fake = deps({
      readState: vi.fn(async () =>
        state({
          delivery: {
            automatic: 'inactive',
            reason_code: 'drain_not_enabled',
            observed_at: null,
          },
          drainFlag: true,
        })
      ),
    })
    const result = await runSendProbe(parseProbeArgs([...base, '--send']), fake)
    expect(result.ok).toBe(false)
    expect(result.report).toMatchObject({ outcome: 'refused', refusals: ['drain_not_active'] })
    expect(fake.createDraft).not.toHaveBeenCalled()
  })

  it('refuses a marker that was used before', async () => {
    const fake = deps({ markerUses: vi.fn(async () => ({ drafts: 1, sends: 1 })) })
    const result = await runSendProbe(
      parseProbeArgs([...base, '--send', '--marker', 'probe-marker-0001']),
      fake
    )
    expect(result.ok).toBe(false)
    expect(result.report).toMatchObject({ refusals: ['marker_already_used'] })
    expect(fake.markerUses).toHaveBeenCalledWith(
      { tenantId: tenant, userId: user },
      'SARA send probe probe-marker-0001'
    )
    expect(fake.createDraft).not.toHaveBeenCalled()
  })

  it('sends one draft to the account itself through the queue and waits for sent', async () => {
    const fake = deps()
    const result = await runSendProbe(parseProbeArgs([...base, '--send']), fake)
    expect(fake.createDraft).toHaveBeenCalledTimes(1)
    expect(fake.createDraft).toHaveBeenCalledWith(
      { tenantId: tenant, userId: user },
      expect.objectContaining({
        request_id: probeRequestId('probe-marker-0001', 'create'),
        source_account_id: account,
        to_addrs: [{ email: 'owner@example.test' }],
        subject: 'SARA send probe probe-marker-0001',
      })
    )
    expect(fake.queueSend).toHaveBeenCalledWith({ tenantId: tenant, userId: user }, 'draft-1', {
      expected_version: 1,
      request_id: probeRequestId('probe-marker-0001', 'send'),
    })
    expect(result.ok).toBe(true)
    expect(result.report).toMatchObject({
      outcome: 'sent',
      marker: 'probe-marker-0001',
      send_id: 'send-1',
      provider_reference: 'gmail-abc',
    })
  })

  it('reports a failed or unfinished send as not ok', async () => {
    const failed = deps({
      sendStatus: vi.fn(async () =>
        status('failed', {
          error: {
            code: 'PROVIDER_REJECTED',
            message: 'x',
            retry_after_seconds: null,
            http_status: 400,
          },
        })
      ),
    })
    const failure = await runSendProbe(parseProbeArgs([...base, '--send']), failed)
    expect(failure.ok).toBe(false)
    expect(failure.report).toMatchObject({
      outcome: 'failed',
      error: { code: 'PROVIDER_REJECTED', http_status: 400 },
    })
    const stuck = deps({ sendStatus: vi.fn(async () => status('queued')) })
    const waiting = await runSendProbe(
      parseProbeArgs([...base, '--send', '--timeout-seconds', '20']),
      stuck
    )
    expect(waiting.ok).toBe(false)
    expect(waiting.report).toMatchObject({ outcome: 'timed_out', state: 'queued' })
  })

  it('verifies ingestion read-only', async () => {
    const fake = deps({
      ingested: vi.fn(async () => [
        {
          id: 'm1',
          source_account_id: account,
          direction: 'outbound',
          occurred_at: '2030-01-01T00:01:00.000Z',
          ingested_at: '2030-01-01T00:03:00.000Z',
        },
        {
          id: 'm2',
          source_account_id: account,
          direction: 'inbound',
          occurred_at: '2030-01-01T00:01:02.000Z',
          ingested_at: '2030-01-01T00:02:00.000Z',
        },
      ]),
    })
    const result = await runSendProbe(
      parseProbeArgs([...base, '--verify', 'probe-marker-0001']),
      fake
    )
    expect(result.ok).toBe(true)
    expect(result.report).toMatchObject({
      mode: 'verify',
      ingested: true,
      sent_copies: 1,
      received_copies: 1,
      first_ingested_at: '2030-01-01T00:02:00.000Z',
    })
    expect(fake.readState).not.toHaveBeenCalled()
    expect(fake.createDraft).not.toHaveBeenCalled()
  })
})
