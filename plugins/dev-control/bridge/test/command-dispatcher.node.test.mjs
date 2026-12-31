import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  BridgeCommandDispatcher,
  canonicalizeBridgeJson,
  getCommandSignedBody,
  openSqliteCommandResultStore,
  openSqliteDurableSpool,
  sha256CanonicalBridgeJson,
} from '@sara/dev-control/bridge'

// DEV-602: the command/result state machine driven through the bridge's command entry
// (`BridgeCommandDispatcher.receive` / `report`), against the production SQLite command-result
// store and the production SQLite upstream spool. Engine adapters are deterministic in-process
// fakes for Claude Code and Codex; nothing here spawns an engine or opens a network connection.

const NOW = Date.parse('2026-09-25T09:00:00.000Z')
const HOST_ID = '24ed1aa4-3b98-43e2-931c-420b72b7c064'
const PROJECT = 'sample-project'
const ENGINES = ['claude_code', 'codex']

const exportRawKey = (publicKey) =>
  publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
const coreKeys = generateKeyPairSync('ed25519')
const hostKeys = generateKeyPairSync('ed25519')
const commandKey = { keyId: 'core-command-key', publicKeyBase64: exportRawKey(coreKeys.publicKey) }
const hostSigner = {
  keyId: 'host-result-key',
  publicKeyBase64: exportRawKey(hostKeys.publicKey),
  sign: async (payload) =>
    sign(null, Buffer.from(payload, 'utf8'), hostKeys.privateKey).toString('base64'),
}

const roots = []
const closables = []

afterEach(async () => {
  await Promise.allSettled(closables.splice(0).map((store) => store.close()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const testRoot = () => {
  const parent = mkdtempSync(join(process.cwd(), '.sara-dev-control-dispatcher-'))
  chmodSync(parent, 0o700)
  roots.push(parent)
  return parent
}

class FakeAdapter {
  constructor(engine) {
    this.engine = engine
    this.dispatched = []
  }

  async dispatch(command, signal) {
    this.dispatched.push({ command, signal })
  }

  last() {
    return this.dispatched[this.dispatched.length - 1]
  }
}

const allowAll = { authorise: () => ({ outcome: 'authorised' }) }

const signedCommand = (engine, overrides = {}) => {
  const payload = {
    engine,
    workspace_key: 'workspace-main',
    worktree_key: 'worktree-main',
    objective: `run the ${engine} objective`,
    mode: 'headless',
    profile_key: 'default',
    claims: [],
  }
  const base = {
    message_type: 'command',
    schema_version: 1,
    command_id: randomUUID(),
    issued_at: new Date(NOW - 1_000).toISOString(),
    expires_at: new Date(NOW + 240_000).toISOString(),
    host_id: HOST_ID,
    project_key: PROJECT,
    authority: 'operator',
    idempotency_key: `idem-${randomUUID()}`,
    payload_sha256: sha256CanonicalBridgeJson(payload),
    signed_body_sha256: '0'.repeat(64),
    signature_algorithm: 'ed25519',
    key_id: commandKey.keyId,
    signature: Buffer.alloc(64).toString('base64'),
    command_type: 'session.start',
    session_key: null,
    payload,
    ...overrides,
  }
  const signedBody = getCommandSignedBody(base)
  return {
    ...base,
    signed_body_sha256: sha256CanonicalBridgeJson(signedBody),
    signature: sign(
      null,
      Buffer.from(canonicalizeBridgeJson(signedBody)),
      coreKeys.privateKey
    ).toString('base64'),
  }
}

/** Opens the production stores in `parent` and a dispatcher over them. */
const openBridge = async (parent, options = {}) => {
  const clock = options.clock ?? {
    value: NOW,
    now() {
      return this.value
    },
  }
  const store = await openSqliteCommandResultStore({
    rootDirectory: join(parent, 'command-results'),
    clock,
  })
  const spool = await openSqliteDurableSpool({ rootDirectory: join(parent, 'spool'), clock })
  closables.push(store, spool)
  const adapters = ENGINES.map((engine) => new FakeAdapter(engine))
  const dispatcher = new BridgeCommandDispatcher({
    hostId: HOST_ID,
    projectKey: PROJECT,
    clock,
    commandKey,
    commandAuthority: allowAll,
    hostSigner,
    store,
    upstream: spool,
    adapters,
    maxAttempts: options.maxAttempts ?? 3,
    waiverAuthority: options.waiverAuthority,
  })
  return {
    clock,
    store,
    spool,
    dispatcher,
    adapter: (engine) => adapters.find((adapter) => adapter.engine === engine),
    close: async () => {
      await store.close()
      await spool.close()
    },
  }
}

const identity = (dispatched) => ({
  commandId: dispatched.command.commandId,
  idempotencyKey: dispatched.command.idempotencyKey,
  payloadSha256: dispatched.command.payloadSha256,
  attempt: dispatched.command.attempt,
})

const accepted = { status: 'accepted' }
const succeeded = { status: 'succeeded', result: { exit_code: 0 } }
const transient = { status: 'failed', code: 'ENGINE_BUSY', message: 'busy', retryable: true }

/** Every result queued upstream, oldest first, without consuming it for later assertions. */
const upstream = async (bridge) => {
  const claimed = await bridge.spool.claim({
    now: bridge.clock.now(),
    limit: 100,
    leaseId: `inspect-${randomUUID()}`,
    leaseExpiresAt: bridge.clock.now() + 1,
  })
  return claimed.map((record) => ({
    command: record.payload.command_id,
    status: record.payload.status,
    code: record.payload.error?.code ?? null,
  }))
}

describe('DEV-602 bridge command path', () => {
  for (const engine of ENGINES) {
    it(`${engine}: a delivered, acknowledged command stays pending until the adapter applies it`, async () => {
      const bridge = await openBridge(testRoot())
      const envelope = signedCommand(engine)

      const received = await bridge.dispatcher.receive(envelope)
      assert.equal(received.ok, true)
      assert.equal(received.disposition, 'dispatched')
      const adapter = bridge.adapter(engine)
      assert.equal(adapter.dispatched.length, 1)
      assert.equal(adapter.last().command.attempt, 1)
      assert.equal(adapter.last().command.engine, engine)

      const delivered = await bridge.store.get(envelope.command_id)
      assert.equal(delivered.applicationState, 'unapplied')
      assert.equal(delivered.acknowledgedAtMs, null)

      bridge.clock.value += 1_000
      const ack = await bridge.dispatcher.report({ ...identity(adapter.last()), outcome: accepted })
      assert.equal(ack.ok, true)
      assert.equal(ack.disposition, 'acknowledged')

      const pending = await bridge.store.get(envelope.command_id)
      assert.equal(pending.applicationState, 'acknowledged')
      assert.equal(pending.terminalOutcome, null)
      assert.equal(pending.appliedAtMs, null)
      assert.deepEqual(await upstream(bridge), [
        { command: envelope.command_id, status: 'accepted', code: null },
      ])
    })
  }

  it('records applied exactly once under a transient retry and duplicate delivery', async () => {
    const bridge = await openBridge(testRoot())
    const envelope = signedCommand('codex')
    await bridge.dispatcher.receive(envelope)
    const adapter = bridge.adapter('codex')

    bridge.clock.value += 1_000
    const failed = await bridge.dispatcher.report({
      ...identity(adapter.last()),
      outcome: transient,
    })
    assert.equal(failed.ok, true)
    assert.equal(failed.disposition, 'failure_recorded')
    assert.equal(adapter.dispatched.length, 2, 'a retryable failure is re-dispatched')
    assert.equal(adapter.last().command.attempt, 2)
    const retried = await bridge.store.get(envelope.command_id)
    assert.equal(retried.applicationState, 'unapplied')
    assert.equal(retried.deliveryAttempts, 2)
    assert.equal(retried.retryCount, 1)

    const duplicateDelivery = await bridge.dispatcher.receive(envelope)
    assert.equal(duplicateDelivery.disposition, 'duplicate')
    assert.equal(adapter.dispatched.length, 2, 'duplicate delivery does not start another run')

    bridge.clock.value += 1_000
    const applied = await bridge.dispatcher.report({
      ...identity(adapter.last()),
      outcome: succeeded,
    })
    assert.equal(applied.disposition, 'applied')
    const repeat = await bridge.dispatcher.report({
      ...identity(adapter.last()),
      outcome: succeeded,
    })
    assert.equal(repeat.ok, true)
    assert.equal(repeat.disposition, 'duplicate')
    const redelivered = await bridge.dispatcher.receive(envelope)
    assert.equal(redelivered.disposition, 'already_terminal')
    assert.equal(adapter.dispatched.length, 2)

    const record = await bridge.store.get(envelope.command_id)
    assert.equal(record.applicationState, 'applied')
    assert.equal(record.terminalOutcome, 'applied')
    assert.equal(record.retryCount, 1)
    const queued = await upstream(bridge)
    assert.deepEqual(
      queued.map((entry) => entry.status),
      ['failed', 'succeeded'],
      'upstream carries the transient failure and exactly one applied result'
    )
  })

  it('exhausts retries into a terminal failure and refuses results after it', async () => {
    const bridge = await openBridge(testRoot(), { maxAttempts: 2 })
    const envelope = signedCommand('claude_code')
    await bridge.dispatcher.receive(envelope)
    const adapter = bridge.adapter('claude_code')
    await bridge.dispatcher.report({ ...identity(adapter.last()), outcome: transient })
    const exhausted = await bridge.dispatcher.report({
      ...identity(adapter.last()),
      outcome: transient,
    })
    assert.equal(exhausted.ok, true)
    assert.equal(exhausted.record.terminalOutcome, 'failed')
    assert.equal(exhausted.record.failureCode, 'RETRY_EXHAUSTED')
    assert.equal(adapter.dispatched.length, 2)
    const late = await bridge.dispatcher.report({ ...identity(adapter.last()), outcome: succeeded })
    assert.equal(late.ok, false)
    assert.equal(late.reason, 'STATE_CONFLICT')
  })

  it('rejects a result that belongs to another run or dispatch without mutating the command', async () => {
    const bridge = await openBridge(testRoot())
    const envelope = signedCommand('claude_code')
    await bridge.dispatcher.receive(envelope)
    const adapter = bridge.adapter('claude_code')
    const firstRun = identity(adapter.last())
    await bridge.dispatcher.report({ ...firstRun, outcome: transient })
    const before = await bridge.store.get(envelope.command_id)

    const staleRun = await bridge.dispatcher.report({ ...firstRun, outcome: succeeded })
    assert.deepEqual(staleRun, { ok: false, reason: 'STALE_ATTEMPT', currentAttempt: 2 })

    const current = identity(adapter.last())
    const wrongDispatch = await bridge.dispatcher.report({
      ...current,
      idempotencyKey: 'idem-of-another-dispatch',
      outcome: succeeded,
    })
    assert.equal(wrongDispatch.reason, 'IDEMPOTENCY_MISMATCH')
    const wrongPayload = await bridge.dispatcher.report({
      ...current,
      payloadSha256: 'b'.repeat(64),
      outcome: succeeded,
    })
    assert.equal(wrongPayload.reason, 'PAYLOAD_MISMATCH')
    const unknownCommand = await bridge.dispatcher.report({
      ...current,
      commandId: randomUUID(),
      outcome: succeeded,
    })
    assert.equal(unknownCommand.reason, 'COMMAND_NOT_FOUND')

    assert.deepEqual(await bridge.store.get(envelope.command_id), before)
    assert.deepEqual(
      (await upstream(bridge)).map((entry) => entry.status),
      ['failed'],
      'no rejected result reaches upstream'
    )
  })

  it('keeps a cancelled command cancelled when a late result arrives', async () => {
    const bridge = await openBridge(testRoot())
    const envelope = signedCommand('codex')
    await bridge.dispatcher.receive(envelope)
    const adapter = bridge.adapter('codex')
    const run = adapter.last()
    await bridge.dispatcher.report({ ...identity(run), outcome: accepted })

    const cancelled = await bridge.dispatcher.cancel(envelope.command_id, 'operator stopped it')
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.record.terminalOutcome, 'failed')
    assert.equal(cancelled.record.failureCode, 'CANCELLED')
    assert.equal(run.signal.aborted, true, 'the live run is aborted')

    for (const outcome of [succeeded, accepted, transient]) {
      const late = await bridge.dispatcher.report({ ...identity(run), outcome })
      assert.equal(late.ok, false)
      assert.equal(late.reason, 'STATE_CONFLICT')
    }
    assert.equal((await bridge.dispatcher.receive(envelope)).disposition, 'already_terminal')
    assert.equal(adapter.dispatched.length, 1)
    const record = await bridge.store.get(envelope.command_id)
    assert.equal(record.failureCode, 'CANCELLED')
    assert.equal(record.appliedAtMs, null)
    assert.deepEqual(
      (await upstream(bridge)).map((entry) => [entry.status, entry.code]),
      [
        ['accepted', null],
        ['failed', 'CANCELLED'],
      ]
    )
  })

  it('refuses an unauthorised waiver and records an authorised one', async () => {
    const authorisations = []
    const waiverAuthority = {
      authoriseWaiver: async (input) => {
        authorisations.push(input.actor)
        return input.actor === 'release-owner'
          ? { outcome: 'authorised' }
          : { outcome: 'refused', reason: 'actor holds no waiver grant' }
      },
    }
    const unconfigured = await openBridge(testRoot())
    const first = signedCommand('claude_code')
    await unconfigured.dispatcher.receive(first)
    const refusedByDefault = await unconfigured.dispatcher.waive({
      commandId: first.command_id,
      actor: 'release-owner',
      reason: 'host decommissioned',
    })
    assert.equal(refusedByDefault.reason, 'WAIVER_UNAUTHORIZED')
    assert.equal((await unconfigured.store.get(first.command_id)).applicationState, 'unapplied')

    const bridge = await openBridge(testRoot(), { waiverAuthority })
    const envelope = signedCommand('claude_code')
    await bridge.dispatcher.receive(envelope)
    const run = bridge.adapter('claude_code').last()
    const refused = await bridge.dispatcher.waive({
      commandId: envelope.command_id,
      actor: 'intruder',
      reason: 'skip it',
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'WAIVER_UNAUTHORIZED')
    const unchanged = await bridge.store.get(envelope.command_id)
    assert.equal(unchanged.applicationState, 'unapplied')
    assert.equal(unchanged.waiverActor, null)

    const waived = await bridge.dispatcher.waive({
      commandId: envelope.command_id,
      actor: 'release-owner',
      reason: 'host decommissioned',
    })
    assert.equal(waived.ok, true)
    assert.equal(waived.record.applicationState, 'waived')
    assert.equal(waived.record.terminalOutcome, 'waived')
    assert.equal(waived.record.waiverActor, 'release-owner')
    assert.equal(waived.record.appliedAtMs, null, 'a waiver is not an application')
    assert.equal(run.signal.aborted, true)
    assert.deepEqual(authorisations, ['intruder', 'release-owner'])

    const late = await bridge.dispatcher.report({ ...identity(run), outcome: succeeded })
    assert.equal(late.reason, 'STATE_CONFLICT')
  })

  it('refuses a command type the bridge cannot dispatch before recording a delivery', async () => {
    const bridge = await openBridge(testRoot())
    const probe = signedCommand('claude_code', {
      command_type: 'inventory.refresh',
      payload: { scope: 'all' },
      payload_sha256: sha256CanonicalBridgeJson({ scope: 'all' }),
    })
    const refused = await bridge.dispatcher.receive(probe)
    assert.deepEqual(refused, { ok: false, reason: 'AUTHORITY_REFUSED' })
    assert.equal(await bridge.store.get(probe.command_id), null)
  })

  it('resumes from SQLite after a restart mid-flight without losing or repeating work', async () => {
    const parent = testRoot()
    const clock = {
      value: NOW,
      now() {
        return this.value
      },
    }
    const before = await openBridge(parent, { clock })
    const inFlight = signedCommand('claude_code')
    const finished = signedCommand('codex')
    await before.dispatcher.receive(inFlight)
    await before.dispatcher.receive(finished)
    const lostRun = before.adapter('claude_code').last()
    await before.dispatcher.report({ ...identity(lostRun), outcome: accepted })
    await before.dispatcher.report({
      ...identity(before.adapter('codex').last()),
      outcome: succeeded,
    })
    await before.close()

    clock.value += 5_000
    const after = await openBridge(parent, { clock })
    const survived = await after.store.get(inFlight.command_id)
    assert.equal(survived.applicationState, 'acknowledged', 'the acknowledgement survived')
    assert.equal(survived.deliveryAttempts, 1)

    const resumed = await after.dispatcher.receive(inFlight)
    assert.equal(resumed.ok, true)
    assert.equal(resumed.disposition, 'resumed')
    const adapter = after.adapter('claude_code')
    assert.equal(adapter.dispatched.length, 1)
    assert.equal(adapter.last().command.attempt, 2)

    const late = await after.dispatcher.report({ ...identity(lostRun), outcome: succeeded })
    assert.deepEqual(late, { ok: false, reason: 'STALE_ATTEMPT', currentAttempt: 2 })
    const applied = await after.dispatcher.report({
      ...identity(adapter.last()),
      outcome: succeeded,
    })
    assert.equal(applied.disposition, 'applied')

    const again = await after.dispatcher.receive(finished)
    assert.equal(again.disposition, 'already_terminal')
    assert.equal(after.adapter('codex').dispatched.length, 0, 'an applied command is not re-run')

    const queued = await upstream(after)
    assert.deepEqual(
      queued.map((entry) => [entry.command, entry.status, entry.code]),
      [
        [inFlight.command_id, 'accepted', null],
        [finished.command_id, 'succeeded', null],
        [inFlight.command_id, 'failed', 'BRIDGE_RESTARTED'],
        [inFlight.command_id, 'succeeded', null],
      ],
      'results queued before the restart are still upstream-bound after it'
    )
    const record = await after.store.get(inFlight.command_id)
    assert.equal(record.terminalOutcome, 'applied')
    assert.equal(record.retryCount, 1)
  })
})
