import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'

import Fastify, { type FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'

import { sha256CanonicalJson } from '@sara/plugin-contracts'

import { signHostRequest } from '../../../../../plugins/dev-control/bridge/src/bridge-runtime'
import type { HostResultSigner } from '../../../../../plugins/dev-control/bridge/src/command-dispatcher'
import {
  sha256CanonicalBridgeJson,
  type ContractRecord,
} from '../../../../../plugins/dev-control/bridge/src/protocol-contract-adapter'
import { pluginHostBridgeRoutes } from '../../routes/plugins-host-bridge'
import { HostBridgeRelay, PROBE_ENGINES, type CommandView } from './relay'

/**
 * DEV-602 on the Core half of the host bridge: delivered is not applied, acknowledgement or an
 * authorised waiver is required, redelivery is bounded and deterministic, and Core's own closing
 * decisions (cancel, waiver, unacknowledged) refuse a late host result instead of being overwritten
 * by it. Every roll-up asserted here is the relay's `readiness`, which the shared
 * `distributionCoverage` computes — the numbers an operator reads, not only a state label.
 *
 * The relay is driven directly with host-signed messages and a controlled clock, so every delivery
 * slot is exact. The bridge half of the same rules is proven in
 * `plugins/dev-control/bridge/test/command-dispatcher.node.test.mjs`.
 */

const PROJECT = 'sara'
const BASE_BACKOFF_MS = 1_000
const MAXIMUM_DELIVERIES = 3
const T0 = Date.now()

const rawPublicKey = (key: KeyObject): string =>
  key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')

const setup = () => {
  const clock = { t: T0 }
  const hostId = randomUUID()
  const hostKeys = generateKeyPairSync('ed25519')
  const signer: HostResultSigner = {
    keyId: 'host-key-1',
    publicKeyBase64: rawPublicKey(hostKeys.publicKey),
    sign: async (payload: string) =>
      sign(null, Buffer.from(payload, 'utf8'), hostKeys.privateKey).toString('base64'),
  }
  const relay = new HostBridgeRelay({
    commandKey: { keyId: 'core-command-1', privateKey: generateKeyPairSync('ed25519').privateKey },
    hosts: [
      { hostId, projectKey: PROJECT, keyId: signer.keyId, publicKeyBase64: signer.publicKeyBase64 },
    ],
    now: () => clock.t,
    maximumDeliveries: MAXIMUM_DELIVERIES,
    redeliveryBackoffMs: BASE_BACKOFF_MS,
  })

  const signed = (body: ContractRecord, path: string) =>
    signHostRequest(body, { hostId, path, signer, now: clock.t, nonce: randomUUID() })

  const poll = async (): Promise<string[]> => {
    const outcome = relay.acceptHeartbeat(
      await signed(
        {
          message_type: 'heartbeat',
          host_id: hostId,
          sent_at: new Date(clock.t).toISOString(),
          status: 'ready',
          bridge_version: '0.1.0',
          build_sha256: 'b'.repeat(64),
          uptime_seconds: 1,
          active_projects: 1,
          active_sessions: 0,
          spool_depth: 0,
          last_inventory_at: null,
          clock_offset_ms: 0,
          error_summary: null,
        },
        '/bridge/v1/heartbeat'
      )
    )
    if (!outcome.ok) throw new Error(`heartbeat refused: ${outcome.code}`)
    return outcome.commands.map((command) => command.command_id)
  }

  type Outcome =
    | { readonly status: 'accepted' }
    | { readonly status: 'succeeded'; readonly result: ContractRecord }
    | { readonly status: 'failed'; readonly code: string; readonly retryable: boolean }

  const report = async (command: CommandView, outcome: Outcome) => {
    const at = new Date(clock.t).toISOString()
    const base: ContractRecord = {
      message_type: 'command_result',
      host_id: hostId,
      command_id: command.command_id,
      command_payload_sha256: sha256CanonicalJson(command.payload),
      idempotency_key: `adapter.probe:${command.command_id}`,
      received_at: at,
      updated_at: at,
    }
    const body: ContractRecord =
      outcome.status === 'accepted'
        ? { ...base, status: 'accepted', progress: null }
        : outcome.status === 'succeeded'
          ? {
              ...base,
              status: 'succeeded',
              result: outcome.result,
              result_sha256: sha256CanonicalBridgeJson(outcome.result),
              completed_at: at,
            }
          : {
              ...base,
              status: 'failed',
              error: {
                code: outcome.code,
                message: 'adapter failure',
                retryable: outcome.retryable,
              },
              completed_at: at,
            }
    return relay.acceptResult(await signed(body, '/bridge/v1/commands/result'))
  }

  const issue = (engine: (typeof PROBE_ENGINES)[number] = 'claude_code'): CommandView => {
    const issued = relay.issueProbe({ engine, issuedBy: 'platform-admin-1' })
    if (!issued.ok) throw new Error(`issue refused: ${issued.code}`)
    return issued.command
  }

  const view = (command: CommandView): CommandView => {
    const current = relay.get(command.command_id)
    if (current === null) throw new Error('command vanished')
    return current
  }

  return { clock, relay, hostId, poll, report, issue, view }
}

describe('DEV-602: delivered is not applied', () => {
  for (const engine of PROBE_ENGINES) {
    it(`${engine}: a delivered command stays open until the host reports it applied`, async () => {
      const bridge = setup()
      const command = bridge.issue(engine)
      expect(command.readiness).toMatchObject({
        host_state: 'pending',
        requires_ack: true,
        delivered: false,
        applied: false,
        complete: false,
      })

      expect(await bridge.poll()).toEqual([command.command_id])
      const delivered = bridge.view(command)
      expect(delivered.state).toBe('delivered')
      expect(delivered.readiness).toMatchObject({
        host_state: 'delivered',
        delivered: true,
        acknowledged: false,
        applied: false,
        complete: false,
      })

      // An acknowledgement that the host took the command is still not an apply.
      expect(await bridge.report(command, { status: 'accepted' })).toEqual({
        ok: true,
        disposition: 'recorded',
      })
      const accepted = bridge.view(command)
      expect(accepted.state).toBe('accepted')
      expect(accepted.readiness).toMatchObject({
        host_state: 'delivered',
        acknowledged: true,
        applied: false,
        complete: false,
      })

      await bridge.report(command, { status: 'succeeded', result: { engine, available: true } })
      const applied = bridge.view(command)
      expect(applied.state).toBe('succeeded')
      expect(applied.readiness).toMatchObject({
        host_state: 'applied',
        applied: true,
        waived: false,
        failed: false,
        complete: true,
        next_delivery_at: null,
      })
      // A command the host applied is never handed out again.
      bridge.clock.t += 60_000
      expect(await bridge.poll()).toEqual([])
    })
  }

  it('records a duplicate terminal result once and refuses a conflicting one', async () => {
    const bridge = setup()
    const command = bridge.issue('codex')
    await bridge.poll()
    const result = { engine: 'codex', available: true }
    expect(await bridge.report(command, { status: 'succeeded', result })).toEqual({
      ok: true,
      disposition: 'recorded',
    })
    expect(await bridge.report(command, { status: 'succeeded', result })).toEqual({
      ok: true,
      disposition: 'duplicate',
    })
    expect(
      await bridge.report(command, { status: 'failed', code: 'LATE', retryable: false })
    ).toMatchObject({ ok: false, status: 409, code: 'RESULT_CONFLICT' })
    expect(bridge.view(command).results).toHaveLength(1)
    expect(bridge.view(command).readiness.applied).toBe(true)
  })

  it('counts a terminal host failure as failed, never as applied', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    await bridge.report(command, {
      status: 'failed',
      code: 'ADAPTER_UNAVAILABLE',
      retryable: false,
    })
    expect(bridge.view(command).readiness).toMatchObject({
      host_state: 'failed',
      applied: false,
      failed: true,
      complete: false,
    })
  })
})

describe('DEV-602: bounded, deterministic redelivery', () => {
  it('redelivers on the exponential schedule and closes an unacknowledged command as failed', async () => {
    const bridge = setup()
    const command = bridge.issue()

    expect(await bridge.poll()).toEqual([command.command_id]) // attempt 1 at T0
    expect(bridge.view(command).readiness.next_delivery_at).toBe(
      new Date(T0 + BASE_BACKOFF_MS).toISOString()
    )
    bridge.clock.t = T0 + BASE_BACKOFF_MS - 1
    expect(await bridge.poll()).toEqual([]) // not yet due
    bridge.clock.t = T0 + BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([command.command_id]) // attempt 2
    bridge.clock.t = T0 + 3 * BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([command.command_id]) // attempt 3 = the last
    expect(bridge.view(command).readiness.next_delivery_at).toBeNull()

    // The ack window of the last attempt is the slot a fourth would have had.
    bridge.clock.t = T0 + 7 * BASE_BACKOFF_MS - 1
    expect(await bridge.poll()).toEqual([])
    expect(bridge.view(command).state).toBe('delivered')
    bridge.clock.t = T0 + 7 * BASE_BACKOFF_MS
    const exhausted = bridge.view(command)
    expect(exhausted.state).toBe('unacknowledged')
    expect(exhausted.delivery_count).toBe(MAXIMUM_DELIVERIES)
    expect(exhausted.readiness).toMatchObject({
      host_state: 'failed',
      delivered: true,
      applied: false,
      failed: true,
      complete: false,
    })

    // Core decided; a late result does not overwrite that, and is counted.
    expect(
      await bridge.report(command, { status: 'succeeded', result: { late: true } })
    ).toMatchObject({ ok: false, status: 409, code: 'COMMAND_UNACKNOWLEDGED' })
    expect(bridge.view(command).results).toEqual([])
    expect(bridge.view(command).stale_results_refused).toBe(1)
  })

  it('does not close an acknowledged command as unacknowledged when its deliveries run out', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    await bridge.report(command, { status: 'accepted' })
    bridge.clock.t = T0 + BASE_BACKOFF_MS
    await bridge.poll()
    bridge.clock.t = T0 + 3 * BASE_BACKOFF_MS
    await bridge.poll()
    bridge.clock.t = T0 + 30 * BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([])
    const view = bridge.view(command)
    expect(view.delivery_count).toBe(MAXIMUM_DELIVERIES)
    expect(view.state).toBe('accepted')
    expect(view.readiness).toMatchObject({ acknowledged: true, applied: false, complete: false })
    // It still accepts the host's terminal result.
    expect(
      await bridge.report(command, { status: 'succeeded', result: { engine: 'claude_code' } })
    ).toEqual({ ok: true, disposition: 'recorded' })
  })

  it('keeps retrying through a retryable host failure and settles on the terminal result', async () => {
    const bridge = setup()
    const command = bridge.issue('codex')
    await bridge.poll()
    await bridge.report(command, { status: 'failed', code: 'TRANSIENT', retryable: true })
    expect(bridge.view(command).state).toBe('failed_retrying')
    expect(bridge.view(command).readiness).toMatchObject({ failed: false, complete: false })
    bridge.clock.t = T0 + BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([command.command_id])
    await bridge.report(command, { status: 'failed', code: 'RETRY_EXHAUSTED', retryable: false })
    expect(bridge.view(command).state).toBe('failed')
    expect(bridge.view(command).readiness).toMatchObject({ failed: true, complete: false })
  })

  it('counts a command that expired without a result as failed', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    await bridge.report(command, { status: 'accepted' })
    bridge.clock.t = T0 + 5 * 60_000
    expect(bridge.view(command).state).toBe('expired_without_result')
    expect(bridge.view(command).readiness).toMatchObject({ failed: true, complete: false })
  })
})

describe('DEV-602: waiver and cancel', () => {
  it('requires an accountable actor and a reason for a waiver, and refuses one after an apply', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    const waive = (actor: string | null, reason: string) =>
      bridge.relay.waive({ commandId: command.command_id, actor, reason })

    expect(waive(null, 'host decommissioned')).toMatchObject({ ok: false, code: 'ACTOR_REQUIRED' })
    expect(waive('  ', 'host decommissioned')).toMatchObject({ ok: false, code: 'ACTOR_REQUIRED' })
    expect(waive('platform-admin-1', '   ')).toMatchObject({ ok: false, code: 'REASON_REQUIRED' })
    expect(bridge.relay.waive({ commandId: randomUUID(), actor: 'a', reason: 'r' })).toMatchObject({
      ok: false,
      status: 404,
      code: 'COMMAND_NOT_FOUND',
    })
    expect(bridge.view(command).closure).toBeNull()

    const applied = bridge.issue('codex')
    await bridge.poll()
    await bridge.report(applied, { status: 'succeeded', result: { engine: 'codex' } })
    expect(
      bridge.relay.waive({ commandId: applied.command_id, actor: 'platform-admin-1', reason: 'r' })
    ).toMatchObject({ ok: false, status: 409, code: 'ALREADY_APPLIED' })
  })

  it('counts an authorised waiver apart from an apply and refuses a later host result', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    const waived = bridge.relay.waive({
      commandId: command.command_id,
      actor: 'platform-admin-1',
      reason: 'host is being decommissioned',
    })
    if (!waived.ok) throw new Error(waived.code)
    expect(waived.command.state).toBe('waived')
    expect(waived.command.closure).toMatchObject({ kind: 'waived', actor: 'platform-admin-1' })
    expect(waived.command.readiness).toMatchObject({
      host_state: 'waived',
      waived: true,
      applied: false,
      failed: false,
      complete: true,
      next_delivery_at: null,
    })

    bridge.clock.t = T0 + BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([])
    expect(
      await bridge.report(command, { status: 'succeeded', result: { engine: 'claude_code' } })
    ).toMatchObject({ ok: false, status: 409, code: 'COMMAND_WAIVED' })
    expect(bridge.view(command).readiness.applied).toBe(false)
    expect(bridge.view(command).stale_results_refused).toBe(1)
  })

  it('stops delivering a cancelled command and refuses a stale acknowledgement after it', async () => {
    const bridge = setup()
    const command = bridge.issue('codex')
    await bridge.poll()
    const cancelled = bridge.relay.cancel({
      commandId: command.command_id,
      actor: 'platform-admin-1',
      reason: 'superseded',
    })
    if (!cancelled.ok) throw new Error(cancelled.code)
    expect(cancelled.command.state).toBe('cancelled')
    expect(cancelled.command.readiness).toMatchObject({
      host_state: 'failed',
      applied: false,
      waived: false,
      failed: true,
      complete: false,
    })

    bridge.clock.t = T0 + BASE_BACKOFF_MS
    expect(await bridge.poll()).toEqual([])
    expect(await bridge.report(command, { status: 'accepted' })).toMatchObject({
      ok: false,
      status: 409,
      code: 'COMMAND_CANCELLED',
    })
    expect(bridge.view(command).results).toEqual([])

    const control = { commandId: command.command_id, actor: 'platform-admin-1', reason: 'again' }
    expect(bridge.relay.cancel(control)).toMatchObject({ ok: false, code: 'ALREADY_CLOSED' })
    expect(bridge.relay.waive(control)).toMatchObject({ ok: false, code: 'ALREADY_CLOSED' })
    expect(bridge.relay.cancel({ ...control, actor: null })).toMatchObject({
      ok: false,
      code: 'ACTOR_REQUIRED',
    })
  })

  it('refuses to cancel a command the host already finished', async () => {
    const bridge = setup()
    const command = bridge.issue()
    await bridge.poll()
    await bridge.report(command, {
      status: 'failed',
      code: 'ADAPTER_UNAVAILABLE',
      retryable: false,
    })
    expect(
      bridge.relay.cancel({ commandId: command.command_id, actor: 'platform-admin-1', reason: 'r' })
    ).toMatchObject({ ok: false, status: 409, code: 'ALREADY_TERMINAL' })
  })
})

describe('DEV-602 operator routes', () => {
  const start = async (user: { id: string } | null) => {
    const bridge = setup()
    const app = Fastify()
    await app.register(pluginHostBridgeRoutes, {
      relay: () => bridge.relay,
      allowed: () => true,
      adminGuard: async (request: FastifyRequest) => {
        if (user !== null) Object.assign(request, { user })
      },
    })
    await app.ready()
    return { app, bridge }
  }

  it('waives and cancels with the authenticated admin as the actor', async () => {
    const { app, bridge } = await start({ id: 'platform-admin-1' })
    const first = bridge.issue()
    const second = bridge.issue('codex')

    const waived = await app.inject({
      method: 'POST',
      url: `/api/plugins/host-bridge/commands/${first.command_id}/waive`,
      payload: { reason: 'host is being decommissioned' },
    })
    expect(waived.statusCode).toBe(200)
    expect(waived.json()).toMatchObject({
      state: 'waived',
      closure: { kind: 'waived', actor: 'platform-admin-1' },
      readiness: { waived: true, applied: false, complete: true },
    })

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/plugins/host-bridge/commands/${second.command_id}/cancel`,
      payload: { reason: 'superseded' },
    })
    expect(cancelled.statusCode).toBe(200)
    expect(cancelled.json()).toMatchObject({ state: 'cancelled' })

    const listed = await app.inject({ method: 'GET', url: '/api/plugins/host-bridge/commands' })
    const states = (listed.json().commands as CommandView[]).map((command) => command.state)
    expect(states.sort()).toEqual(['cancelled', 'waived'])
    await app.close()
  })

  it('refuses a waiver without an authenticated actor, a reason, or a valid command id', async () => {
    const anonymous = await start(null)
    const command = anonymous.bridge.issue()
    const refused = await anonymous.app.inject({
      method: 'POST',
      url: `/api/plugins/host-bridge/commands/${command.command_id}/waive`,
      payload: { reason: 'because' },
    })
    expect(refused.statusCode).toBe(403)
    expect(refused.json()).toMatchObject({ code: 'ACTOR_REQUIRED' })
    await anonymous.app.close()

    const { app, bridge } = await start({ id: 'platform-admin-1' })
    const open = bridge.issue()
    for (const [url, payload] of [
      [`/api/plugins/host-bridge/commands/${open.command_id}/waive`, { reason: '' }],
      [`/api/plugins/host-bridge/commands/${open.command_id}/waive`, {}],
      [`/api/plugins/host-bridge/commands/${open.command_id}/cancel`, { reason: 'x', extra: 1 }],
      ['/api/plugins/host-bridge/commands/not-a-uuid/cancel', { reason: 'x' }],
    ] as const) {
      const response = await app.inject({ method: 'POST', url, payload })
      expect(response.statusCode).toBe(400)
    }
    expect(bridge.view(open).closure).toBeNull()
    await app.close()
  })

  it('refuses both control routes outside the development deployment', async () => {
    const bridge = setup()
    const app = Fastify()
    await app.register(pluginHostBridgeRoutes, {
      relay: () => bridge.relay,
      allowed: () => false,
      adminGuard: async (request: FastifyRequest) => {
        Object.assign(request, { user: { id: 'platform-admin-1' } })
      },
    })
    const command = bridge.issue()
    for (const action of ['cancel', 'waive']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/plugins/host-bridge/commands/${command.command_id}/${action}`,
        payload: { reason: 'x' },
      })
      expect(response.statusCode).toBe(503)
    }
    expect(bridge.view(command).closure).toBeNull()
    await app.close()
  })
})
