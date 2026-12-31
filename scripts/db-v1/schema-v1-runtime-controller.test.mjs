import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  SHARED_ADOPTION_WRITERS,
  SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
  canonicalJson,
  sha256,
  validateWriterPauseEvidence,
} from './lib.mjs'
import {
  RUNTIME_BINDINGS,
  assertActiveWriterPause,
  assertDeploymentLockHeld,
  assertOrphanedWriterPause,
  assertRecoverableRuntimeState,
  assertReconnectFence,
  buildControllerHeartbeat,
  buildEngagementJournal,
  buildWriterPauseEvidence,
  buildTransactionState,
  captureRuntimeState,
  SYSTEM_PATH,
  cleanupRuntimeUnderLease,
  controllerChildEnvironment,
  controllerHeartbeatPath,
  drainDatabaseSessionsUnderFence,
  engageReconnectFence,
  engagementJournalPath,
  inspectDeploymentLock,
  installSignalCleanup,
  invalidateWriterPauseEvidence,
  loadAndAssertActiveWriterPause,
  recoverOrphanedRuntime,
  recordEngagementJournalEvent,
  resumeRuntime,
  validateAuthorization,
  validateControllerHeartbeat,
  waitForResumeRequest,
} from './schema-v1-runtime-controller.mjs'

const release = {
  baseline_package_sha256: 'a'.repeat(64),
  cutover_manifest_sha256: 'b'.repeat(64),
  cutover_upgrade_sha256: 'c'.repeat(64),
  producer_git_commit_sha: 'd'.repeat(40),
}
const target = {
  database: 'sara',
  database_oid: '16384',
  host: '127.0.0.1',
  port: 54322,
  system_identifier: '7493982749382749382',
}
const deploymentLock = {
  device: '42',
  holder_kind: 'schema-v1-runtime-controller',
  holder_pid: '1234',
  holder_start_time_ticks: '5678',
  inode: '314159',
  path: '/run/sara-deploy/global.lock',
  schema: 'sara.schema-v1-deployment-lock.v1',
}
const deploymentLockOptions = {
  inspect: () => ({
    device: deploymentLock.device,
    inode: deploymentLock.inode,
    path: deploymentLock.path,
    schema: deploymentLock.schema,
  }),
  isContended: () => true,
  isHolderActive: () => true,
}
const seal = (value) => ({ ...value, sha256: sha256(canonicalJson(value)) })

function authorization(command, overrides = {}) {
  return seal({
    expires_at: '2026-09-12T18:10:00.000Z',
    ...(command === 'pause' ? { fence_expires_at: '2026-09-12T19:30:00.000Z' } : {}),
    inventory_sha256: SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
    issued_at: '2026-09-12T18:00:00.000Z',
    operation: `${command}-schema-v1-writers-and-ingress`,
    ...(command === 'resume' ? { pause_authorization_sha256: 'f'.repeat(64) } : {}),
    release,
    schema: 'sara.schema-v1-runtime-controller-authorization.v1',
    target,
    transaction_id: 'e'.repeat(64),
    ...overrides,
  })
}

function runtimeFixture() {
  const events = []
  const pm2 = new Map(
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'pm2').map(
      ({ requires_target_match: requiresTargetMatch, runtime }) => [
        runtime,
        {
          ...(requiresTargetMatch === true
            ? {
                database_target: {
                  database: target.database,
                  host: target.host,
                  port: target.port,
                },
              }
            : {}),
          pid: 100,
          status: 'online',
        },
      ]
    )
  )
  const docker = new Map(
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'docker').map(({ runtime }, index) => [
      runtime,
      {
        container_id: String(index + 1).padStart(64, 'a'),
        paused: false,
        restart_policy: 'unless-stopped',
        running: true,
      },
    ])
  )
  const byId = (id) => [...docker.values()].find((state) => state.container_id === id)
  return {
    events,
    runtime: {
      inspectPm2(name) {
        return { ...pm2.get(name) }
      },
      stopPm2(name) {
        events.push(`pm2:stop:${name}`)
        pm2.set(name, { ...pm2.get(name), pid: 0, status: 'stopped' })
      },
      startPm2(name) {
        events.push(`pm2:start:${name}`)
        pm2.set(name, { ...pm2.get(name), pid: 200, status: 'online' })
      },
      savePm2() {
        events.push('pm2:save')
      },
      inspectDocker(name) {
        return { ...docker.get(name) }
      },
      disableDockerRestart(id) {
        events.push(`docker:restart-no:${id}`)
        byId(id).restart_policy = 'no'
      },
      restoreDockerRestart(id, policy) {
        events.push(`docker:restart:${policy}:${id}`)
        byId(id).restart_policy = policy
      },
      pauseDocker(id) {
        events.push(`docker:pause:${id}`)
        byId(id).paused = true
      },
      unpauseDocker(id) {
        events.push(`docker:unpause:${id}`)
        byId(id).paused = false
      },
    },
  }
}

function pausedContract({ heartbeatAt = '2026-09-12T18:05:02.000Z' } = {}) {
  const pauseAuthorization = validateAuthorization(authorization('pause'), {
    command: 'pause',
    now: new Date('2026-09-12T18:05:00.000Z'),
  })
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  const state = buildTransactionState(pauseAuthorization, entries, deploymentLock)
  let journal = buildEngagementJournal(state)
  const record = (phase, step) => {
    journal = recordEngagementJournalEvent({ journal, phase, state, step })
  }
  engageReconnectFence(fixture.runtime, entries, {
    afterStep: (step) => record('after', step),
    beforeStep: (step) => record('before', step),
  })
  const evidence = buildWriterPauseEvidence({
    authorization: pauseAuthorization,
    deploymentLock,
    fenceEngagedAt: new Date('2026-09-12T18:05:01.000Z'),
    observedAt: new Date('2026-09-12T18:05:02.000Z'),
  })
  const heartbeat = buildControllerHeartbeat({
    evidence,
    observedAt: new Date(heartbeatAt),
    state,
  })
  return { entries, evidence, fixture, heartbeat, journal, pauseAuthorization, state }
}

test('runtime bindings exactly cover the validator-owned writer and ingress inventory', () => {
  assert.deepEqual(
    RUNTIME_BINDINGS.map(({ writer }) => writer),
    [...SHARED_ADOPTION_WRITERS]
  )
  assert.deepEqual(
    RUNTIME_BINDINGS.filter(({ requires_target_match: required }) => required === true).map(
      ({ runtime }) => runtime
    ),
    ['sara-core-demo']
  )
})

test('Demo Core is fenced only after its measured database target matches the shared target', () => {
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  assert.deepEqual(entries.find(({ runtime }) => runtime === 'sara-core-demo')?.database_target, {
    database: target.database,
    host: target.host,
    port: target.port,
  })

  const missing = runtimeFixture()
  const inspectMissing = missing.runtime.inspectPm2
  missing.runtime.inspectPm2 = (name) => {
    if (name === 'sara-core-demo')
      throw new Error('expected exactly one PM2 process sara-core-demo')
    return inspectMissing(name)
  }
  assert.throws(
    () => captureRuntimeState(missing.runtime, target),
    /expected exactly one PM2 process sara-core-demo/u
  )

  const isolated = runtimeFixture()
  const inspectIsolated = isolated.runtime.inspectPm2
  isolated.runtime.inspectPm2 = (name) => {
    const state = inspectIsolated(name)
    return name === 'sara-core-demo'
      ? {
          ...state,
          database_target: { database: 'sara_demo', host: '127.0.0.1', port: 55432 },
        }
      : state
  }
  assert.throws(
    () => captureRuntimeState(isolated.runtime, target),
    /targets a different database and is refused before pause/u
  )
  assert.equal(isolated.events.length, 0)
})

test('pause authorization is exact, release-bound, current, and self-digested', () => {
  const now = new Date('2026-09-12T18:05:00.000Z')
  assert.equal(
    validateAuthorization(authorization('pause'), { command: 'pause', now }).target,
    target
  )
  assert.throws(
    () =>
      validateAuthorization(authorization('pause', { inventory_sha256: '0'.repeat(64) }), {
        command: 'pause',
        now,
      }),
    /invalid exact contract/u
  )
  assert.throws(
    () =>
      validateAuthorization({ ...authorization('pause'), extra: true }, { command: 'pause', now }),
    /invalid exact contract/u
  )
  assert.throws(
    () =>
      validateAuthorization(authorization('pause'), {
        command: 'pause',
        now: new Date('2026-09-12T19:00:00.000Z'),
      }),
    /stale/u
  )
})

test('controller stops and persists PM2 writers, freezes exact containers, and restores prior state', () => {
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  engageReconnectFence(fixture.runtime, entries)
  assertReconnectFence(fixture.runtime, entries)
  assert.equal(
    fixture.events.filter((event) => event.startsWith('pm2:stop:')).length,
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'pm2').length
  )
  assert.equal(fixture.events.filter((event) => event.startsWith('docker:pause:')).length, 8)
  assert.ok(fixture.events.includes('pm2:save'))
  resumeRuntime(fixture.runtime, entries)
  assert.equal(
    fixture.events.filter((event) => event.startsWith('pm2:start:')).length,
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'pm2').length
  )
  assert.equal(fixture.events.filter((event) => event.startsWith('docker:unpause:')).length, 8)
})

test('continuous deployment lock proof rejects an uncontended or substituted lock', () => {
  assert.deepEqual(assertDeploymentLockHeld(deploymentLock, deploymentLockOptions), deploymentLock)
  assert.throws(
    () =>
      assertDeploymentLockHeld(deploymentLock, {
        inspect: () => deploymentLock,
        isContended: () => false,
        isHolderActive: () => true,
      }),
    /not held/u
  )
  assert.throws(
    () =>
      assertDeploymentLockHeld(deploymentLock, {
        inspect: () => ({ ...deploymentLock, inode: '271828' }),
        isContended: () => true,
        isHolderActive: () => true,
      }),
    /not held/u
  )
})

test(
  'privileged controller observes a root:root mode-0700 directory and mode-0600 lock before flock contention',
  {
    skip:
      process.getuid?.() === 0 ? false : 'requires the privileged db-forward execution boundary',
  },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sara-runtime-controller-lock-'))
    const lockPath = join(directory, 'global.lock')
    writeFileSync(lockPath, '', { mode: 0o600 })
    const identity = {
      ...inspectDeploymentLock(lockPath),
      holder_kind: 'schema-v1-runtime-controller',
      holder_pid: '1234',
      holder_start_time_ticks: '5678',
    }
    const holder = spawn('/usr/bin/flock', ['--exclusive', lockPath, '/usr/bin/sleep', '5'])
    const exited = new Promise((resolvePromise) => holder.once('exit', resolvePromise))
    try {
      let observed = false
      for (let attempt = 0; attempt < 50 && !observed; attempt += 1) {
        try {
          assertDeploymentLockHeld(identity, { isHolderActive: () => true })
          observed = true
        } catch {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
        }
      }
      assert.equal(observed, true)
    } finally {
      holder.kill('SIGTERM')
      await exited
    }
  }
)

test('controller rolls back every completed fence step when a later pause fails', () => {
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  const originalPause = fixture.runtime.pauseDocker
  let count = 0
  fixture.runtime.pauseDocker = (id) => {
    count += 1
    originalPause(id)
    if (count === 2) throw new Error('injected pause failure')
  }
  assert.throws(() => engageReconnectFence(fixture.runtime, entries), /injected pause failure/u)
  const second = runtimeFixture()
  assert.deepEqual(
    captureRuntimeState(fixture.runtime, target),
    captureRuntimeState(second.runtime, target)
  )
})

test('session drain closes persistent clients and rechecks the continuous fence', async () => {
  const sessions = new Set([101, 202])
  let fenceChecks = 0
  const receipt = await drainDatabaseSessionsUnderFence({
    assertFence: async () => {
      fenceChecks += 1
    },
    database: {
      listCompetingSessions: async () => [...sessions].map((pid) => ({ pid })),
      terminateSession: async (pid) => sessions.delete(pid),
    },
    now: () => new Date('2026-09-12T18:05:03.000Z'),
    target,
  })
  assert.equal(receipt.initial_session_count, 2)
  assert.equal(receipt.terminated_session_count, 2)
  assert.equal(receipt.remaining_session_count, 0)
  assert.equal(fenceChecks, 3)
})

test('session drain fails closed when a client reconnects before the mutation boundary', async () => {
  let reads = 0
  await assert.rejects(
    drainDatabaseSessionsUnderFence({
      assertFence: async () => {},
      database: {
        listCompetingSessions: async () => {
          reads += 1
          return reads === 1 ? [{ pid: 101 }] : [{ pid: 202 }]
        },
        terminateSession: async () => true,
      },
      target,
    }),
    /connected while the reconnect fence was active/u
  )
})

test('failed session drain leaves the recorded runtime fence available for authorized resume', async () => {
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  engageReconnectFence(fixture.runtime, entries)
  await assert.rejects(
    drainDatabaseSessionsUnderFence({
      assertFence: async () => assertReconnectFence(fixture.runtime, entries),
      database: {
        listCompetingSessions: async () => [{ pid: 101 }],
        terminateSession: async () => false,
      },
      target,
    }),
    /could not be terminated/u
  )
  assert.doesNotThrow(() => assertReconnectFence(fixture.runtime, entries))
  resumeRuntime(fixture.runtime, entries)
  assert.deepEqual(
    captureRuntimeState(fixture.runtime, target),
    captureRuntimeState(runtimeFixture().runtime, target)
  )
})

test('emitted receipt passes the canonical Schema V1 writer-pause validator', () => {
  const auth = validateAuthorization(authorization('pause'), {
    command: 'pause',
    now: new Date('2026-09-12T18:05:00.000Z'),
  })
  const evidence = buildWriterPauseEvidence({
    authorization: auth,
    deploymentLock,
    fenceEngagedAt: new Date('2026-09-12T18:05:01.000Z'),
    observedAt: new Date('2026-09-12T18:05:02.000Z'),
  })
  assert.equal(
    validateWriterPauseEvidence({
      document: evidence,
      now: new Date('2026-09-12T18:05:03.000Z'),
      releaseBinding: release,
      target: {
        expectedDatabase: target.database,
        expectedDatabaseOid: target.database_oid,
        expectedSystemIdentifier: target.system_identifier,
        host: target.host,
        port: String(target.port),
      },
    }).writers.length,
    SHARED_ADOPTION_WRITERS.length
  )
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  engageReconnectFence(fixture.runtime, entries)
  const state = buildTransactionState(auth, entries, deploymentLock)
  const heartbeat = buildControllerHeartbeat({
    evidence,
    observedAt: new Date('2026-09-12T18:05:03.000Z'),
    state,
  })
  assert.equal(
    assertActiveWriterPause({
      deploymentLockOptions,
      evidence,
      heartbeat,
      now: new Date('2026-09-12T18:05:03.000Z'),
      runtime: fixture.runtime,
      state,
    }).transactionId,
    auth.transaction_id
  )
  resumeRuntime(fixture.runtime, entries)
  assert.throws(
    () =>
      assertActiveWriterPause({
        deploymentLockOptions,
        evidence,
        heartbeat,
        now: new Date('2026-09-12T18:05:03.000Z'),
        runtime: fixture.runtime,
        state,
      }),
    /not stopped/u
  )
})

test('resume invalidation removes the configured active receipt path', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sara-runtime-controller-'))
  const evidencePath = join(directory, 'writer-pause.json')
  writeFileSync(evidencePath, '{}\n', { mode: 0o600 })
  const transactionId = 'e'.repeat(64)
  const invalidatedPath = invalidateWriterPauseEvidence(evidencePath, transactionId)
  assert.equal(readFileSync(invalidatedPath, 'utf8'), '{}\n')
  assert.throws(() => readFileSync(evidencePath, 'utf8'), /ENOENT/u)
})

test('a resume request between evidence validation and cutover prevents the mutation boundary', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sara-runtime-controller-race-'))
  const statePath = join(directory, 'state.json')
  const evidencePath = join(directory, 'writer-pause.json')
  const leasePath = `${statePath}.adoption.lock`
  const auth = validateAuthorization(authorization('pause'), {
    command: 'pause',
    now: new Date('2026-09-12T18:05:00.000Z'),
  })
  const fixture = runtimeFixture()
  const entries = captureRuntimeState(fixture.runtime, target)
  engageReconnectFence(fixture.runtime, entries)
  const state = buildTransactionState(auth, entries, deploymentLock)
  let journal = buildEngagementJournal(state)
  const record = (phase, step) => {
    journal = recordEngagementJournalEvent({ journal, phase, state, step })
  }
  engageReconnectFence(runtimeFixture().runtime, entries, {
    afterStep: (step) => record('after', step),
    beforeStep: (step) => record('before', step),
  })
  const evidence = buildWriterPauseEvidence({
    authorization: auth,
    deploymentLock,
    fenceEngagedAt: new Date('2026-09-12T18:05:01.000Z'),
    observedAt: new Date('2026-09-12T18:05:02.000Z'),
  })
  const evidenceBytes = `${JSON.stringify(evidence)}\n`
  const heartbeat = buildControllerHeartbeat({
    evidence,
    observedAt: new Date('2026-09-12T18:05:03.000Z'),
    state,
  })
  writeFileSync(statePath, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  writeFileSync(engagementJournalPath(statePath), `${JSON.stringify(journal)}\n`, {
    mode: 0o600,
  })
  writeFileSync(evidencePath, evidenceBytes, { mode: 0o400 })
  writeFileSync(controllerHeartbeatPath(statePath), `${JSON.stringify(heartbeat)}\n`, {
    mode: 0o400,
  })
  writeFileSync(leasePath, '', { mode: 0o600 })
  let mutationBegan = false
  assert.throws(() => {
    loadAndAssertActiveWriterPause({
      deploymentLockOptions,
      environment: {
        SARA_DB_V1_ADOPTION_LEASE_TRANSACTION_ID: auth.transaction_id,
        SARA_DB_V1_RUNTIME_CONTROLLER_STATE_PATH: statePath,
        SARA_DB_V1_WRITER_PAUSE_EVIDENCE_FILE_SHA256: sha256(evidenceBytes),
        SARA_DB_V1_WRITER_PAUSE_EVIDENCE_PATH: evidencePath,
      },
      isLeaseContended: () => true,
      now: new Date('2026-09-12T18:05:03.000Z'),
      releaseBinding: release,
      resumePending: () => true,
      runtime: fixture.runtime,
      target: {
        expectedDatabase: target.database,
        expectedDatabaseOid: target.database_oid,
        expectedSystemIdentifier: target.system_identifier,
        host: target.host,
        port: String(target.port),
      },
    })
    mutationBegan = true
  }, /resume was requested/u)
  assert.equal(mutationBegan, false)
})

test('controller children resolve pm2 beside the invoking node without widening the environment', () => {
  const environment = controllerChildEnvironment()
  assert.deepEqual(Object.keys(environment).sort(), ['HOME', 'PATH', 'USER'])
  assert.equal(environment.HOME, '/root')
  assert.equal(environment.USER, 'root')
  const [first, ...rest] = environment.PATH.split(':')
  assert.equal(first, dirname(process.execPath))
  assert.deepEqual(rest, SYSTEM_PATH.split(':'))
})

test('pause authorization separately binds a short initiation window and bounded fence lifetime', () => {
  const now = new Date('2026-09-12T18:05:00.000Z')
  const valid = validateAuthorization(authorization('pause'), { command: 'pause', now })
  const contract = pausedContract({ heartbeatAt: '2026-09-12T19:06:00.000Z' })
  assert.equal(contract.evidence.expires_at, valid.fence_expires_at)
  assert.equal(
    validateWriterPauseEvidence({
      document: contract.evidence,
      now: new Date('2026-09-12T19:06:03.000Z'),
      releaseBinding: release,
      target: {
        expectedDatabase: target.database,
        expectedDatabaseOid: target.database_oid,
        expectedSystemIdentifier: target.system_identifier,
        host: target.host,
        port: String(target.port),
      },
    }).transactionId,
    valid.transaction_id
  )
  assert.equal(
    assertActiveWriterPause({
      deploymentLockOptions,
      evidence: contract.evidence,
      heartbeat: contract.heartbeat,
      now: new Date('2026-09-12T19:06:03.000Z'),
      runtime: contract.fixture.runtime,
      state: contract.state,
    }).transactionId,
    valid.transaction_id
  )

  const { fence_expires_at: omitted, ...missingFence } = authorization('pause')
  assert.equal(omitted, '2026-09-12T19:30:00.000Z')
  assert.throws(
    () => validateAuthorization(missingFence, { command: 'pause', now }),
    /invalid exact contract/u
  )
  assert.equal(
    validateAuthorization(
      authorization('pause', { fence_expires_at: '2026-09-13T06:00:00.000Z' }),
      { command: 'pause', now }
    ).fence_expires_at,
    '2026-09-13T06:00:00.000Z'
  )
  assert.throws(
    () =>
      validateAuthorization(
        authorization('pause', { fence_expires_at: '2026-09-13T06:00:00.001Z' }),
        { command: 'pause', now }
      ),
    /stale|invalid/u
  )
  assert.throws(
    () =>
      validateAuthorization(
        { ...authorization('pause'), fence_expires_at: '2026-09-12T19:20:00.000Z' },
        { command: 'pause', now }
      ),
    /self-digest/u
  )
})

test('active adoption rejects a stale or tampered heartbeat without widening the fence', () => {
  const contract = pausedContract({ heartbeatAt: '2026-09-12T19:00:00.000Z' })
  assert.throws(
    () =>
      assertActiveWriterPause({
        deploymentLockOptions,
        evidence: contract.evidence,
        heartbeat: contract.heartbeat,
        now: new Date('2026-09-12T19:00:06.000Z'),
        runtime: contract.fixture.runtime,
        state: contract.state,
      }),
    /heartbeat is stale/u
  )
  assert.throws(
    () =>
      validateControllerHeartbeat({
        evidence: contract.evidence,
        heartbeat: { ...contract.heartbeat, observed_at: '2026-09-12T19:00:01.000Z' },
        now: new Date('2026-09-12T19:00:01.000Z'),
        state: contract.state,
      }),
    /heartbeat differs/u
  )
})

test('bounded fence expiry never performs an unauthorised automatic resume', async () => {
  const contract = pausedContract()
  let heartbeatWrites = 0
  const result = await waitForResumeRequest({
    clock: () => Date.parse(contract.evidence.expires_at) + 1,
    evidence: contract.evidence,
    state: contract.state,
    statePath: '/run/sara-schema-v1-test/state.json',
    wait: async () => {},
    writeHeartbeat: () => {
      heartbeatWrites += 1
    },
  })
  assert.equal(result, null)
  assert.equal(heartbeatWrites, 0)
  assert.doesNotThrow(() => assertReconnectFence(contract.fixture.runtime, contract.entries))
})

test('signal cleanup covers HUP, INT, and TERM exactly once', () => {
  for (const [signal, expectedExitCode] of [
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    const processObject = new EventEmitter()
    const exits = []
    let cleanups = 0
    processObject.stderr = { write: () => {} }
    processObject.exit = (code) => exits.push(code)
    const remove = installSignalCleanup(
      () => {
        cleanups += 1
      },
      { processObject }
    )
    processObject.emit(signal)
    processObject.emit(signal)
    assert.equal(cleanups, 1)
    assert.deepEqual(exits, [expectedExitCode])
    remove()
  }
})

test('signal/error cleanup can restore only through an uncontended adoption lease', () => {
  const calls = []
  cleanupRuntimeUnderLease({
    evidencePath: '/run/sara-schema-v1-test/evidence.json',
    leasePath: '/run/sara-schema-v1-test/state.json.adoption.lock',
    runLocked: (input) => calls.push(input),
    statePath: '/run/sara-schema-v1-test/state.json',
    transactionId: 'e'.repeat(64),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].nonblocking, true)
  assert.equal(calls[0].lockPath, '/run/sara-schema-v1-test/state.json.adoption.lock')
  assert.throws(
    () =>
      cleanupRuntimeUnderLease({
        evidencePath: '/run/sara-schema-v1-test/evidence.json',
        leasePath: '/run/sara-schema-v1-test/state.json.adoption.lock',
        runLocked: () => {
          throw new Error('adoption lease is busy')
        },
        statePath: '/run/sara-schema-v1-test/state.json',
        transactionId: 'e'.repeat(64),
      }),
    /adoption lease is busy/u
  )
})

test('orphan recovery requires a dead owner, an idle lease, and fresh resume authority', () => {
  const contract = pausedContract({ heartbeatAt: '2026-09-12T19:00:00.000Z' })
  const resumeAuthorization = validateAuthorization(
    authorization('resume', {
      expires_at: '2026-09-12T19:10:00.000Z',
      issued_at: '2026-09-12T19:00:00.000Z',
      pause_authorization_sha256: contract.pauseAuthorization.sha256,
    }),
    { command: 'resume', now: new Date('2026-09-12T19:05:00.000Z') }
  )
  const orphanOptions = {
    inspect: () => ({
      device: deploymentLock.device,
      inode: deploymentLock.inode,
      path: deploymentLock.path,
      schema: deploymentLock.schema,
    }),
    isContended: () => false,
    isHolderActive: () => false,
  }
  const input = {
    authorization: resumeAuthorization,
    deploymentLockOptions: orphanOptions,
    evidence: contract.evidence,
    heartbeat: contract.heartbeat,
    journal: contract.journal,
    now: new Date('2026-09-12T19:05:00.000Z'),
    runtime: contract.fixture.runtime,
    state: contract.state,
  }
  assert.equal(assertOrphanedWriterPause(input).entries.length, RUNTIME_BINDINGS.length)
  assert.equal(
    assertOrphanedWriterPause({ ...input, heartbeat: null }).entries.length,
    RUNTIME_BINDINGS.length
  )
  assert.throws(
    () => assertOrphanedWriterPause({ ...input, evidence: null }),
    /heartbeat without pause evidence/u
  )
  assert.throws(
    () => assertOrphanedWriterPause({ ...input, adoptionLeaseContended: true }),
    /adoption mutation lease is held/u
  )
  assert.throws(
    () =>
      assertOrphanedWriterPause({
        ...input,
        deploymentLockOptions: { ...orphanOptions, isHolderActive: () => true },
      }),
    /live controller owner/u
  )
  assert.throws(
    () =>
      assertOrphanedWriterPause({
        ...input,
        heartbeat: { ...contract.heartbeat, target: { ...target, database: 'wrong' } },
      }),
    /heartbeat differs/u
  )
})

test('orphan restore rechecks both locks and resumes idempotently under the adoption lease', () => {
  const contract = pausedContract({ heartbeatAt: '2026-09-12T19:00:00.000Z' })
  const resumeAuthorization = validateAuthorization(
    authorization('resume', {
      expires_at: '2026-09-12T19:10:00.000Z',
      issued_at: '2026-09-12T19:00:00.000Z',
      pause_authorization_sha256: contract.pauseAuthorization.sha256,
    }),
    { command: 'resume', now: new Date('2026-09-12T19:05:00.000Z') }
  )
  const recoveryDeploymentLock = {
    ...deploymentLock,
    holder_pid: '9999',
    holder_start_time_ticks: '8888',
  }
  const deploymentLockOptions = {
    inspect: () => ({
      device: deploymentLock.device,
      inode: deploymentLock.inode,
      path: deploymentLock.path,
      schema: deploymentLock.schema,
    }),
    isContended: () => true,
    isHolderActive: (identity) => identity.holder_pid === recoveryDeploymentLock.holder_pid,
  }
  const input = {
    authorization: resumeAuthorization,
    deploymentLockOptions,
    evidence: contract.evidence,
    heartbeat: contract.heartbeat,
    journal: contract.journal,
    now: new Date('2026-09-12T19:05:00.000Z'),
    recoveryDeploymentLock,
    runtime: contract.fixture.runtime,
    state: contract.state,
  }
  assert.throws(() => recoverOrphanedRuntime(input), /must hold the adoption mutation lease/u)
  recoverOrphanedRuntime({ ...input, adoptionLeaseHeld: true })
  assert.deepEqual(
    captureRuntimeState(contract.fixture.runtime, target),
    captureRuntimeState(runtimeFixture().runtime, target)
  )
})

test('every journaled partial fence is recoverable without never-created evidence or heartbeat', () => {
  const pauseAuthorization = validateAuthorization(authorization('pause'), {
    command: 'pause',
    now: new Date('2026-09-12T18:05:00.000Z'),
  })
  const resumeAuthorization = validateAuthorization(
    authorization('resume', {
      expires_at: '2026-09-12T18:10:00.000Z',
      issued_at: '2026-09-12T18:00:00.000Z',
      pause_authorization_sha256: pauseAuthorization.sha256,
    }),
    { command: 'resume', now: new Date('2026-09-12T18:05:00.000Z') }
  )
  const totalSteps =
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'pm2').length +
    1 +
    RUNTIME_BINDINGS.filter(({ kind }) => kind === 'docker').length * 2
  for (const crashPhase of ['before', 'after']) {
    for (let crashStep = 1; crashStep <= totalSteps; crashStep += 1) {
      const fixture = runtimeFixture()
      const entries = captureRuntimeState(fixture.runtime, target)
      const state = buildTransactionState(pauseAuthorization, entries, deploymentLock)
      let journal = buildEngagementJournal(state)
      let stepNumber = 0
      const record = (phase, step) => {
        journal = recordEngagementJournalEvent({ journal, phase, state, step })
        if (phase === 'before') stepNumber += 1
        if (phase === crashPhase && stepNumber === crashStep)
          throw new Error('simulated hard death')
      }
      assert.throws(
        () =>
          engageReconnectFence(fixture.runtime, entries, {
            afterStep: (step) => record('after', step),
            beforeStep: (step) => record('before', step),
            rollbackOnFailure: false,
          }),
        /simulated hard death/u
      )
      assert.doesNotThrow(() => assertRecoverableRuntimeState(fixture.runtime, state, journal))
      const recoveryDeploymentLock = {
        ...deploymentLock,
        holder_pid: '9999',
        holder_start_time_ticks: '8888',
      }
      const deploymentLockOptions = {
        inspect: () => ({
          device: deploymentLock.device,
          inode: deploymentLock.inode,
          path: deploymentLock.path,
          schema: deploymentLock.schema,
        }),
        isContended: () => true,
        isHolderActive: (identity) => identity.holder_pid === recoveryDeploymentLock.holder_pid,
      }
      recoverOrphanedRuntime({
        adoptionLeaseHeld: true,
        authorization: resumeAuthorization,
        deploymentLockOptions,
        evidence: null,
        heartbeat: null,
        journal,
        now: new Date('2026-09-12T18:05:00.000Z'),
        recoveryDeploymentLock,
        runtime: fixture.runtime,
        state,
      })
      assert.deepEqual(
        captureRuntimeState(fixture.runtime, target),
        captureRuntimeState(runtimeFixture().runtime, target)
      )
    }
  }
})
