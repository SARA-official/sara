import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign, verify, createPublicKey } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'

import {
  BridgeCommandDispatcher,
  BridgeConfigError,
  BridgeRuntime,
  FailClosedEngineAdapter,
  buildHostSigningPayload,
  canonicalizeBridgeJson,
  getCommandSignedBody,
  openSqliteCommandResultStore,
  openSqliteDurableSpool,
  parseBridgeConfig,
  probeOnlyCommandAuthority,
  reconcileTerminalResults,
  sha256CanonicalBridgeJson,
  terminalResultSpoolId,
} from '@sara/dev-control/bridge'

// The bridge process pieces against the production SQLite ledger and spool: the fail-closed probe
// path, the drain's acknowledge / retry / dead-letter decisions, the terminal-result reconciliation
// that closes the ledger-commit/spool-enqueue crash window, and configuration refusal. Core is a
// stub transport here; the HTTP round trip against real Core routes is proven in
// apps/core/src/plugins/host-bridge/round-trip.test.ts.

const HOST_ID = '5a0d7c6e-5a8b-4a53-9f55-6d8e2f0a1b2c'
const PROJECT = 'sara'
const raw = (publicKey) =>
  publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
const coreKeys = generateKeyPairSync('ed25519')
const hostKeys = generateKeyPairSync('ed25519')
const commandKey = { keyId: 'core-command-1', publicKeyBase64: raw(coreKeys.publicKey) }
const signer = {
  keyId: 'host-key-1',
  publicKeyBase64: raw(hostKeys.publicKey),
  sign: async (payload) =>
    sign(null, Buffer.from(payload, 'utf8'), hostKeys.privateKey).toString('base64'),
}
const clock = { now: () => Date.now() }

const roots = []
const closables = []
afterEach(async () => {
  await Promise.allSettled(closables.splice(0).map((closable) => closable.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const testRoot = () => {
  const root = mkdtempSync(join(process.cwd(), '.sara-dev-control-runtime-'))
  chmodSync(root, 0o700)
  roots.push(root)
  return root
}

const probeCommand = (engine = 'codex') => {
  const payload = { engine }
  const now = Date.now()
  const unsigned = {
    message_type: 'command',
    schema_version: 1,
    command_id: randomUUID(),
    issued_at: new Date(now - 1_000).toISOString(),
    expires_at: new Date(now + 240_000).toISOString(),
    host_id: HOST_ID,
    project_key: PROJECT,
    authority: 'operator',
    idempotency_key: `adapter.probe:${randomUUID()}`,
    payload_sha256: sha256CanonicalBridgeJson(payload),
    signature_algorithm: 'ed25519',
    key_id: commandKey.keyId,
    command_type: 'adapter.probe',
    session_key: null,
    payload,
  }
  const signedBody = getCommandSignedBody(unsigned)
  return {
    ...unsigned,
    signed_body_sha256: sha256CanonicalBridgeJson(signedBody),
    signature: sign(
      null,
      Buffer.from(canonicalizeBridgeJson(signedBody)),
      coreKeys.privateKey
    ).toString('base64'),
  }
}

const openBridge = async (root, upstream) => {
  const store = await openSqliteCommandResultStore({ rootDirectory: join(root, 'ledger'), clock })
  const spool = await openSqliteDurableSpool({ rootDirectory: join(root, 'spool'), clock })
  closables.push(store, spool)
  const report = (result) => dispatcher.report(result)
  const dispatcher = new BridgeCommandDispatcher({
    hostId: HOST_ID,
    projectKey: PROJECT,
    clock,
    commandKey,
    commandAuthority: probeOnlyCommandAuthority,
    hostSigner: signer,
    store,
    upstream: upstream ?? spool,
    adapters: [
      new FailClosedEngineAdapter('claude_code', report),
      new FailClosedEngineAdapter('codex', report),
    ],
  })
  return { store, spool, dispatcher }
}

/** A Core stand-in that verifies the host signature and answers from a scripted list. */
const scriptedCore = (answers) => {
  const received = []
  return {
    received,
    transport: {
      async post(path, message) {
        const auth = { ...message.auth }
        delete auth.signature
        const body = { ...message }
        delete body.auth
        assert.equal(auth.body_sha256, sha256CanonicalBridgeJson(body))
        assert.equal(
          verify(
            null,
            Buffer.from(buildHostSigningPayload(auth)),
            createPublicKey(hostKeys.privateKey),
            Buffer.from(message.auth.signature, 'base64')
          ),
          true
        )
        received.push({ path, message })
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        return answer ?? { status: 200, body: { disposition: 'recorded' } }
      },
    },
  }
}

const runtimeFor = (bridge, core) =>
  new BridgeRuntime({
    hostId: HOST_ID,
    clock,
    signer,
    transport: core.transport,
    dispatcher: bridge.dispatcher,
    spool: bridge.spool,
    buildSha256: 'a'.repeat(64),
  })

describe('bridge runtime against the SQLite ledger and spool', () => {
  it('answers a polled probe with ADAPTER_UNAVAILABLE and drains it signed', async () => {
    const bridge = await openBridge(testRoot())
    const command = probeCommand('claude_code')
    const core = scriptedCore([{ status: 200, body: { commands: [command] } }])
    const runtime = runtimeFor(bridge, core)

    const poll = await runtime.pollOnce()
    assert.deepEqual(poll.received, [{ commandId: command.command_id, outcome: 'dispatched' }])
    assert.equal(core.received[0].path, '/bridge/v1/heartbeat')
    assert.equal(core.received[0].message.status, 'ready')
    const record = await bridge.store.get(command.command_id)
    assert.equal(record.terminalOutcome, 'failed')
    assert.equal(record.failureCode, 'ADAPTER_UNAVAILABLE')
    assert.notEqual(await bridge.spool.reconcile(terminalResultSpoolId(command.command_id)), null)

    assert.deepEqual(await runtime.drainOnce(), { acknowledged: 1, retried: 0, deadLettered: 0 })
    const sent = core.received[1]
    assert.equal(sent.path, '/bridge/v1/commands/result')
    assert.equal(sent.message.status, 'failed')
    assert.equal(sent.message.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(sent.message.auth.path, '/bridge/v1/commands/result')
    assert.equal(
      (await bridge.spool.reconcile(terminalResultSpoolId(command.command_id))).state,
      'acknowledged'
    )
  })

  it('refuses anything but an operator-signed adapter.probe before it becomes a ledger record', async () => {
    const bridge = await openBridge(testRoot())
    const resign = (overrides) => {
      const tampered = { ...probeCommand(), ...overrides }
      tampered.payload_sha256 = sha256CanonicalBridgeJson(tampered.payload)
      const signedBody = getCommandSignedBody(tampered)
      return {
        ...tampered,
        signed_body_sha256: sha256CanonicalBridgeJson(signedBody),
        signature: sign(
          null,
          Buffer.from(canonicalizeBridgeJson(signedBody)),
          coreKeys.privateKey
        ).toString('base64'),
      }
    }
    for (const envelope of [
      resign({ authority: 'system' }),
      resign({
        command_type: 'session.start',
        payload: {
          engine: 'codex',
          workspace_key: 'w',
          worktree_key: 'w',
          objective: 'o',
          mode: 'headless',
          profile_key: 'default',
          claims: [],
        },
      }),
    ]) {
      assert.deepEqual(await bridge.dispatcher.receive(envelope), {
        ok: false,
        reason: 'AUTHORITY_REFUSED',
      })
      assert.equal(await bridge.store.get(envelope.command_id), null)
    }
  })

  it('retries a transport failure or 5xx and dead-letters a permanent refusal', async () => {
    const bridge = await openBridge(testRoot())
    const commands = [probeCommand(), probeCommand(), probeCommand()]
    for (const command of commands) await bridge.dispatcher.receive(command)
    const core = scriptedCore([
      new TypeError('fetch failed'),
      { status: 503, body: { code: 'PLUGIN_HOST_BRIDGE_NOT_CONFIGURED' } },
      { status: 404, body: { code: 'COMMAND_NOT_FOUND' } },
    ])
    const drain = await runtimeFor(bridge, core).drainOnce()
    assert.deepEqual(drain, { acknowledged: 0, retried: 2, deadLettered: 1 })
    const states = await Promise.all(
      commands.map(async (command) => {
        const record = await bridge.spool.reconcile(terminalResultSpoolId(command.command_id))
        return [record.state, record.failureCode]
      })
    )
    assert.deepEqual(states, [
      ['pending', 'TRANSPORT_TYPEERROR'],
      ['pending', 'CORE_503_PLUGIN_HOST_BRIDGE_NOT_CONFIGURED'],
      ['dead_letter', 'CORE_404_COMMAND_NOT_FOUND'],
    ])
  })

  it('re-queues a committed terminal result whose spool enqueue was lost, exactly once', async () => {
    const root = testRoot()
    const lost = { enqueue: async () => 'created' }
    const bridge = await openBridge(root, lost)
    const command = probeCommand()
    await bridge.dispatcher.receive(command)
    assert.equal((await bridge.store.get(command.command_id)).terminalOutcome, 'failed')
    assert.equal(await bridge.spool.depth(['pending']), 0)

    const first = await reconcileTerminalResults({
      ledger: bridge.store,
      spool: bridge.spool,
      clock,
    })
    assert.deepEqual(first.enqueued, [command.command_id])
    const second = await reconcileTerminalResults({
      ledger: bridge.store,
      spool: bridge.spool,
      clock,
    })
    assert.deepEqual(second.enqueued, [])
    const queued = await bridge.spool.reconcile(terminalResultSpoolId(command.command_id))
    assert.equal(queued.payload.error.code, 'ADAPTER_UNAVAILABLE')
    assert.equal(queued.payload.error.retryable, false)
  })
})

describe('bridge configuration', () => {
  const valid = {
    core_url: 'http://127.0.0.1:3041',
    host_id: HOST_ID,
    project_key: PROJECT,
    host_key: { key_id: 'host-key-1', private_key_path: '/etc/sara-bridge/host.pem' },
    command_key: { key_id: 'core-command-1', public_key_base64: commandKey.publicKeyBase64 },
    state_directory: '/var/lib/sara-bridge',
  }

  it('accepts a loopback Core and defaults the poll interval', () => {
    const config = parseBridgeConfig(valid)
    assert.equal(config.coreUrl, 'http://127.0.0.1:3041')
    assert.equal(config.pollIntervalMs, 5_000)
  })

  it('refuses a non-loopback Core, a relative path, a bad key and unknown keys', () => {
    for (const bad of [
      { ...valid, core_url: 'http://dev.hosted-sara.example' },
      { ...valid, core_url: 'https://127.0.0.1:3041' },
      { ...valid, core_url: 'http://127.0.0.1:3041/api' },
      { ...valid, state_directory: 'relative/dir' },
      { ...valid, command_key: { key_id: 'k', public_key_base64: 'not-a-key' } },
      { ...valid, host_id: 'not-a-uuid' },
      { ...valid, surprise: true },
      { ...valid, core_url: 'http://localhost.:3041' },
      { ...valid, core_url: 'http://[::ffff:127.0.0.1]:3041' },
      { ...valid, core_url: 'http://127.0.0.2:3041' },
      { ...valid, core_url: 'http://0.0.0.0:3041' },
      { ...valid, core_url: 'http://127.0.0.1.nip.io:3041' },
      { ...valid, core_url: 'http://user@127.0.0.1:3041' },
    ]) {
      assert.throws(() => parseBridgeConfig(bad), BridgeConfigError, bad.core_url)
    }
  })

  it('normalises alternative spellings of 127.0.0.1 to the loopback origin', () => {
    for (const spelling of [
      'http://2130706433:3041',
      'http://127.1:3041',
      'http://0x7f.0.0.1:3041',
    ])
      assert.equal(parseBridgeConfig({ ...valid, core_url: spelling }).coreUrl, valid.core_url)
  })
})

describe('bridge process start', () => {
  const main = join(dirname(fileURLToPath(import.meta.url)), '../../dist/bridge/src/main.js')

  // Starts main.js; once it logs `bridge.started` (or after `stopAfterMs`) it is sent SIGTERM.
  const start = async (configMode, keyMode, stopAfterMs = 20_000) => {
    const root = mkdtempSync(join(process.cwd(), '.sara-dev-control-main-'))
    chmodSync(root, 0o700)
    try {
      const keyPath = join(root, 'host.pem')
      writeFileSync(keyPath, hostKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }))
      chmodSync(keyPath, keyMode)
      const configPath = join(root, 'bridge.json')
      writeFileSync(
        configPath,
        JSON.stringify({
          core_url: 'http://127.0.0.1:9',
          host_id: HOST_ID,
          project_key: PROJECT,
          host_key: { key_id: 'host-key-1', private_key_path: keyPath },
          command_key: { key_id: 'core-command-1', public_key_base64: commandKey.publicKeyBase64 },
          state_directory: join(root, 'state'),
        })
      )
      chmodSync(configPath, configMode)
      const child = spawn(process.execPath, [main, '--config', configPath], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '' },
      })
      let stdout = ''
      const stop = setTimeout(() => child.kill('SIGTERM'), stopAfterMs)
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('"event":"bridge.started"'))
          setTimeout(() => child.kill('SIGTERM'), 300)
      })
      const status = await new Promise((resolve) => child.on('exit', (code) => resolve(code)))
      clearTimeout(stop)
      return { status, stdout }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('refuses to start with a configuration or host key readable by others', async () => {
    for (const [configMode, keyMode] of [
      [0o644, 0o600],
      [0o600, 0o640],
    ]) {
      const run = await start(configMode, keyMode)
      assert.equal(run.status, 1)
      assert.match(run.stdout, /bridge\.refused_to_start/)
      assert.match(run.stdout, /readable only by its owner/)
      assert.doesNotMatch(run.stdout, /PRIVATE KEY/)
    }
  })

  it('starts with owner-only files and stops cleanly on SIGTERM', async () => {
    const run = await start(0o600, 0o600)
    assert.equal(run.status, 0)
    assert.doesNotMatch(run.stdout, /refused_to_start/)
    assert.match(run.stdout, /"event":"bridge\.started"/)
    assert.match(run.stdout, /"event":"bridge\.stopped","exit_code":0/)
    assert.doesNotMatch(run.stdout, /PRIVATE KEY/)
  })
})
