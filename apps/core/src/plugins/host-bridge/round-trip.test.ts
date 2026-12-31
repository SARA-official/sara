import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

// The real bridge, imported from source. Tests are outside the plugin-platform production boundary;
// the gate registry selects no plugin path, so the round trip is proven here, where CI runs it.
import {
  BridgeRuntime,
  FailClosedEngineAdapter,
  fetchHostTransport,
  probeOnlyCommandAuthority,
  reconcileTerminalResults,
  signHostRequest,
} from '../../../../../plugins/dev-control/bridge/src/bridge-runtime'
import {
  BridgeCommandDispatcher,
  terminalResultSpoolId,
  type AdapterResultReport,
  type HostResultSigner,
} from '../../../../../plugins/dev-control/bridge/src/command-dispatcher'
import type {
  CommandResultRecord,
  CommandResultStore,
  DeliveryAdmission,
  TerminalCommandResultSource,
} from '../../../../../plugins/dev-control/bridge/src/command-results'
import type { ContractRecord } from '../../../../../plugins/dev-control/bridge/src/protocol-contract-adapter'
import {
  classifySpoolEnqueue,
  transitionSpoolRecord,
  type DurableSpool,
  type SequencedSpoolRecord,
  type SpoolRecord,
  type SpoolState,
  type SpoolTransition,
} from '../../../../../plugins/dev-control/bridge/src/spool'
import { pluginHostBridgeRoutes } from '../../routes/plugins-host-bridge'
import { hostBridgeAllowed, loadHostBridgeRelay } from './config'
import { HostBridgeRelay } from './relay'

/**
 * The plugin host bridge round trip, end to end, in one process with in-memory keys:
 *
 *   admin issues a command → Core signs it → the bridge polls with a signed heartbeat → the
 *   dispatcher verifies and admits it into the SQLite ledger → the fail-closed adapter reports
 *   ADAPTER_UNAVAILABLE → the result lands in the SQLite spool → the drain signs and POSTs it →
 *   Core verifies the host signature and records it → the admin read path shows it.
 *
 * Core is a real Fastify server on an ephemeral 127.0.0.1 port and the bridge talks to it with
 * `fetch`, so the HTTP boundary is crossed for real. The negative cases send hand-built signed
 * messages at the same routes.
 */

const PROJECT = 'sara'
const clock = { now: () => Date.now() }

const rawPublicKey = (key: KeyObject): string =>
  key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')

const signerFor = (keyId: string, pair: { publicKey: KeyObject; privateKey: KeyObject }) =>
  ({
    keyId,
    publicKeyBase64: rawPublicKey(pair.publicKey),
    sign: async (payload: string) =>
      sign(null, Buffer.from(payload, 'utf8'), pair.privateKey).toString('base64'),
  }) satisfies HostResultSigner

/*
 * The bridge's SQLite stores cannot load here: Vite 5 rewrites `node:sqlite` to a bare `sqlite`
 * specifier, which does not exist. These two stores implement the same ports the dispatcher and the
 * runtime use, and the spool delegates every state change to the bridge's own
 * `transitionSpoolRecord` / `classifySpoolEnqueue`, so the state machine under test is the real one.
 * The SQLite implementations are proven by the dev-control node suites.
 */
class MemoryLedger implements CommandResultStore, TerminalCommandResultSource {
  readonly records = new Map<string, CommandResultRecord>()

  async get(commandId: string) {
    return this.records.get(commandId) ?? null
  }

  async findByIdempotencyKey(key: string) {
    return [...this.records.values()].find((record) => record.idempotencyKey === key) ?? null
  }

  async admit(record: CommandResultRecord): Promise<DeliveryAdmission> {
    const existing =
      this.records.get(record.commandId) ?? (await this.findByIdempotencyKey(record.idempotencyKey))
    if (existing)
      return existing.idempotencyKey === record.idempotencyKey &&
        existing.payloadSha256 === record.payloadSha256
        ? 'duplicate'
        : 'idempotency_conflict'
    this.records.set(record.commandId, record)
    return 'created'
  }

  async mutate(
    commandId: string,
    mutation: (current: CommandResultRecord | null) => CommandResultRecord
  ) {
    const next = mutation(this.records.get(commandId) ?? null)
    this.records.set(commandId, next)
    return next
  }

  async listTerminal(limit: number) {
    return [...this.records.values()]
      .filter((record) => record.terminalOutcome !== null)
      .slice(0, limit)
  }
}

class MemorySpool implements DurableSpool<ContractRecord> {
  private readonly records = new Map<string, SequencedSpoolRecord<ContractRecord>>()
  private sequence = 0

  async enqueue(record: SpoolRecord<ContractRecord>) {
    const outcome = classifySpoolEnqueue(this.records.get(record.id), record)
    if (outcome === 'created')
      this.records.set(record.id, { ...record, sequence: ++this.sequence, createdAt: Date.now() })
    return outcome
  }

  async claim(input: { now: number; limit: number; leaseId: string; leaseExpiresAt: number }) {
    const claimed: SequencedSpoolRecord<ContractRecord>[] = []
    for (const record of [...this.records.values()].sort((a, b) => a.sequence - b.sequence)) {
      if (claimed.length >= input.limit) break
      if (record.state !== 'pending' || record.availableAt > input.now) continue
      const next = { ...record, ...transitionSpoolRecord(record, { type: 'claim', ...input }) }
      this.records.set(record.id, next)
      claimed.push(next)
    }
    return claimed
  }

  async transition(id: string, transition: SpoolTransition) {
    const record = this.records.get(id)
    if (!record) throw new Error(`no spool record ${id}`)
    const next = { ...record, ...transitionSpoolRecord(record, transition) }
    this.records.set(id, next)
    return next
  }

  async reconcile(id: string) {
    return this.records.get(id) ?? null
  }

  async depth(states: readonly SpoolState[]) {
    return [...this.records.values()].filter((record) => states.includes(record.state)).length
  }

  async close() {}
}

const closables: { close(): Promise<unknown> }[] = []
const roots: string[] = []

afterEach(async () => {
  for (const closable of closables.splice(0).reverse()) await closable.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const privateRoot = (): string => {
  const root = mkdtempSync(join(process.cwd(), '.sara-host-bridge-e2e-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

interface Harness {
  readonly app: FastifyInstance
  readonly baseUrl: string
  readonly relay: HostBridgeRelay
  readonly hostId: string
  readonly hostSigner: HostResultSigner
}

const startCore = async (
  overrides: {
    readonly allowed?: () => boolean
    readonly relay?: () => HostBridgeRelay | null
  } = {}
): Promise<Harness> => {
  const hostId = randomUUID()
  const hostKeys = generateKeyPairSync('ed25519')
  const coreKeys = generateKeyPairSync('ed25519')
  const hostSigner = signerFor('host-key-1', hostKeys)
  const relay = new HostBridgeRelay({
    commandKey: { keyId: 'core-command-1', privateKey: coreKeys.privateKey },
    hosts: [
      {
        hostId,
        projectKey: PROJECT,
        keyId: 'host-key-1',
        publicKeyBase64: hostSigner.publicKeyBase64,
      },
    ],
  })
  const app = Fastify()
  await app.register(pluginHostBridgeRoutes, {
    relay: overrides.relay ?? (() => relay),
    allowed: overrides.allowed ?? (() => true),
    adminGuard: async (request: FastifyRequest) => {
      Object.assign(request, {
        user: { id: 'platform-admin-1', email: 'admin@example.test', is_platform_admin: true },
      })
    },
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  closables.push(app)
  const { port } = app.server.address() as AddressInfo
  return { app, baseUrl: `http://127.0.0.1:${String(port)}`, relay, hostId, hostSigner }
}

const commandKeyOf = (relay: HostBridgeRelay) => ({
  keyId: relay.commandKey.key_id,
  publicKeyBase64: relay.commandKey.public_key_base64,
})

const startBridge = async (core: Harness) => {
  const store = new MemoryLedger()
  const spool = new MemorySpool()
  const report = (result: AdapterResultReport) => dispatcher.report(result)
  const dispatcher: BridgeCommandDispatcher = new BridgeCommandDispatcher({
    hostId: core.hostId,
    projectKey: PROJECT,
    clock,
    commandKey: commandKeyOf(core.relay),
    commandAuthority: probeOnlyCommandAuthority,
    hostSigner: core.hostSigner,
    store,
    upstream: spool,
    adapters: [
      new FailClosedEngineAdapter('claude_code', report),
      new FailClosedEngineAdapter('codex', report),
    ],
  })
  const runtime = new BridgeRuntime({
    hostId: core.hostId,
    clock,
    signer: core.hostSigner,
    transport: fetchHostTransport(core.baseUrl),
    dispatcher,
    spool,
    buildSha256: 'a'.repeat(64),
  })
  return { runtime, store, spool, dispatcher }
}

const call = async (core: Harness, method: 'GET' | 'POST', path: string, body?: unknown) => {
  const response = await fetch(`${core.baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, any> }
}

const heartbeatBody = (hostId: string): ContractRecord => ({
  message_type: 'heartbeat',
  host_id: hostId,
  sent_at: new Date().toISOString(),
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
})

const signed = (body: ContractRecord, hostId: string, path: string, signer: HostResultSigner) =>
  signHostRequest(body, { hostId, path, signer, now: Date.now(), nonce: randomUUID() })

describe('plugin host bridge round trip', () => {
  it('carries one command from Core through the bridge and back into Core', async () => {
    const core = await startCore()
    const bridge = await startBridge(core)

    const issued = await call(core, 'POST', '/api/plugins/host-bridge/commands', {
      engine: 'codex',
    })
    expect(issued.status).toBe(201)
    expect(issued.body.state).toBe('issued')
    expect(issued.body.issued_by).toBe('platform-admin-1')
    const commandId = issued.body.command_id as string

    const poll = await bridge.runtime.pollOnce()
    expect(poll.status).toBe(200)
    expect(poll.received).toEqual([{ commandId, outcome: 'dispatched' }])

    // The adapter answered at once; the ledger holds the terminal failure and the spool holds it.
    const ledger = await bridge.store.get(commandId)
    expect(ledger?.terminalOutcome).toBe('failed')
    expect(ledger?.failureCode).toBe('ADAPTER_UNAVAILABLE')
    expect(await bridge.spool.depth(['pending'])).toBe(1)
    expect(await bridge.spool.reconcile(terminalResultSpoolId(commandId))).not.toBeNull()

    const drain = await bridge.runtime.drainOnce()
    expect(drain).toEqual({ acknowledged: 1, retried: 0, deadLettered: 0 })
    expect(await bridge.spool.depth(['pending', 'in_flight'])).toBe(0)

    const read = await call(core, 'GET', '/api/plugins/host-bridge/commands')
    expect(read.status).toBe(200)
    expect(read.body.durable).toBe(false)
    const [view] = read.body.commands as Record<string, any>[]
    expect(view).toMatchObject({
      command_id: commandId,
      command_type: 'adapter.probe',
      payload: { engine: 'codex' },
      state: 'failed',
      delivery_count: 1,
    })
    expect(view.results).toHaveLength(1)
    expect(view.results[0]).toMatchObject({
      status: 'failed',
      terminal: true,
      error: { code: 'ADAPTER_UNAVAILABLE', retryable: false },
    })
    const [host] = read.body.hosts as Record<string, any>[]
    expect(host.host_id).toBe(core.hostId)
    expect(host.last_heartbeat_status).toBe('ready')

    // A terminal command is not handed out again.
    const again = await bridge.runtime.pollOnce()
    expect(again.received).toEqual([])
  })

  it('re-queues a terminal result the ledger committed but the spool never received', async () => {
    const core = await startCore()
    const bridge = await startBridge(core)
    const issued = await call(core, 'POST', '/api/plugins/host-bridge/commands', {
      engine: 'claude_code',
    })
    const commandId = issued.body.command_id as string
    // Simulate the crash window: the ledger commits, the spool enqueue is lost.
    const lostSpool = {
      enqueue: async () => 'created' as const,
    }
    const report = (result: AdapterResultReport) => crashing.report(result)
    const crashing: BridgeCommandDispatcher = new BridgeCommandDispatcher({
      hostId: core.hostId,
      projectKey: PROJECT,
      clock,
      commandKey: commandKeyOf(core.relay),
      commandAuthority: probeOnlyCommandAuthority,
      hostSigner: core.hostSigner,
      store: bridge.store,
      upstream: lostSpool,
      adapters: [new FailClosedEngineAdapter('claude_code', report)],
    })
    const pollRuntime = new BridgeRuntime({
      hostId: core.hostId,
      clock,
      signer: core.hostSigner,
      transport: fetchHostTransport(core.baseUrl),
      dispatcher: crashing,
      spool: bridge.spool,
      buildSha256: 'a'.repeat(64),
    })
    await pollRuntime.pollOnce()
    expect((await bridge.store.get(commandId))?.terminalOutcome).toBe('failed')
    expect(await bridge.spool.depth(['pending'])).toBe(0)

    const first = await reconcileTerminalResults({
      ledger: bridge.store,
      spool: bridge.spool,
      clock,
    })
    expect(first.enqueued).toEqual([commandId])
    const second = await reconcileTerminalResults({
      ledger: bridge.store,
      spool: bridge.spool,
      clock,
    })
    expect(second.enqueued).toEqual([])

    expect(await bridge.runtime.drainOnce()).toEqual({
      acknowledged: 1,
      retried: 0,
      deadLettered: 0,
    })
    const view = core.relay.get(commandId)
    expect(view?.state).toBe('failed')
    expect(view?.results[0]?.error?.code).toBe('ADAPTER_UNAVAILABLE')
  })

  it('refuses a result signed by a key the host did not enroll', async () => {
    const core = await startCore()
    const issued = core.relay.issueProbe({ engine: 'codex', issuedBy: null })
    if (!issued.ok) throw new Error('issue failed')
    const forger = signerFor('host-key-1', generateKeyPairSync('ed25519'))
    const result = await call(
      core,
      'POST',
      '/bridge/v1/commands/result',
      await signed(
        resultBody(core.hostId, issued.command),
        core.hostId,
        '/bridge/v1/commands/result',
        forger
      )
    )
    expect(result).toEqual({
      status: 401,
      body: { error: 'INVALID_SIGNATURE', code: 'INVALID_SIGNATURE' },
    })
    expect(core.relay.get(issued.command.command_id)?.results).toEqual([])
  })

  it('refuses a replayed request even though its signature is valid', async () => {
    const core = await startCore()
    const message = await signed(
      heartbeatBody(core.hostId),
      core.hostId,
      '/bridge/v1/heartbeat',
      core.hostSigner
    )
    expect((await call(core, 'POST', '/bridge/v1/heartbeat', message)).status).toBe(200)
    expect(await call(core, 'POST', '/bridge/v1/heartbeat', message)).toEqual({
      status: 409,
      body: { error: 'REPLAY', code: 'REPLAY' },
    })
  })

  it('refuses a host that is not enrolled', async () => {
    const core = await startCore()
    const stranger = randomUUID()
    const message = await signed(
      heartbeatBody(stranger),
      stranger,
      '/bridge/v1/heartbeat',
      core.hostSigner
    )
    expect(await call(core, 'POST', '/bridge/v1/heartbeat', message)).toEqual({
      status: 401,
      body: { error: 'UNKNOWN_HOST', code: 'UNKNOWN_HOST' },
    })
  })

  it('refuses a tampered body and a result for a command Core never issued', async () => {
    const core = await startCore()
    const message = await signed(
      heartbeatBody(core.hostId),
      core.hostId,
      '/bridge/v1/heartbeat',
      core.hostSigner
    )
    const tampered = await call(core, 'POST', '/bridge/v1/heartbeat', {
      ...message,
      status: 'busy',
    })
    expect(tampered.status).toBe(400)

    const unknown = await call(
      core,
      'POST',
      '/bridge/v1/commands/result',
      await signed(
        resultBody(core.hostId, {
          command_id: randomUUID(),
          envelope_idempotency_key: 'adapter.probe:x',
          payload_sha256: 'c'.repeat(64),
        }),
        core.hostId,
        '/bridge/v1/commands/result',
        core.hostSigner
      )
    )
    expect(unknown.status).toBe(404)
  })

  it('refuses every route outside the development deployment', async () => {
    const core = await startCore({
      allowed: () => hostBridgeAllowed({ SARA_RUNTIME_ENVIRONMENT: 'production' }),
    })
    const heartbeat = await signed(
      heartbeatBody(core.hostId),
      core.hostId,
      '/bridge/v1/heartbeat',
      core.hostSigner
    )
    for (const [method, path, body] of [
      ['POST', '/bridge/v1/heartbeat', heartbeat],
      ['POST', '/bridge/v1/commands/result', {}],
      ['POST', '/api/plugins/host-bridge/commands', { engine: 'codex' }],
      ['GET', '/api/plugins/host-bridge/commands', undefined],
    ] as const) {
      const response = await call(core, method, path, body)
      expect(response.status, path).toBe(503)
      expect(response.body.code, path).toBe('PLUGIN_HOST_BRIDGE_NOT_AVAILABLE')
    }
    expect(core.relay.list().hosts[0]?.last_heartbeat_at).toBeNull()
  })

  it('answers 503 when the relay is not configured', async () => {
    const core = await startCore({ relay: () => null })
    const response = await call(core, 'GET', '/api/plugins/host-bridge/commands')
    expect(response).toMatchObject({
      status: 503,
      body: { code: 'PLUGIN_HOST_BRIDGE_NOT_CONFIGURED' },
    })
  })
})

const resultBody = (
  hostId: string,
  command: {
    readonly command_id: string
    readonly envelope_idempotency_key?: string
    readonly payload_sha256?: string
  }
): ContractRecord => {
  const now = new Date().toISOString()
  return {
    message_type: 'command_result',
    host_id: hostId,
    command_id: command.command_id,
    command_payload_sha256: command.payload_sha256 ?? '0'.repeat(64),
    idempotency_key: command.envelope_idempotency_key ?? `adapter.probe:${command.command_id}`,
    received_at: now,
    updated_at: now,
    status: 'failed',
    error: { code: 'ADAPTER_UNAVAILABLE', message: 'forged', retryable: false },
    completed_at: now,
  }
}

describe('deployment gate', () => {
  const identity = (runtime?: string, processName?: string) => ({
    SARA_RUNTIME_ENVIRONMENT: runtime,
    SARA_PROCESS_NAME: processName,
  })

  it('admits only the dev-preview Core process identity', () => {
    expect(hostBridgeAllowed(identity('dev', 'sara-core-dev-preview'))).toBe(true)
    expect(hostBridgeAllowed(identity(' dev ', ' sara-core-dev-preview '))).toBe(true)
  })

  it('refuses Demo, which also runs with SARA_RUNTIME_ENVIRONMENT=dev', () => {
    expect(hostBridgeAllowed(identity('dev', 'sara-core-demo'))).toBe(false)
    expect(hostBridgeAllowed(identity('dev', 'sara-core-demo-candidate'))).toBe(false)
    expect(hostBridgeAllowed(identity('demo', 'sara-core-demo'))).toBe(false)
  })

  it('refuses production however it is named', () => {
    expect(hostBridgeAllowed(identity('production', 'sara-core-dev'))).toBe(false)
    expect(hostBridgeAllowed(identity('production', 'sara-core-dev-preview'))).toBe(false)
  })

  it('refuses an unidentified deployment instead of falling back to NODE_ENV', () => {
    expect(hostBridgeAllowed({})).toBe(false)
    expect(hostBridgeAllowed({ NODE_ENV: 'test' })).toBe(false)
    expect(hostBridgeAllowed({ NODE_ENV: 'development' })).toBe(false)
    expect(hostBridgeAllowed(identity('dev'))).toBe(false)
    expect(hostBridgeAllowed(identity(undefined, 'sara-core-dev-preview'))).toBe(false)
    expect(hostBridgeAllowed(identity('DEV', 'sara-core-dev-preview'))).toBe(false)
    expect(hostBridgeAllowed(identity('staging', 'sara-core-dev-preview'))).toBe(false)
    expect(hostBridgeAllowed(identity('dev', 'sara-core-dev-preview-2'))).toBe(false)
    expect(
      hostBridgeAllowed({
        ...identity('dev', 'sara-core-dev-preview'),
        SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED: 'maybe',
      })
    ).toBe(false)
  })
})

describe('relay configuration', () => {
  const writeConfig = (
    keyMode: number,
    options: { readonly configMode?: number; readonly hostIsCommandKey?: boolean } = {}
  ) => {
    const root = privateRoot()
    const keyPath = join(root, 'command.pem')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }))
    chmodSync(keyPath, keyMode)
    const configPath = join(root, 'host-bridge.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        command_key: { key_id: 'core-command-1', private_key_path: keyPath },
        hosts: [
          {
            host_id: randomUUID(),
            project_key: PROJECT,
            key_id: 'host-key-1',
            public_key_base64: rawPublicKey(
              options.hostIsCommandKey ? publicKey : generateKeyPairSync('ed25519').publicKey
            ),
          },
        ],
      })
    )
    chmodSync(configPath, options.configMode ?? 0o600)
    return configPath
  }

  it('loads an owner-only key and refuses one readable by others', () => {
    expect(loadHostBridgeRelay(writeConfig(0o600)).list().hosts).toHaveLength(1)
    expect(() => loadHostBridgeRelay(writeConfig(0o644))).toThrow(/readable only by its owner/)
  })

  it('refuses an enrollment file that anyone but its owner can write', () => {
    expect(
      loadHostBridgeRelay(writeConfig(0o600, { configMode: 0o644 })).list().hosts
    ).toHaveLength(1)
    expect(() => loadHostBridgeRelay(writeConfig(0o600, { configMode: 0o664 }))).toThrow(
      /writable only by its owner/
    )
    expect(() => loadHostBridgeRelay(writeConfig(0o600, { configMode: 0o646 }))).toThrow(
      /writable only by its owner/
    )
  })

  it('refuses a host enrolled with the command key itself', () => {
    expect(() => loadHostBridgeRelay(writeConfig(0o600, { hostIsCommandKey: true }))).toThrow(
      /must not be enrolled with the command key/
    )
  })
})
