#!/usr/bin/env node
// One-command demo driver for the plugin-system presentation slice.
//
// Ports the proven 2026-08-15 rehearsal drivers (evidence pack /root/plugin-rehearsal-2026-08-15)
// into a single reviewed script that runs cold from any dev checkout:
// preflight -> install -> build -> suites -> live drivers -> pack (log/, evidence/, README.md,
// manifest.sha256). Step definitions follow
// docs/progress/plugin-system/presentation-slice-rehearsal-runbook-2026-08-15.md.
//
// Demo glue, NOT product code — the same honest framing as the rehearsal report
// (docs/progress/plugin-system/presentation-slice-rehearsal-report-2026-08-15.md):
//   - both engines are driven through the package-owned, hash-pinned fixtures (the merged
//     foundation admits no installed Claude or Codex release; FOUNDATION.md);
//   - the normalized-event -> HostEvent mapping in the projector driver and the step-09
//     placeholder payloads are rehearsal glue, not merged product paths;
//   - the bridge performs no network I/O by design.
//
// Hard constraints honored (runbook §6): binds zero network ports; never touches pm2,
// .sara-releases/**, /srv/sara/sara, or any database; writes only to $OUT/**, gitignored build
// artifacts (node_modules/, dist/, transient self-cleaning spool dirs), and — only with --tier-b
// under owner authorization — exactly one 0600 file at /etc/sara/dev-control/host.json, removed
// again in a finally block.
//
// Usage: node plugins/dev-control/scripts/presentation-demo.mjs [--out <dir>] [--tier-b]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPT_DIR, '..', '..', '..')
const PLUGIN_DIR = join(ROOT, 'plugins', 'dev-control')
const ADAPTERS_DIR = join(PLUGIN_DIR, 'adapters')
const GIT_EXECUTABLE = '/usr/bin/git'
const TIER_B_CONFIG_DIR = '/etc/sara/dev-control'
const TIER_B_CONFIG_PATH = '/etc/sara/dev-control/host.json'
const UTC_DATE = new Date().toISOString().slice(0, 10)

const parseArguments = () => {
  const argv = process.argv.slice(2)
  let out = null
  let tierB = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      index += 1
      const value = argv[index]
      if (value === undefined) throw new Error('--out requires a directory argument')
      out = value
    } else if (arg === '--tier-b') {
      tierB = true
    } else {
      throw new Error(
        `unknown argument: ${arg} (usage: presentation-demo.mjs [--out <dir>] [--tier-b])`
      )
    }
  }
  return { out: resolve(out ?? `/root/plugin-rehearsal-${UTC_DATE}`), tierB }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const push = (log, text) => {
  for (const line of String(text).split('\n')) log.push(`${line}\n`)
}

const runChild = (log, { file, args, cwd, env = process.env, timeoutMs }) => {
  push(log, `$ ${[file, ...args].join(' ')}    [cwd: ${cwd}]`)
  const startedAt = Date.now()
  const result = spawnSync(file, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    timeout: timeoutMs,
  })
  const durationMs = Date.now() - startedAt
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  if (stdout !== '') push(log, `--- stdout ---\n${stdout}`)
  if (stderr !== '') push(log, `--- stderr ---\n${stderr}`)
  const timedOut = result.error !== undefined || (result.status === null && result.signal !== null)
  push(
    log,
    `--- exit: ${result.status ?? 'null'}${result.signal ? ` signal: ${result.signal}` : ''} (${durationMs} ms)${timedOut ? ' FAILED TO COMPLETE' : ''}`
  )
  return { ok: result.status === 0 && !timedOut, stdout, stderr, durationMs }
}

// Machine-readable test summaries, so a suite step can assert the number it prints.
// Two reporter shapes appear in this driver, and step 14 chains both in one child:
//   vitest    "      Tests  2 failed | 134 passed (136)"   -> total is the trailing (N)
//   node:test "# tests 15" ... "# fail 0"                  -> TAP top-level counters
// Every summary in the output is collected, in order, and a chained step asserts each of its
// sub-suites individually (see checkSuiteSummaries: the sum alone is not a property of a chain).
// Colors are stripped first: a colored reporter must not be able to hide a count from the parser.
const parseTestSummaries = (stdout, stderr) => {
  // eslint-disable-next-line no-control-regex -- CSI SGR sequences are exactly control characters
  const clean = (stdout !== '' ? stdout : stderr).replace(/\u001B\[[0-9;]*m/gu, '')
  const summaries = []
  for (const match of clean.matchAll(/^\s*Tests\s+(\S.*)$/gmu)) {
    const line = match[1].trim()
    const total = /\((\d+)\)$/u.exec(line)
    if (total === null) continue
    const failed = /(\d+)\s+failed/u.exec(line)
    summaries.push({
      at: match.index,
      total: Number(total[1]),
      failed: failed === null ? 0 : Number(failed[1]),
      line: `vitest: Tests ${line}`,
    })
  }
  for (const match of clean.matchAll(/^# tests (\d+)$[\s\S]*?^# fail (\d+)$/gmu)) {
    summaries.push({
      at: match.index,
      total: Number(match[1]),
      failed: Number(match[2]),
      line: `node:test: tests ${match[1]}, fail ${match[2]}`,
    })
  }
  // Output order, not reporter order: a chained step asserts its sub-suites positionally.
  return summaries.sort((left, right) => left.at - right.at)
}

// The count assertion for one suite step, kept pure so its behavior is inspectable without
// spawning anything. `expected` is the ordered list of sub-suites the step's command runs:
// [{ suite, tests }, ...] — one entry for a plain suite, three for the chained step 14.
//
// Asserting the SUM alone is not enough for a chained command. `pnpm test` chains with `&&`, so a
// failing early link aborts the chain and the later sub-suites never report at all. The sum then
// shrinks with the denominator (step 14 measured 69 instead of 69+16+15 in exactly that case) and
// the assertion fires on a number that was never a count of the suite. So the number of summaries
// and each sub-suite total are asserted too, and the chain-abort message deliberately points at
// the aborted chain — never at re-measuring, which would pin the shorter chain and permanently
// stop asserting the sub-suites that did not run.
const checkSuiteSummaries = (label, expected, summaries) => {
  const expectedTotal = expected.reduce((sum, entry) => sum + entry.tests, 0)
  const expectedShape = expected.map((entry) => `${entry.suite} ${entry.tests}`).join(' + ')
  const total = summaries.reduce((sum, summary) => sum + summary.total, 0)
  const failed = summaries.reduce((sum, summary) => sum + summary.failed, 0)
  const breakdown = summaries.map((summary) => summary.line).join(' + ')
  const measured =
    summaries.length === 0
      ? 'measured no test summary at all'
      : `measured ${summaries.length}/${expected.length} suite summaries, ${total} tests, ${failed} failed [${breakdown}]`
  const expectedCount = `${expected.length} suite summar${expected.length === 1 ? 'y' : 'ies'}`
  const note = `${measured}; expected ${expectedCount}, ${expectedTotal} tests, 0 failed (${expectedShape})`

  if (summaries.length === 0) {
    return {
      note,
      failure: `${label}: no test summary found in the child output at all — expected ${expectedCount} (${expectedShape}). Either the command never reached its test runs, or the reporter output shape changed; the count assertion could not run, which is a failure and never a pass. Fix the run or the parser — do not drop the assertion.`,
    }
  }
  if (summaries.length < expected.length) {
    const missing = expected
      .slice(summaries.length)
      .map((entry) => `${entry.suite} (${entry.tests} tests)`)
      .join(', ')
    return {
      note,
      failure: `${label}: the chained command aborted before every sub-suite ran — expected ${expectedCount} (${expectedShape}), measured ${summaries.length} [${breakdown}]. Never reported: ${missing}. Fix the sub-suite that failed first; do NOT lower the expected totals to match the shorter chain — that would silently stop asserting the sub-suites that never ran.`,
    }
  }
  if (summaries.length > expected.length) {
    return {
      note,
      failure: `${label}: measured ${summaries.length} suite summaries [${breakdown}], expected ${expectedCount} (${expectedShape}). The command gained a test run; extend the expected sub-suite list deliberately, in the commit that changed the command.`,
    }
  }
  for (const [index, entry] of expected.entries()) {
    const summary = summaries[index]
    if (summary.total !== entry.tests) {
      return {
        note,
        failure: `${label}: sub-suite ${index + 1}/${expected.length} (${entry.suite}) expected ${entry.tests} tests, measured ${summary.total} [${summary.line}]. If that sub-suite really gained or lost tests, update this expected total in the same change that moved it; never lower an expected total to turn a red step green.`,
      }
    }
  }
  if (failed !== 0) {
    return {
      note,
      failure: `${label}: expected 0 failing tests, measured ${failed} failing of ${total} [${breakdown}]. The suite genuinely fails — fix the tests; the zero-failure assertion is not tunable.`,
    }
  }
  return {
    note: `${total}/${total} tests, 0 failed (asserted, not quoted) [${breakdown}]`,
    failure: null,
  }
}

// TCP LISTEN state is hex 0A in /proc/net/tcp{,6}. Read-only: nothing here binds a port.
const listeningTcpPorts = () => {
  const ports = new Set()
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/u)
      const local = fields[1]
      const state = fields[3]
      if (local === undefined || state !== '0A') continue
      const portHex = local.split(':')[1]
      if (portHex === undefined) continue
      ports.add(Number.parseInt(portHex, 16))
    }
  }
  return ports
}

// The fixture binaries are invoked with fixed argument arrays, no shell, and the same reviewed
// minimal environment the rehearsal drivers used (mirrors the product's reviewed-env discipline).
const runFixture = (log, fixtureBin, args, cwd) => {
  push(log, `$ ${process.execPath} ${fixtureBin} ${args.join(' ')}    [cwd: ${cwd}]`)
  const result = spawnSync(process.execPath, [fixtureBin, ...args], {
    cwd,
    env: { LANG: 'C.UTF-8' },
    shell: false,
    timeout: 10_000,
  })
  if (result.error !== undefined) throw new Error(`fixture spawn failed: ${result.error.message}`)
  return {
    exitCode: result.status,
    stdout: new Uint8Array(result.stdout),
    stderr: new Uint8Array(result.stderr),
  }
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

const main = async () => {
  const { out, tierB } = parseArguments()
  const ctx = {
    out,
    tierB,
    logDir: join(out, 'log'),
    evidenceDir: join(out, 'evidence'),
    startedAt: Date.now(),
  }
  mkdirSync(ctx.logDir, { recursive: true })
  mkdirSync(ctx.evidenceDir, { recursive: true })
  mkdirSync(join(out, 'spool'), { recursive: true })

  console.log(`== presentation-demo: repo ${ROOT}`)
  console.log(`== presentation-demo: pack ${out}${tierB ? ' (with --tier-b)' : ''}`)

  const results = new Map()
  let foundationOk = true

  const runPnpm = (log, args, timeoutMs) =>
    runChild(log, { file: 'pnpm', args, cwd: ROOT, timeoutMs })

  // A suite step asserts its own test count. Before 2026-08-17 it asserted the child exit code
  // only, and every number the pack printed lived in the step's static `note:` prose — so the
  // driver kept reporting 85 contracts / 28 SDK / 132 runner long after the suites had grown to
  // 86 / 29 / 136. A printed count that is not asserted is a check that did not run wearing the
  // costume of a check that passed. `expected` lists the sub-suites the command runs, in order,
  // with the totals measured from the per-step logs of the 2026-08-17 cold runs at this base.
  //
  // The returned function carries `measuredNote`: what was actually measured, including on
  // failure, so the pack README can print the measurement instead of the step's static prose.
  const suiteStep = (args, timeoutMs, expected) => {
    const step = async (log) => {
      const label = `pnpm ${args.join(' ')}`
      const result = runPnpm(log, args, timeoutMs)
      const summaries = parseTestSummaries(result.stdout, result.stderr)
      const { note, failure } = checkSuiteSummaries(label, expected, summaries)
      step.measuredNote = note
      push(log, `test-count assertion: ${note}`)
      if (failure !== null) throw new Error(failure)
      if (!result.ok) throw new Error(`command failed: ${label}`)
      return note
    }
    step.measuredNote = null
    return step
  }

  const steps = [
    {
      id: '00',
      name: 'preflight',
      foundation: true,
      run: async (log) => {
        const git = (args) => runChild(log, { file: 'git', args, cwd: ROOT, timeoutMs: 60_000 })
        const head = git(['rev-parse', 'HEAD'])
        if (!head.ok) throw new Error('git rev-parse HEAD failed')
        ctx.headSha = head.stdout.trim()
        const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
        ctx.branch = branch.ok ? branch.stdout.trim() : 'unknown'
        const status = git(['status', '--porcelain', '--untracked-files=no'])
        if (!status.ok) throw new Error('git status failed')
        if (status.stdout.trim() !== '') {
          throw new Error(`tracked tree is not clean:\n${status.stdout}`)
        }
        push(log, `HEAD SHA: ${ctx.headSha}`)
        push(log, `branch: ${ctx.branch}`)
        push(log, 'tracked tree: clean (--untracked-files=no)')
        ctx.versions = {}
        for (const [label, file, args] of [
          ['node', 'node', ['--version']],
          ['pnpm', 'pnpm', ['--version']],
          ['git', 'git', ['--version']],
        ]) {
          const result = runChild(log, { file, args, cwd: ROOT, timeoutMs: 60_000 })
          if (!result.ok) throw new Error(`${label} version probe failed`)
          ctx.versions[label] = result.stdout.trim()
        }
        // Read-only production-safety check: the live SARA VPS listeners must be present. The
        // demo itself binds zero ports; this only reads /proc/net/tcp{,6}.
        const ports = listeningTcpPorts()
        push(
          log,
          `tcp LISTEN ports observed in /proc/net/tcp{,6}: ${[...ports].sort((a, b) => a - b).join(', ') || '(none)'}`
        )
        for (const port of [3000, 3001]) {
          if (!ports.has(port)) {
            throw new Error(
              `production port ${port} has no listener; this demo assumes the live SARA VPS (runbook §1.6)`
            )
          }
          push(log, `production port ${port}: listener present, untouched (read-only check)`)
        }
        return `HEAD ${ctx.headSha.slice(0, 9)}, clean tracked tree, prod 3000/3001 present`
      },
    },
    {
      id: '01',
      name: 'install',
      foundation: true,
      run: async (log) => {
        // Runbook step 1: required for a cold run; writes only gitignored node_modules/.
        const result = runChild(log, {
          file: 'pnpm',
          args: ['install', '--frozen-lockfile'],
          cwd: ROOT,
          env: { ...process.env, CI: 'true' },
          timeoutMs: 20 * 60_000,
        })
        if (!result.ok) throw new Error('pnpm install --frozen-lockfile failed')
        const lock = runChild(log, {
          file: 'git',
          args: ['status', '--porcelain', '--untracked-files=no', '--', 'pnpm-lock.yaml'],
          cwd: ROOT,
          timeoutMs: 60_000,
        })
        if (lock.stdout.trim() !== '') throw new Error('install modified pnpm-lock.yaml')
        push(log, 'pnpm-lock.yaml: unmodified')
        return 'frozen lockfile, no lockfile drift'
      },
    },
    {
      id: '02',
      name: 'build',
      foundation: true,
      run: async (log) => {
        const result = runPnpm(log, ['-C', 'plugins/dev-control', 'build'], 10 * 60_000)
        if (!result.ok) throw new Error('pnpm -C plugins/dev-control build failed')
        for (const rel of [
          'dist/adapters/src/index.js',
          'dist/bridge/src/index.js',
          'projector/dist/src/index.js',
        ]) {
          const file = join(PLUGIN_DIR, rel)
          if (!existsSync(file)) throw new Error(`built output missing: ${file}`)
          push(log, `built output present: ${file}`)
        }
        return 'adapters + bridge + projector dist present'
      },
    },
    {
      id: '03',
      name: 'contracts',
      run: suiteStep(['-C', 'packages/plugin-contracts', 'test'], 15 * 60_000, [
        { suite: 'plugin-contracts vitest', tests: 86 },
      ]),
      note: 'PLAT-201 strict contracts + PLAT-004 fixture validation (asserts 86 tests, 0 failing; the chained fixture validator prints 8 fixtures / 30 assertions)',
    },
    {
      id: '04',
      name: 'attestation',
      run: suiteStep(
        ['-C', 'apps/plugin-runner', 'exec', 'vitest', 'run', 'test/attestation.test.ts'],
        10 * 60_000,
        [{ suite: 'attestation vitest', tests: 4 }]
      ),
      note: 'attestEntrypoint launch-authorization -> attested bundle resolution (asserts 4 tests, 0 failing)',
    },
    {
      id: '05',
      name: 'sdk',
      run: suiteStep(['-C', 'packages/plugin-sdk', 'test'], 10 * 60_000, [
        { suite: 'plugin-sdk vitest', tests: 29 },
      ]),
      note: 'PLAT-202 definePlugin/runPluginProcess (asserts 29 tests, 0 failing)',
    },
    {
      id: '06',
      name: 'runner',
      run: suiteStep(['-C', 'apps/plugin-runner', 'test'], 30 * 60_000, [
        { suite: 'plugin-runner vitest', tests: 145 },
      ]),
      note: 'PLAT-203/204 runner supervisor + broker kernel (asserts 145 tests, 0 failing; the suite reports 145 across 10 files)',
    },
    {
      id: '07',
      name: 'redaction-spotlight',
      run: suiteStep(
        ['-C', 'apps/plugin-runner', 'exec', 'vitest', 'run', 'test/secret-redaction.test.ts'],
        10 * 60_000,
        [{ suite: 'secret-redaction vitest', tests: 2 }]
      ),
      note: 'TD-028 hostile-child e2e: fence armed and proven effective (asserts 2 tests, 0 failing, in test/secret-redaction.test.ts)',
    },
    {
      id: '08',
      name: 'spool',
      run: suiteStep(['-C', 'plugins/dev-control', 'run', 'test:sqlite'], 10 * 60_000, [
        { suite: 'sqlite spool node:test', tests: 15 },
      ]),
      note: 'DEV-404 durable SQLite spool (asserts 15 node:test tests, 0 failing)',
    },
    {
      id: '09',
      name: 'bridge-driver',
      run: async (log) => {
        const {
          openSqliteDurableSpool,
          sha256CanonicalBridgeJson,
          validateAuthenticatedHostMessage,
          buildHostSigningPayload,
          verifyAuthenticatedHostRequest,
        } = await import('../dist/bridge/src/index.js')

        const clock = { now: () => Date.now() }
        const hostId = randomUUID()
        // Local-only ed25519 host key, same construction as bridge/test/foundation.test.ts.
        const keys = generateKeyPairSync('ed25519')
        const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
        const key = {
          keyId: 'demo-host-key',
          publicKeyBase64: spki.subarray(-32).toString('base64'),
        }

        const spoolRoot = join(ctx.out, 'spool', 'store')
        const spool = await openSqliteDurableSpool({
          rootDirectory: spoolRoot,
          clock,
          maximumRecords: 1000,
          maximumPayloadBytes: 128 * 1024,
        })
        push(log, `spool opened: ${spoolRoot}`)

        // Placeholder pair of HostEvent v1 envelopes: engine-derived events flow through the
        // projector in step 13; this batch demonstrates the spool -> claim -> sign -> verify ->
        // replay-guard -> ACK loop itself.
        const makeEvent = (sequence) => ({
          schema_version: 1,
          event_id: randomUUID(),
          event_type: 'rehearsal.placeholder.v1',
          occurred_at: new Date(clock.now()).toISOString(),
          producer: {
            host_id: hostId,
            producer_id: 'presentation-demo-bridge-driver',
            sequence,
            bridge_version: '0.1.0',
          },
          project_key: 'presentation-slice',
          correlation_id: randomUUID(),
          data: {
            note: `demo placeholder ${sequence}; engine observations follow in steps 10-13`,
          },
        })
        const events = [makeEvent(1), makeEvent(2)]
        const records = events.map((event) => ({
          id: event.event_id,
          idempotencyKey: `demo-${event.event_id}`,
          payloadSha256: sha256CanonicalBridgeJson(event),
          payload: event,
          state: 'pending',
          attempts: 0,
          availableAt: clock.now(),
          leaseId: null,
          leaseExpiresAt: null,
          fencingToken: 0,
          failureCode: null,
        }))
        const enqueues = []
        for (const record of records) enqueues.push(await spool.enqueue(record))
        assert.deepEqual(enqueues, ['created', 'created'], 'enqueue results')
        push(log, `enqueue x2 -> created, created`)
        assert.equal(await spool.enqueue(records[0]), 'duplicate', 're-enqueue idempotency')
        push(log, 're-enqueue identical record 1 -> duplicate')
        assert.equal(await spool.depth(['pending']), 2, 'pending depth before claim')

        const leaseId = randomUUID()
        const claimed = await spool.claim({
          now: clock.now(),
          limit: 100,
          leaseId,
          leaseExpiresAt: clock.now() + 60_000,
        })
        assert.equal(claimed.length, 2, 'claimed record count')
        for (const record of claimed) {
          assert.equal(record.state, 'in_flight', 'claimed state')
          assert.equal(record.attempts, 1, 'claimed attempts')
          assert.equal(record.fencingToken, 1, 'claimed fencing token')
        }
        push(
          log,
          `claimed: ${claimed
            .map(
              (r) =>
                `${r.id.slice(0, 8)}… state=${r.state} attempts=${r.attempts} fence=${r.fencingToken}`
            )
            .join(' | ')}`
        )

        const body = {
          message_type: 'event_batch',
          batch_id: randomUUID(),
          host_id: hostId,
          sent_at: new Date(clock.now()).toISOString(),
          events: claimed.map((r) => r.payload),
        }
        const authBody = {
          protocol_version: 1,
          host_id: hostId,
          method: 'POST',
          path: '/bridge/v1/events',
          timestamp_unix_ms: clock.now(),
          nonce: randomUUID().replace(/-/gu, '') + 'abcd',
          body_sha256: sha256CanonicalBridgeJson(body),
          signature_algorithm: 'ed25519',
          key_id: key.keyId,
        }
        const message = {
          ...body,
          auth: {
            ...authBody,
            signature: sign(
              null,
              Buffer.from(buildHostSigningPayload(authBody)),
              keys.privateKey
            ).toString('base64'),
          },
        }
        assert.equal(validateAuthenticatedHostMessage(message), true, 'envelope valid')
        push(log, 'envelope valid: true')

        const seen = new Set()
        const replay = {
          reserve: async (input) => {
            const scoped = `${input.hostId}:${input.keyId}:${input.nonce}`
            if (seen.has(scoped)) return 'replay'
            seen.add(scoped)
            return 'accepted'
          },
        }
        const first = await verifyAuthenticatedHostRequest(message, {
          now: clock.now(),
          key,
          replay,
        })
        assert.equal(first.ok, true, 'verify first send')
        push(log, `verify first send: ${JSON.stringify(first)}`)
        const second = await verifyAuthenticatedHostRequest(message, {
          now: clock.now(),
          key,
          replay,
        })
        assert.deepEqual(second, { ok: false, reason: 'REPLAY' }, 'verify re-send')
        push(log, `verify second send: ${JSON.stringify(second)}`)

        for (const record of claimed) {
          const acked = await spool.transition(record.id, {
            type: 'acknowledge',
            now: clock.now(),
            leaseId: record.leaseId,
            fencingToken: record.fencingToken,
          })
          assert.equal(acked.state, 'acknowledged', `ack ${record.id}`)
          push(log, `ack ${record.id.slice(0, 8)}… -> acknowledged`)
        }
        assert.equal(await spool.depth(['pending']), 0, 'pending depth after ack')
        assert.equal(await spool.depth(['acknowledged']), 2, 'acknowledged depth')
        await spool.close()
        push(log, 'depth pending after ack: 0; depth acknowledged: 2')

        const evidence = join(ctx.evidenceDir, '05-event-batch.json')
        writeFileSync(evidence, `${JSON.stringify(message, null, 2)}\n`)
        push(log, `wrote evidence: ${evidence}`)
        return 'signed DEVCTRL1 batch: envelope valid, REPLAY on re-send, spool ACKed to depth 0'
      },
    },
    {
      id: '10',
      name: 'claude-adapter',
      run: async (log) => {
        const { matchRecordedEngineProfileEvidence } = await import('../dist/adapters/src/probe.js')
        const { parseClaudeStructuredStreamV1 } =
          await import('../dist/adapters/src/claude-events.js')
        const { CLAUDE_CODE_EXECUTABLE, CLAUDE_FIXTURE_EXECUTABLE_SHA256 } =
          await import('../dist/adapters/src/claude-code.js')

        const fixtureBin = join(ADAPTERS_DIR, 'fixtures', 'bin', 'claude-fixture.mjs')
        const cwd = PLUGIN_DIR
        const executableSha256 = createHash('sha256').update(readFileSync(fixtureBin)).digest('hex')
        push(
          log,
          `pinned executable path: ${CLAUDE_CODE_EXECUTABLE} (absent on this host by design)`
        )
        push(log, `pinned executable sha256: ${CLAUDE_FIXTURE_EXECUTABLE_SHA256}`)
        push(log, `recomputed fixture sha256: ${executableSha256}`)
        assert.equal(
          executableSha256,
          CLAUDE_FIXTURE_EXECUTABLE_SHA256,
          'fixture sha256 equals pinned'
        )

        const match = matchRecordedEngineProfileEvidence({
          engine: 'claude_code',
          executable: CLAUDE_CODE_EXECUTABLE,
          executableSha256,
          version: runFixture(log, fixtureBin, ['--version'], cwd),
          help: runFixture(log, fixtureBin, ['--help'], cwd),
        })
        push(log, `profile match: ${JSON.stringify(match, null, 2)}`)
        assert.equal(match.supported, true, 'profile match supported')
        assert.equal(match.transport, 'claude_stream_json_v1', 'transport')
        assert.equal(match.version, '0.0.0-dev502-fixture', 'fixture version')

        const stream = runFixture(
          log,
          fixtureBin,
          [
            '--print',
            '--output-format',
            'stream-json',
            '--verbose',
            '--',
            'presentation demo objective',
          ],
          cwd
        )
        assert.equal(stream.exitCode, 0, 'fixture stream exit code')
        const streamText = Buffer.from(stream.stdout).toString('utf8')
        const evidence = join(ctx.evidenceDir, '06-claude-stream.jsonl')
        writeFileSync(evidence, streamText)
        push(log, `wrote evidence: ${evidence}`)

        const events = parseClaudeStructuredStreamV1(streamText, {
          cwd,
          engineVersion: '0.0.0-dev502-fixture',
        })
        push(log, `normalized events (claude_stream_json_v1): ${JSON.stringify(events, null, 2)}`)
        assert.equal(events.length, 3, 'normalized triple length')
        assert.deepEqual(
          events[0],
          {
            type: 'session.started',
            sessionId: 'fixture-session-start',
            cwd,
            model: 'fixture-model-v1',
            engineVersion: '0.0.0-dev502-fixture',
          },
          'session.started'
        )
        assert.deepEqual(
          events[1],
          {
            type: 'turn.observed',
            sessionId: 'fixture-session-start',
            messageId: 'fixture-message-1',
            stopReason: 'end_turn',
          },
          'turn.observed'
        )
        assert.deepEqual(
          events[2],
          {
            type: 'session.completed',
            sessionId: 'fixture-session-start',
            durationMs: 7,
            turnCount: 1,
          },
          'session.completed'
        )
        return 'profile tuple matched; normalized triple session.started -> turn.observed -> session.completed'
      },
    },
    {
      id: '11',
      name: 'codex-adapter',
      run: async (log) => {
        const { matchRecordedEngineProfileEvidence } = await import('../dist/adapters/src/probe.js')
        const { parseCodexExecJsonlV1 } = await import('../dist/adapters/src/codex-events.js')
        const { CODEX_EXECUTABLE, CODEX_FIXTURE_EXECUTABLE_SHA256, CODEX_CAPABILITY_ARGUMENTS } =
          await import('../dist/adapters/src/codex.js')

        const fixtureBin = join(ADAPTERS_DIR, 'fixtures', 'bin', 'codex-fixture.mjs')
        const cwd = PLUGIN_DIR
        const executableSha256 = createHash('sha256').update(readFileSync(fixtureBin)).digest('hex')
        push(log, `pinned executable path: ${CODEX_EXECUTABLE} (absent on this host by design)`)
        push(log, `pinned executable sha256: ${CODEX_FIXTURE_EXECUTABLE_SHA256}`)
        push(log, `recomputed fixture sha256: ${executableSha256}`)
        assert.equal(
          executableSha256,
          CODEX_FIXTURE_EXECUTABLE_SHA256,
          'fixture sha256 equals pinned'
        )

        const match = matchRecordedEngineProfileEvidence({
          engine: 'codex',
          executable: CODEX_EXECUTABLE,
          executableSha256,
          version: runFixture(log, fixtureBin, ['--version'], cwd),
          help: runFixture(log, fixtureBin, [...CODEX_CAPABILITY_ARGUMENTS], cwd),
        })
        push(log, `profile match: ${JSON.stringify(match, null, 2)}`)
        assert.equal(match.supported, true, 'profile match supported')
        assert.equal(match.transport, 'codex_exec_jsonl_v1', 'transport')
        assert.equal(match.version, '0.0.0-dev503-fixture', 'fixture version')

        const stream = runFixture(
          log,
          fixtureBin,
          [
            '--ignore-user-config',
            '--strict-config',
            '--ask-for-approval',
            'never',
            'exec',
            '--json',
            '--sandbox',
            'read-only',
            '--color',
            'never',
            '--',
            'presentation demo objective',
          ],
          cwd
        )
        assert.equal(stream.exitCode, 0, 'fixture stream exit code')
        const streamText = Buffer.from(stream.stdout).toString('utf8')
        const evidence = join(ctx.evidenceDir, '07-codex-stream.jsonl')
        writeFileSync(evidence, streamText)
        push(log, `wrote evidence: ${evidence}`)

        const events = parseCodexExecJsonlV1(streamText, {
          cwd,
          engineVersion: '0.0.0-dev503-fixture',
        })
        push(log, `normalized events (codex_exec_jsonl_v1): ${JSON.stringify(events, null, 2)}`)
        assert.equal(events.length, 3, 'normalized triple length')
        assert.deepEqual(
          events[0],
          {
            type: 'session.started',
            sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f',
            engineVersion: '0.0.0-dev503-fixture',
            cwd,
          },
          'session.started'
        )
        assert.deepEqual(
          events[1],
          { type: 'turn.started', sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f' },
          'turn.started'
        )
        assert.deepEqual(
          events[2],
          {
            type: 'turn.completed',
            sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f',
            usage: { inputTokens: 42, cachedInputTokens: 21, outputTokens: 7 },
          },
          'turn.completed usage {42, 21, 7}'
        )
        return 'profile tuple matched; session.started -> turn.started -> turn.completed usage {42,21,7}'
      },
    },
    {
      id: '12',
      name: 'projector-suite',
      run: suiteStep(
        [
          '-C',
          'plugins/dev-control',
          'exec',
          'vitest',
          'run',
          '--config',
          'projector/vitest.config.ts',
        ],
        10 * 60_000,
        [{ suite: 'projector vitest', tests: 16 }]
      ),
      note: 'DEV-504 immutable projector suite (asserts 16 tests, 0 failing)',
    },
    {
      id: '13',
      name: 'projector-driver',
      requires: ['10', '11'],
      run: async (log) => {
        const { parseClaudeStructuredStreamV1 } =
          await import('../dist/adapters/src/claude-events.js')
        const { parseCodexExecJsonlV1 } = await import('../dist/adapters/src/codex-events.js')
        const {
          sha256CanonicalBridgeJson,
          buildHostSigningPayload,
          validateAuthenticatedHostMessage,
        } = await import('../dist/bridge/src/index.js')
        const { createProjectorState, reduceHostEvent, restoreProjectorState } =
          await import('../projector/dist/src/index.js')

        const cwd = PLUGIN_DIR
        // (a) Re-derive the normalized events by parsing the raw streams captured in steps 10-11.
        const claudeEvents = parseClaudeStructuredStreamV1(
          readFileSync(join(ctx.evidenceDir, '06-claude-stream.jsonl'), 'utf8'),
          { cwd, engineVersion: '0.0.0-dev502-fixture' }
        )
        const codexEvents = parseCodexExecJsonlV1(
          readFileSync(join(ctx.evidenceDir, '07-codex-stream.jsonl'), 'utf8'),
          { cwd, engineVersion: '0.0.0-dev503-fixture' }
        )
        assert.equal(claudeEvents.length, 3, 'claude events re-parsed')
        assert.equal(codexEvents.length, 3, 'codex events re-parsed')
        push(
          log,
          `normalized events re-parsed: claude = ${claudeEvents.length}, codex = ${codexEvents.length}`
        )

        // Rehearsal mapping (demo glue): normalized adapter event -> HostEvent v1 envelope.
        const HOST_ID = randomUUID()
        const toEnvelope = (normalized, producerId, sequence, eventType) => ({
          schema_version: 1,
          event_id: randomUUID(),
          event_type: eventType,
          occurred_at: new Date(Date.now()).toISOString(),
          producer: {
            host_id: HOST_ID,
            producer_id: producerId,
            sequence,
            bridge_version: '0.1.0',
          },
          project_key: 'presentation-slice',
          correlation_id: randomUUID(),
          data: normalized,
        })
        const CLAUDE_TYPES = {
          'session.started': 'engine.session.started.v1',
          'turn.observed': 'engine.turn.observed.v1',
          'session.completed': 'engine.session.completed.v1',
        }
        const CODEX_TYPES = {
          'session.started': 'engine.session.started.v1',
          'turn.started': 'engine.turn.started.v1',
          'turn.completed': 'engine.turn.completed.v1',
        }
        const claudeEnvelopes = claudeEvents.map((event, index) =>
          toEnvelope(event, 'claude-code-adapter', index + 1, CLAUDE_TYPES[event.type])
        )
        const codexEnvelopes = codexEvents.map((event, index) =>
          toEnvelope(event, 'codex-adapter', index + 1, CODEX_TYPES[event.type])
        )

        // Bridge parity: the exact envelopes reduced below must also satisfy the DEVCTRL1 signed
        // event_batch wire contract. One batch PER PRODUCER: the batch grammar requires globally
        // strictly-increasing sequences, which a single-producer batch satisfies.
        const keys = generateKeyPairSync('ed25519')
        const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
        const signedBatchValid = (batchEvents) => {
          const body = {
            message_type: 'event_batch',
            batch_id: randomUUID(),
            host_id: HOST_ID,
            sent_at: new Date(Date.now()).toISOString(),
            events: batchEvents,
          }
          const authBody = {
            protocol_version: 1,
            host_id: HOST_ID,
            method: 'POST',
            path: '/bridge/v1/events',
            timestamp_unix_ms: Date.now(),
            nonce: randomUUID().replace(/-/gu, '') + 'abcd',
            body_sha256: sha256CanonicalBridgeJson(body),
            signature_algorithm: 'ed25519',
            key_id: 'demo-host-key',
          }
          const batchMessage = {
            ...body,
            auth: {
              ...authBody,
              signature: sign(
                null,
                Buffer.from(buildHostSigningPayload(authBody)),
                keys.privateKey
              ).toString('base64'),
            },
          }
          return validateAuthenticatedHostMessage(batchMessage)
        }
        assert.equal(signedBatchValid(claudeEnvelopes), true, 'bridge batch parity (claude)')
        assert.equal(signedBatchValid(codexEnvelopes), true, 'bridge batch parity (codex)')
        push(log, 'bridge batch parity (claude envelopes): true')
        push(log, 'bridge batch parity (codex envelopes): true')

        // (b) Rehearsal ProjectionEngine: handlers keyed by exact event_type (shape per
        // projector/src/types.ts).
        const sessionHandler = (status, terminal) => ({
          project: ({ model, event }) => {
            const sessions = { ...(model.sessions ?? {}) }
            const sessionId = event.data.sessionId
            sessions[sessionId] = {
              ...(sessions[sessionId] ?? {}),
              engine: event.producer.producer_id,
              status,
            }
            return {
              model: { ...model, sessions },
              effects: [{ type: 'demo.session.updated', payload: { sessionId, status } }],
              status_changes: [{ entity_id: `session:${sessionId}`, status, terminal }],
            }
          },
        })
        const turnHandler = (kind) => ({
          project: ({ model, event }) => {
            const sessions = { ...(model.sessions ?? {}) }
            const sessionId = event.data.sessionId
            const previous = sessions[sessionId] ?? {}
            sessions[sessionId] = {
              ...previous,
              turns: (previous.turns ?? 0) + 1,
              ...(event.data.usage ? { usage: event.data.usage } : {}),
            }
            return {
              model: { ...model, sessions },
              effects: [{ type: 'demo.turn.observed', payload: { sessionId, kind } }],
            }
          },
        })
        const DEMO_ENGINE = {
          'engine.session.started.v1': sessionHandler('started', false),
          'engine.turn.observed.v1': turnHandler('observed'),
          'engine.turn.started.v1': turnHandler('started'),
          'engine.turn.completed.v1': turnHandler('completed'),
          'engine.session.completed.v1': sessionHandler('completed', true),
        }

        let state = createProjectorState()
        const all = [...claudeEnvelopes, ...codexEnvelopes]
        for (const envelope of all) {
          const {
            state: next,
            result,
            emitted_effects,
          } = reduceHostEvent(state, envelope, DEMO_ENGINE)
          state = next
          assert.equal(
            result.kind,
            'accepted',
            `reduce ${envelope.producer.producer_id} seq ${envelope.producer.sequence}`
          )
          assert.equal(emitted_effects.length, 1, 'one effect per accepted event')
          push(
            log,
            `reduce ${envelope.producer.producer_id} seq ${envelope.producer.sequence} -> ${result.kind} | effects: ${emitted_effects.length}`
          )
        }

        // Exact-duplicate idempotency: re-submit the first envelope; stored receipt, zero effects.
        const dup = reduceHostEvent(state, all[0], DEMO_ENGINE)
        assert.equal(dup.result.kind, 'accepted', 'duplicate re-submission returns stored receipt')
        assert.equal(
          dup.emitted_effects.length,
          0,
          'duplicate re-submission emits zero new effects'
        )
        assert.equal(dup.state, state, 'duplicate re-submission leaves state identity unchanged')
        push(
          log,
          `duplicate re-submission -> ${dup.result.kind} | effects: ${dup.emitted_effects.length} | state unchanged: ${dup.state === state}`
        )

        // (c) Serialize, then restart-restore: zero new effects, no re-projection.
        const serialized = JSON.parse(JSON.stringify(state))
        const restored = restoreProjectorState(serialized, DEMO_ENGINE)
        assert.equal(restored.emitted_effects.length, 0, 'restore emits zero new effects')
        push(log, `restore resumed_sequences: ${JSON.stringify(restored.resumed_sequences)}`)
        push(log, `restore emitted_effects: ${restored.emitted_effects.length}`)
        assert.equal(restored.state.streams.length, 2, 'two producer streams')
        for (const stream of restored.state.streams) {
          assert.equal(stream.health, 'healthy', `stream ${stream.stream.producer_id} health`)
          assert.deepEqual(
            stream.cursors,
            { received_high_watermark: 3, received_through: 3, projected_through: 3 },
            `stream ${stream.stream.producer_id} cursors`
          )
          assert.equal(stream.ledger.length, 3, 'ledger length')
          assert.equal(stream.conflicts.length, 0, 'conflicts')
          push(
            log,
            `stream ${stream.stream.producer_id} | health: ${stream.health} | cursors: ${JSON.stringify(stream.cursors)} | ledger: ${stream.ledger.length} | conflicts: ${stream.conflicts.length}`
          )
          push(log, `  model: ${JSON.stringify(stream.projection.model)}`)
        }

        const evidence = join(ctx.evidenceDir, '08-projector-state.json')
        writeFileSync(evidence, `${JSON.stringify(restored.state, null, 2)}\n`)
        push(log, `wrote evidence: ${evidence}`)
        return 'both engines -> one projection; duplicate idempotent; restore round-trip zero effects'
      },
    },
    {
      id: '14',
      name: 'dev-control-full',
      // The one chained step: `pnpm test` runs the sub-suites with `&&`, so all three must report.
      // A failing early link aborts the chain and the later sub-suites never run at all — that is
      // asserted here as a chain abort, not silently absorbed into a smaller total.
      run: suiteStep(['-C', 'plugins/dev-control', 'test'], 30 * 60_000, [
        { suite: 'bridge+adapters vitest', tests: 69 },
        { suite: 'projector vitest', tests: 16 },
        { suite: 'sqlite spool node:test', tests: 15 },
      ]),
      note: 'build -> bridge+adapters vitest -> projector -> sqlite spool -> exports pin (incl. DEV-506 coordination); asserts 3 sub-suite summaries — 69 + 16 + 15 = 100 tests, 0 failing',
    },
    {
      id: '15',
      name: 'boundary',
      // measuredNote mirrors the suiteStep convention (see above): it carries the step's own
      // measured pass/fail counts, computed before either throw site, so a failed run can report
      // what it actually measured instead of falling back to unmeasured prose.
      run: (() => {
        const step = async (log) => {
          const result = runChild(log, {
            file: process.execPath,
            args: ['--test', 'scripts/plugin-platform/boundary.test.mjs'],
            cwd: ROOT,
            timeoutMs: 20 * 60_000,
          })
          const pass = /# pass (\d+)/u.exec(result.stdout)
          const fail = /# fail (\d+)/u.exec(result.stdout)
          step.measuredNote =
            pass !== null
              ? `measured ${pass[1]} pass, ${fail === null ? 'unknown' : fail[1]} fail`
              : 'no test summary found in the child output'
          if (pass !== null) push(log, `boundary tests passed: ${pass[1]}`)
          if (fail !== null && fail[1] !== '0')
            throw new Error(`boundary suite has ${fail[1]} failing tests`)
          if (!result.ok) throw new Error('boundary suite failed')
          return pass !== null ? `${pass[1]}/${pass[1]} boundary tests` : 'boundary suite green'
        }
        step.measuredNote = null
        return step
      })(),
    },
  ]

  if (tierB) {
    steps.push({
      id: '16',
      name: 'tier-b',
      run: async (log) => {
        // Owner-authorized Tier B (runbook step 10): live local execution authority + real git
        // inventory + fail-closed probe. Creates exactly one 0600 file and removes its directory
        // again in finally. Fail-closed refusals first.
        if (process.getuid !== undefined && process.getuid() !== 0) {
          throw new Error('Tier B requires root (protected /etc/sara/dev-control configuration)')
        }
        if (existsSync(TIER_B_CONFIG_DIR)) {
          throw new Error(`refusing to start: ${TIER_B_CONFIG_DIR} already exists (fail-closed)`)
        }
        if (!existsSync('/etc/sara') || !statSync('/etc/sara').isDirectory()) {
          throw new Error('refusing to start: /etc/sara does not exist on this host (fail-closed)')
        }

        // Dedicated single-worktree scratch repo: the demo checkout's own repository spans other
        // sessions' worktrees, which root containment correctly refuses to inventory.
        const scratchRepo = join(ctx.out, 'rehearsal-repo')
        mkdirSync(scratchRepo, { recursive: true })
        const gitEnv = { PATH: '/usr/bin:/bin', HOME: homedir() }
        const git = (args, cwd) => {
          const result = runChild(log, {
            file: GIT_EXECUTABLE,
            args,
            cwd,
            env: gitEnv,
            timeoutMs: 60_000,
          })
          if (!result.ok) throw new Error(`git ${args.join(' ')} failed`)
          return result
        }
        git(['init', '--initial-branch', 'main'], scratchRepo)
        writeFileSync(join(scratchRepo, 'README.md'), 'demo inventory target\n')
        git(['add', 'README.md'], scratchRepo)
        git(
          [
            '-c',
            'user.name=presentation-demo',
            '-c',
            'user.email=presentation-demo@localhost',
            'commit',
            '-m',
            'demo inventory target',
          ],
          scratchRepo
        )
        push(log, `scratch single-worktree repo created: ${scratchRepo}`)

        // Exactly one file, schema per parseConfiguration in adapters/src/index.ts.
        const configuration = {
          schema_version: 1,
          roots: [{ key: 'rehearsal', path: scratchRepo }],
          registered_secrets: ['presentation-demo-secret-000'],
        }
        mkdirSync(TIER_B_CONFIG_DIR, { mode: 0o755 })
        chmodSync(TIER_B_CONFIG_DIR, 0o755)
        writeFileSync(TIER_B_CONFIG_PATH, `${JSON.stringify(configuration, null, 2)}\n`, {
          mode: 0o600,
        })
        chmodSync(TIER_B_CONFIG_PATH, 0o600)
        const stats = statSync(TIER_B_CONFIG_PATH)
        assert.equal(stats.mode & 0o777, 0o600, 'host.json mode')
        assert.equal(stats.uid, process.getuid(), 'host.json owner')
        assert.equal(stats.nlink, 1, 'host.json nlink')
        push(log, `created: ${TIER_B_CONFIG_PATH} (mode 0600, uid ${stats.uid}, nlink 1)`)

        let stillExists = true
        try {
          const {
            openLocalHostExecutionAuthority,
            inventoryLocalGitWorktrees,
            probeLocalHostAdapter,
          } = await import('../dist/adapters/src/index.js')

          const authority = await openLocalHostExecutionAuthority()
          push(
            log,
            `authority minted: ${typeof authority} (opaque capability; no structural access)`
          )

          const inventory = await inventoryLocalGitWorktrees(authority, 'rehearsal')
          push(
            log,
            `git inventory (real ${GIT_EXECUTABLE} spawn): ${JSON.stringify(inventory, null, 2)}`
          )
          assert.equal(inventory.rootKey, 'rehearsal', 'inventory rootKey')
          assert.equal(inventory.canonicalRoot, scratchRepo, 'inventory canonicalRoot')
          assert.equal(inventory.worktrees.length, 1, 'inventory single worktree')
          assert.equal(inventory.worktrees[0].branch, 'main', 'inventory branch')
          assert.equal(inventory.worktrees[0].dirty, false, 'inventory clean')

          try {
            const probe = await probeLocalHostAdapter(authority, 'claude_code')
            throw new Error(`UNEXPECTED probe success: ${JSON.stringify(probe)}`)
          } catch (error) {
            if (String(error?.message ?? error).startsWith('UNEXPECTED probe success')) throw error
            push(log, `probe failed closed (expected): ${error?.message ?? error}`)
          }
        } finally {
          rmSync(TIER_B_CONFIG_DIR, { recursive: true, force: true })
          stillExists = existsSync(TIER_B_CONFIG_DIR)
          push(log, `removed: ${TIER_B_CONFIG_DIR} (recursive)`)
          push(log, `post-state: ${TIER_B_CONFIG_DIR} exists = ${stillExists}`)
          push(
            log,
            `post-state: /etc/sara contains: ${readdirSync('/etc/sara').join(', ') || '(empty)'}`
          )
        }
        if (stillExists) throw new Error(`cleanup failed: ${TIER_B_CONFIG_DIR} still exists`)
        return 'authority minted, real git inventory, probe failed closed, config removed'
      },
    })
  }

  // ---------------------------------------------------------------------------
  // Execute
  // ---------------------------------------------------------------------------

  for (const definition of steps) {
    const log = []
    push(log, `# step ${definition.id} ${definition.name} ${new Date().toISOString()}`)
    const requirementFailure = definition.requires
      ? definition.requires
          .filter((id) => results.get(id)?.verdict !== 'PASS')
          .map((id) => `step ${id} did not pass`)
          .join('; ')
      : ''
    const skipReason = !foundationOk
      ? definition.foundation
        ? 'an earlier foundation step failed'
        : 'foundation (preflight/install/build) did not complete'
      : requirementFailure || null
    console.log(`STEP ${definition.id} ${definition.name}: running`)
    const startedAt = Date.now()
    let verdict = 'PASS'
    let note = definition.note ?? null
    let failureMessage = null
    if (skipReason !== null && skipReason !== '') {
      verdict = 'SKIPPED'
      failureMessage = skipReason
      push(log, `SKIPPED: ${skipReason}`)
    } else {
      try {
        const returned = await definition.run(log)
        if (typeof returned === 'string') note = returned
      } catch (error) {
        verdict = 'FAIL'
        failureMessage = error?.message ?? String(error)
        // A failed asserted suite step must NOT fall back to its static `note:` prose: on exactly
        // those rows the prose would claim a count that the run did not measure (a chain-aborted
        // step 14 measuring 69 would otherwise still print "asserts ... 100 tests").
        if (typeof definition.run.measuredNote === 'string') note = definition.run.measuredNote
        push(log, `FAILED: ${failureMessage}`)
      }
    }
    if (definition.foundation && verdict !== 'PASS') foundationOk = false
    const durationMs = Date.now() - startedAt
    results.set(definition.id, { name: definition.name, verdict, note, durationMs, failureMessage })
    writeFileSync(join(ctx.logDir, `${definition.id}-${definition.name}.txt`), log.join(''))
    const suffix =
      verdict === 'PASS'
        ? ` (${(durationMs / 1000).toFixed(1)}s)`
        : ` (${failureMessage.split('\n')[0]})`
    console.log(`STEP ${definition.id} ${definition.name}: ${verdict}${suffix}`)
    if (verdict === 'FAIL') {
      for (const line of log.slice(-25)) process.stdout.write(`  | ${line}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Pack finalization: README.md + manifest.sha256
  // ---------------------------------------------------------------------------

  const totalMs = Date.now() - ctx.startedAt
  const tierBResult = results.get('16')
  const readme = []
  readme.push(`# Plugin-System Presentation-Slice Demo Pack — ${UTC_DATE}\n`)
  readme.push(
    'Generated by `plugins/dev-control/scripts/presentation-demo.mjs` (one-command demo driver, ported\nfrom the proven 2026-08-15 rehearsal drivers). Demo glue, not product code — same honest framing\nas `docs/progress/plugin-system/presentation-slice-rehearsal-report-2026-08-15.md`.\n'
  )
  readme.push(`- Repo: \`${ROOT}\``)
  readme.push(`- Base SHA: \`${ctx.headSha ?? 'unknown'}\` (branch: ${ctx.branch ?? 'unknown'})`)
  if (ctx.versions) {
    readme.push(
      `- Toolchain: node ${ctx.versions.node ?? '?'}, pnpm ${ctx.versions.pnpm ?? '?'}, ${ctx.versions.git ?? '?'}`
    )
  }
  readme.push(
    `- Production safety: zero network ports bound by the demo; listeners 3000/3001 verified present and\n  untouched (read-only /proc check, step 00); no pm2 process touched; \`.sara-releases/**\` never\n  opened; no database connection anywhere — the only persistence is the plugin-local SQLite spool\n  (DEV-404 design).`
  )
  readme.push(`- Total runtime: ${(totalMs / 1000).toFixed(0)}s\n`)
  readme.push('## Step verdicts\n')
  readme.push('| Step | Name | Verdict | Duration | Note |')
  readme.push('| ---- | ---- | ------- | -------- | ---- |')
  for (const [id, result] of results) {
    readme.push(
      // Reporter summaries contain "|" ("2 failed | 134 passed"); escape it so a measured note
      // cannot break the markdown row it is reported in.
      `| ${id} | ${result.name} | ${result.verdict} | ${(result.durationMs / 1000).toFixed(1)}s | ${(result.note ?? '').replaceAll('|', '\\|')} |`
    )
  }
  readme.push('')
  readme.push('## Honest framing (say these in the demo)\n')
  readme.push(
    [
      '1. **Fixture engines by design.** Real Claude/Codex binaries may be installed on this host, but the',
      '   merged foundation pins different absolute paths (`/usr/local/bin/…`), pins the fixture SHA-256s,',
      '   states "no installed Claude or Codex release is enabled" (`adapters/FOUNDATION.md`), and',
      '   `runReviewedProcess` throws until a deployment-owned kernel containment authority exists. Both',
      '   engines are driven through the package-owned, hash-pinned fixtures — exactly as the merged test',
      '   suites do.',
      '2. **TD-028 secret-redaction fence: armed and proven effective on this base.** Step 07 spotlights',
      '   `apps/plugin-runner/test/secret-redaction.test.ts` (2 tests): a hostile child that learns a',
      '   plaintext secret gets `PLUGIN_SECURITY_VIOLATION` with redacted records. Residual risk',
      '   (exact-match does not cover base64/hex/split transforms) remains documented, not closed.',
      '3. **Rehearsal glue vs product code.** This script and the drivers it embeds are demo glue, not',
      '   merged product code. In particular: the normalized-event → HostEvent mapping in the projector',
      '   driver (step 13) is a later integration dependency per `projector/README.md`; step 09 carries',
      '   `rehearsal.placeholder.v1` payloads; and the bridge performs no network I/O by design —',
      '   "transport" is demonstrated as sign + verify with replay guard, exactly the gateway-boundary',
      '   contract. Every component joined (adapter parsers, durable spool, signed batch contract,',
      '   immutable reducer) IS merged and gate-proven by the suites above.',
      '4. **No product install/activate command exists.** PLAT-105 lifecycle is PLANNED; install and',
      '   activate are demonstrated at the level that exists: strict contract validation + launch',
      '   attestation (steps 03-04) and supervised attested dispatch (steps 05-07).',
    ].join('\n')
  )
  readme.push('\n## Not demonstrated (runbook §5)\n')
  readme.push(
    [
      '1. Real Claude/Codex engine execution through the adapters (fail-closed by design; provider',
      '   credentials and network egress would additionally be required).',
      '2. Engine execution via `openLocalHostExecutionAuthority` — the containment-authority block holds',
      '   for reviewed engine processes; Tier B (when run) covers only git inventory + fail-closed probe.',
      '3. PLAT-103 bundle publication (PARTIAL; deliberately unsealed output, no publication path).',
      '4. PLAT-105 install/activate lifecycle service (PLANNED).',
      '5. Bridge enrollment, heartbeat scheduler, outbound HTTPS transport, command polling',
      '   (`bridge/README.md`: the bridge performs no outbound connection by itself).',
      '6. Gateway, storage plane, live auth (blockers B-GATEWAY/B-DB-CHAIN/B-SCHEMA-HEAD/B-LIVE-AUTH,',
      '   not authorized; untouched by slice design).',
      '7. MVP-705 full 20-step E2E (PLANNED, gated on OPS-702/704).',
      '',
      'DEV-506 coordination adapter: merged and green inside step 14 (dev-control full chain); it is not',
      'part of the demo story.',
    ].join('\n')
  )
  readme.push('\n## Tier B (live authority + real git inventory + fail-closed probe)\n')
  if (tierBResult === undefined) {
    readme.push(
      'NOT RUN in this pack: Tier B requires owner authorization and the `--tier-b` flag. The code path\nexists in the demo script (step 16): exactly one 0600 file at `/etc/sara/dev-control/host.json`,\nremoved in a finally block.'
    )
  } else {
    readme.push(
      `Verdict: ${tierBResult.verdict}. See log/16-tier-b.txt for the exact created path and removal\nrecord (one 0600 file at \`${TIER_B_CONFIG_PATH}\`, directory removed afterwards).`
    )
  }
  readme.push('\n## Artifacts\n')
  readme.push(
    '- `log/NN-name.txt` — per-step transcripts (stdout + stderr captured separately, exit codes).\n- `evidence/05-event-batch.json` — signed, contract-valid DEVCTRL1 event batch.\n- `evidence/06-claude-stream.jsonl`, `evidence/07-codex-stream.jsonl` — raw fixture streams.\n- `evidence/08-projector-state.json` — the money artifact: one immutable projection containing both\n  engine streams, healthy, restart-restored with zero new effects.\n- `manifest.sha256` — sha256 over every pack file.'
  )
  writeFileSync(join(out, 'README.md'), `${readme.join('\n')}\n`)

  const manifestFiles = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile()) manifestFiles.push(relative(out, absolute))
    }
  }
  walk(out)
  const manifest = manifestFiles
    .filter((file) => file !== 'manifest.sha256')
    .sort()
    .map(
      (file) =>
        `${createHash('sha256')
          .update(readFileSync(join(out, file)))
          .digest('hex')}  ${file}`
    )
  writeFileSync(join(out, 'manifest.sha256'), `${manifest.join('\n')}\n`)

  const failed = [...results.values()].filter((result) => result.verdict !== 'PASS')
  console.log(
    `== pack: ${out} (${[...results.values()].filter((r) => r.verdict === 'PASS').length}/${results.size} steps PASS, total ${(totalMs / 1000).toFixed(0)}s)`
  )
  if (failed.length > 0) {
    console.log(`== FAIL: ${failed.length} step(s) not PASS — see logs under ${ctx.logDir}`)
    process.exitCode = 1
  } else {
    console.log('== all steps PASS')
  }
}

main().catch((error) => {
  console.error(`presentation-demo: fatal: ${error?.stack ?? error}`)
  process.exitCode = 1
})
