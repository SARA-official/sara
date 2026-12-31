#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import {
  SHARED_ADOPTION_WRITERS,
  SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
  canonicalJson,
  sha256,
  validateWriterPauseEvidence,
} from './lib.mjs'

const SHA256 = /^[0-9a-f]{64}$/u
const GIT_SHA = /^[0-9a-f]{40}$/u
const POSITIVE_INTEGER = /^[1-9][0-9]*$/u
const MAX_LIFETIME_MS = 15 * 60 * 1000
const MAX_FENCE_LIFETIME_MS = 12 * 60 * 60 * 1000
const MAX_HEARTBEAT_AGE_MS = 5 * 1000
const HEARTBEAT_INTERVAL_MS = 1000
export const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin'
export const DEPLOYMENT_LOCK_PATH = '/run/sara-deploy/global.lock'
const ADOPTION_LEASE_SUFFIX = '.adoption.lock'
const ENGAGEMENT_JOURNAL_SUFFIX = '.engagement-journal'
const HEARTBEAT_SUFFIX = '.heartbeat'
const RESUME_REQUEST_SUFFIX = '.resume-request'
const LOCKED_CLEANUP_COMMAND = 'cleanup-held'
const LOCKED_PAUSE_COMMAND = 'pause-held'
const LOCKED_RESUME_COMMAND = 'resume-held'
const LOCKED_RECOVER_ORPHAN_COMMAND = 'recover-orphan-held'
const LOCKED_RECOVER_ORPHAN_LEASE_COMMAND = 'recover-orphan-lease-held'
const WRITE_RESUME_REQUEST_COMMAND = 'write-resume-request-held'

export const RUNTIME_BINDINGS = Object.freeze([
  { kind: 'pm2', runtime: 'sara-core-dev', writer: 'sara-core-dev' },
  { kind: 'pm2', runtime: 'sara-core-dev-preview', writer: 'sara-core-dev-preview' },
  {
    kind: 'pm2',
    requires_target_match: true,
    runtime: 'sara-core-demo',
    writer: 'sara-core-demo',
  },
  { kind: 'pm2', runtime: 'sara-core-worker-dev', writer: 'sara-core-worker-dev' },
  { kind: 'docker', runtime: 'supabase_auth_web', writer: 'supabase_auth_web' },
  { kind: 'docker', runtime: 'supabase_storage_web', writer: 'supabase_storage_web' },
  {
    kind: 'docker',
    runtime: 'supabase_rest_web',
    writer: 'supabase_rest_web/authenticator',
  },
  { kind: 'docker', runtime: 'supabase_realtime_web', writer: 'supabase_realtime_web' },
  { kind: 'docker', runtime: 'supabase_edge_runtime_web', writer: 'supabase_edge_runtime_web' },
  { kind: 'docker', runtime: 'supabase_pg_meta_web', writer: 'supabase_pg_meta_web' },
  {
    kind: 'docker',
    runtime: 'supabase_kong_web',
    writer: 'public-kong-browser-auth-storage-write-ingress',
  },
  {
    kind: 'docker',
    runtime: 'supabase_studio_web',
    writer: 'localhost-studio-admin-write-ingress',
  },
])

const exactKeys = (value, keys) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  canonicalJson(Object.keys(value).sort()) === canonicalJson([...keys].sort())

const seal = (value) => Object.freeze({ ...value, sha256: sha256(canonicalJson(value)) })

function fail(message) {
  throw new Error(message)
}

const mode = (stat) => stat.mode & 0o777

function exactFileIdentity(stat) {
  return Object.freeze({
    device: String(stat.dev),
    inode: String(stat.ino),
    path: DEPLOYMENT_LOCK_PATH,
    schema: 'sara.schema-v1-deployment-lock.v1',
  })
}

function processStartTimeTicks(pid) {
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const suffix = raw
    .slice(raw.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/u)
  const startTime = suffix[19]
  if (!POSITIVE_INTEGER.test(startTime ?? '')) fail('controller process identity is unavailable')
  return startTime
}

function processIdentityIsActive(identity) {
  try {
    return processStartTimeTicks(identity.holder_pid) === identity.holder_start_time_ticks
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function activeDeploymentLockIdentity(fileIdentity) {
  return Object.freeze({
    ...fileIdentity,
    holder_kind: 'schema-v1-runtime-controller',
    holder_pid: String(process.pid),
    holder_start_time_ticks: processStartTimeTicks(process.pid),
  })
}

export function inspectDeploymentLock(lockPath = DEPLOYMENT_LOCK_PATH) {
  if (!isAbsolute(lockPath) || realpathSync(lockPath) !== lockPath) {
    fail('deployment lock must be an absolute canonical path')
  }
  const parent = dirname(lockPath)
  const parentStat = lstatSync(parent)
  if (
    !parentStat.isDirectory() ||
    parentStat.isSymbolicLink() ||
    realpathSync(parent) !== parent ||
    parentStat.uid !== 0 ||
    parentStat.gid !== 0 ||
    mode(parentStat) !== 0o700
  ) {
    fail('deployment lock directory must be a real root:root mode 0700 directory')
  }
  const pathStat = lstatSync(lockPath)
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    pathStat.uid !== 0 ||
    pathStat.gid !== 0 ||
    mode(pathStat) !== 0o600 ||
    pathStat.nlink !== 1
  ) {
    fail('deployment lock must be a root:root mode 0600 single-link regular file')
  }
  const descriptor = openSync(
    lockPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC
  )
  try {
    const descriptorStat = fstatSync(descriptor)
    const currentStat = statSync(lockPath)
    for (const observed of [descriptorStat, currentStat]) {
      if (
        observed.dev !== pathStat.dev ||
        observed.ino !== pathStat.ino ||
        observed.uid !== 0 ||
        observed.gid !== 0 ||
        mode(observed) !== 0o600 ||
        observed.nlink !== 1
      ) {
        fail('deployment lock identity changed while it was opened')
      }
    }
    return Object.freeze({
      ...exactFileIdentity(pathStat),
      path: lockPath,
    })
  } finally {
    closeSync(descriptor)
  }
}

function validateLockIdentity(value, lockPath = DEPLOYMENT_LOCK_PATH) {
  if (
    !exactKeys(value, [
      'device',
      'holder_kind',
      'holder_pid',
      'holder_start_time_ticks',
      'inode',
      'path',
      'schema',
    ]) ||
    value.schema !== 'sara.schema-v1-deployment-lock.v1' ||
    value.holder_kind !== 'schema-v1-runtime-controller' ||
    value.path !== lockPath ||
    !POSITIVE_INTEGER.test(value.holder_pid ?? '') ||
    !POSITIVE_INTEGER.test(value.holder_start_time_ticks ?? '') ||
    !POSITIVE_INTEGER.test(value.device ?? '') ||
    !POSITIVE_INTEGER.test(value.inode ?? '')
  ) {
    fail('deployment lock identity is invalid')
  }
  return Object.freeze({ ...value })
}

function lockIsContended(lockPath) {
  const result = spawnSync(
    '/usr/bin/flock',
    ['--exclusive', '--nonblock', lockPath, '/usr/bin/true'],
    {
      env: { HOME: '/root', PATH: '/usr/bin:/bin', USER: 'root' },
      stdio: 'ignore',
    }
  )
  if (result.status === 0) return false
  if (result.status === 1) return true
  fail('unable to prove deployment lock contention')
}

export function assertDeploymentLockHeld(
  expected,
  {
    inspect = inspectDeploymentLock,
    isContended = lockIsContended,
    isHolderActive = (identity) =>
      processStartTimeTicks(identity.holder_pid) === identity.holder_start_time_ticks,
  } = {}
) {
  const validated = validateLockIdentity(expected, expected?.path)
  const observed = inspect(validated.path)
  const expectedFile = {
    device: validated.device,
    inode: validated.inode,
    path: validated.path,
    schema: validated.schema,
  }
  if (
    canonicalJson(observed) !== canonicalJson(expectedFile) ||
    !isHolderActive(validated) ||
    !isContended(validated.path)
  ) {
    fail('continuous deployment lock is not held with the attested identity')
  }
  return validated
}

function targetContract(value) {
  if (
    !exactKeys(value, ['database', 'database_oid', 'host', 'port', 'system_identifier']) ||
    typeof value.host !== 'string' ||
    value.host.length === 0 ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1 ||
    value.port > 65_535 ||
    typeof value.database !== 'string' ||
    value.database.length === 0 ||
    !POSITIVE_INTEGER.test(String(value.database_oid ?? '')) ||
    !POSITIVE_INTEGER.test(String(value.system_identifier ?? ''))
  ) {
    fail('runtime-controller authorization target is invalid')
  }
  return Object.freeze({ ...value })
}

function releaseContract(value) {
  if (
    !exactKeys(value, [
      'baseline_package_sha256',
      'cutover_manifest_sha256',
      'cutover_upgrade_sha256',
      'producer_git_commit_sha',
    ]) ||
    !GIT_SHA.test(value.producer_git_commit_sha ?? '') ||
    !SHA256.test(value.baseline_package_sha256 ?? '') ||
    !SHA256.test(value.cutover_manifest_sha256 ?? '') ||
    !SHA256.test(value.cutover_upgrade_sha256 ?? '')
  ) {
    fail('runtime-controller authorization release binding is invalid')
  }
  return Object.freeze({ ...value })
}

export function validateAuthorization(document, { command, now = new Date() }) {
  const resume = command === 'resume'
  const keys = [
    'expires_at',
    ...(!resume ? ['fence_expires_at'] : []),
    'inventory_sha256',
    'issued_at',
    'operation',
    ...(resume ? ['pause_authorization_sha256'] : []),
    'release',
    'schema',
    'sha256',
    'target',
    'transaction_id',
  ]
  if (
    !['pause', 'resume'].includes(command) ||
    !exactKeys(document, keys) ||
    document.schema !== 'sara.schema-v1-runtime-controller-authorization.v1' ||
    document.operation !== `${command}-schema-v1-writers-and-ingress` ||
    document.inventory_sha256 !== SHARED_ADOPTION_WRITER_INVENTORY_SHA256 ||
    !SHA256.test(document.transaction_id ?? '') ||
    (resume && !SHA256.test(document.pause_authorization_sha256 ?? '')) ||
    !SHA256.test(document.sha256 ?? '')
  ) {
    fail('runtime-controller authorization has an invalid exact contract')
  }
  const { sha256: claimed, ...unsigned } = document
  if (sha256(canonicalJson(unsigned)) !== claimed) {
    fail('runtime-controller authorization self-digest differs')
  }
  const issuedAt = Date.parse(document.issued_at)
  const expiresAt = Date.parse(document.expires_at)
  const fenceExpiresAt = resume ? null : Date.parse(document.fence_expires_at)
  const nowMs = now.getTime()
  if (
    !Number.isFinite(issuedAt) ||
    !Number.isFinite(expiresAt) ||
    issuedAt > nowMs ||
    nowMs > expiresAt ||
    expiresAt - issuedAt > MAX_LIFETIME_MS ||
    (!resume &&
      (!Number.isFinite(fenceExpiresAt) ||
        fenceExpiresAt <= expiresAt ||
        fenceExpiresAt - issuedAt > MAX_FENCE_LIFETIME_MS))
  ) {
    fail('runtime-controller authorization is stale or exceeds 15 minutes')
  }
  targetContract(document.target)
  releaseContract(document.release)
  return Object.freeze({ ...document })
}

function runtimeDatabaseTarget(value) {
  if (
    !exactKeys(value, ['database', 'host', 'port']) ||
    typeof value.host !== 'string' ||
    value.host.length === 0 ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1 ||
    value.port > 65_535 ||
    typeof value.database !== 'string' ||
    value.database.length === 0
  ) {
    fail('runtime database target is invalid')
  }
  return Object.freeze({ ...value })
}

export function captureRuntimeState(runtime, expectedTarget) {
  const entries = RUNTIME_BINDINGS.map((binding) => {
    const state =
      binding.kind === 'pm2'
        ? runtime.inspectPm2(binding.runtime)
        : runtime.inspectDocker(binding.runtime)
    if (binding.kind === 'pm2') {
      if (!['online', 'stopped'].includes(state.status) || !Number.isSafeInteger(state.pid)) {
        fail(`PM2 writer ${binding.runtime} has an unsupported state`)
      }
      if (binding.requires_target_match === true) {
        const observedTarget = runtimeDatabaseTarget(state.database_target)
        const expected = runtimeDatabaseTarget({
          database: expectedTarget?.database,
          host: expectedTarget?.host,
          port: expectedTarget?.port,
        })
        if (canonicalJson(observedTarget) !== canonicalJson(expected)) {
          fail(
            `PM2 writer ${binding.runtime} targets a different database and is refused before pause`
          )
        }
        return { ...binding, database_target: observedTarget, prior_status: state.status }
      }
      return { ...binding, prior_status: state.status }
    }
    if (
      state.running !== true ||
      state.paused !== false ||
      typeof state.container_id !== 'string' ||
      !SHA256.test(state.container_id) ||
      typeof state.restart_policy !== 'string' ||
      state.restart_policy.length === 0
    ) {
      fail(`container writer ${binding.runtime} is not an exact running unpaused container`)
    }
    return {
      ...binding,
      container_id: state.container_id,
      prior_restart_policy: state.restart_policy,
    }
  })
  return Object.freeze(entries.map((entry) => Object.freeze(entry)))
}

export function engageReconnectFence(
  runtime,
  entries,
  { afterStep = () => {}, beforeStep = () => {}, rollbackOnFailure = true } = {}
) {
  const apply = (step, mutation) => {
    beforeStep(step)
    mutation()
    afterStep(step)
  }
  try {
    for (const entry of entries.filter(({ kind }) => kind === 'pm2')) {
      apply({ action: 'stop', runtime: entry.runtime }, () => runtime.stopPm2(entry.runtime))
    }
    apply({ action: 'save', runtime: 'pm2-process-list' }, () => runtime.savePm2())
    for (const entry of entries.filter(({ kind }) => kind === 'docker')) {
      apply({ action: 'disable-restart', runtime: entry.runtime }, () =>
        runtime.disableDockerRestart(entry.container_id)
      )
      apply({ action: 'pause', runtime: entry.runtime }, () =>
        runtime.pauseDocker(entry.container_id)
      )
    }
    assertReconnectFence(runtime, entries)
  } catch (error) {
    if (rollbackOnFailure) {
      try {
        resumeRuntime(runtime, entries)
      } catch (rollbackError) {
        fail(`runtime fence failed and rollback failed: ${error.message}; ${rollbackError.message}`)
      }
    }
    throw error
  }
}

export function assertReconnectFence(runtime, entries) {
  for (const entry of entries) {
    if (entry.kind === 'pm2') {
      const state = runtime.inspectPm2(entry.runtime)
      if (
        state.status !== 'stopped' ||
        state.pid !== 0 ||
        (entry.requires_target_match === true &&
          canonicalJson(runtimeDatabaseTarget(state.database_target)) !==
            canonicalJson(entry.database_target))
      ) {
        fail(`PM2 writer ${entry.runtime} is not stopped`)
      }
    } else {
      const state = runtime.inspectDocker(entry.runtime)
      if (
        state.container_id !== entry.container_id ||
        state.running !== true ||
        state.paused !== true ||
        state.restart_policy !== 'no'
      ) {
        fail(`container writer ${entry.runtime} is not continuously fenced`)
      }
    }
  }
}

export async function drainDatabaseSessionsUnderFence({
  assertFence,
  database,
  now = () => new Date(),
  target,
}) {
  if (
    typeof assertFence !== 'function' ||
    typeof database?.listCompetingSessions !== 'function' ||
    typeof database?.terminateSession !== 'function'
  ) {
    fail('session-drain boundary is incomplete')
  }
  const validatedTarget = targetContract(target)
  const list = async () => {
    const sessions = await database.listCompetingSessions()
    if (
      !Array.isArray(sessions) ||
      sessions.some(
        (session) =>
          !exactKeys(session, ['pid']) || !Number.isSafeInteger(session.pid) || session.pid < 1
      ) ||
      new Set(sessions.map(({ pid }) => pid)).size !== sessions.length
    ) {
      fail('competing database session inventory is invalid')
    }
    return sessions
  }
  await assertFence()
  const initial = await list()
  for (const { pid } of initial) {
    if ((await database.terminateSession(pid)) !== true) {
      fail('a competing database session could not be terminated under the reconnect fence')
    }
  }
  await assertFence()
  const remaining = await list()
  if (remaining.length !== 0) {
    fail('a database session connected while the reconnect fence was active')
  }
  await assertFence()
  return seal({
    initial_session_count: initial.length,
    observed_at: now().toISOString(),
    remaining_session_count: 0,
    schema: 'sara.schema-v1-session-drain.v1',
    target: validatedTarget,
    terminated_session_count: initial.length,
  })
}

export function resumeRuntime(runtime, entries, { journal = null, state = null } = {}) {
  let restoreEntries = entries
  if (journal !== null) {
    const { startedSteps, steps } = validateEngagementJournal(journal, state)
    const started = new Set(
      steps
        .slice(0, startedSteps)
        .map(({ action, runtime: runtimeName }) => `${action}:${runtimeName}`)
    )
    restoreEntries = entries.filter((entry) =>
      entry.kind === 'pm2'
        ? started.has(`stop:${entry.runtime}`)
        : started.has(`disable-restart:${entry.runtime}`) || started.has(`pause:${entry.runtime}`)
    )
  }
  for (const entry of [...restoreEntries].reverse().filter(({ kind }) => kind === 'docker')) {
    const state = runtime.inspectDocker(entry.runtime)
    if (state.container_id !== entry.container_id) {
      fail(`container identity changed before resume: ${entry.runtime}`)
    }
    if (state.paused) runtime.unpauseDocker(entry.container_id)
    runtime.restoreDockerRestart(entry.container_id, entry.prior_restart_policy)
  }
  for (const entry of restoreEntries.filter(({ kind }) => kind === 'pm2')) {
    const state = runtime.inspectPm2(entry.runtime)
    if (
      entry.requires_target_match === true &&
      canonicalJson(runtimeDatabaseTarget(state.database_target)) !==
        canonicalJson(entry.database_target)
    ) {
      fail(`PM2 writer database target changed before resume: ${entry.runtime}`)
    }
    if (entry.prior_status === 'online' && state.status === 'stopped') {
      runtime.startPm2(entry.runtime)
    } else if (state.status !== entry.prior_status) {
      fail(`PM2 writer cannot be restored idempotently: ${entry.runtime}`)
    }
  }
  if (restoreEntries.some(({ kind }) => kind === 'pm2')) runtime.savePm2()
  for (const entry of entries) {
    const state =
      entry.kind === 'pm2'
        ? runtime.inspectPm2(entry.runtime)
        : runtime.inspectDocker(entry.runtime)
    if (
      (entry.kind === 'pm2' &&
        (state.status !== entry.prior_status ||
          (entry.requires_target_match === true &&
            canonicalJson(runtimeDatabaseTarget(state.database_target)) !==
              canonicalJson(entry.database_target)))) ||
      (entry.kind === 'docker' &&
        (state.container_id !== entry.container_id ||
          state.running !== true ||
          state.paused !== false ||
          state.restart_policy !== entry.prior_restart_policy))
    ) {
      fail(`runtime did not return to its recorded state: ${entry.runtime}`)
    }
  }
}

export function buildWriterPauseEvidence({
  authorization,
  deploymentLock,
  fenceEngagedAt,
  observedAt,
}) {
  const target = targetContract(authorization.target)
  const release = releaseContract(authorization.release)
  const lock = validateLockIdentity(deploymentLock, deploymentLock?.path)
  const attestedAt = observedAt.toISOString()
  const fenceExpiresAt = new Date(authorization.fence_expires_at)
  const expiresAt = authorization.fence_expires_at
  if (
    !Number.isFinite(fenceExpiresAt.getTime()) ||
    fenceExpiresAt.getTime() <= observedAt.getTime() ||
    fenceExpiresAt.getTime() - fenceEngagedAt.getTime() > MAX_FENCE_LIFETIME_MS
  ) {
    fail('runtime-controller fence lifetime is invalid')
  }
  const transactionId = authorization.transaction_id
  const controller = seal({
    attested_at: attestedAt,
    authority: 'governed-runtime-controller',
    continuous_fence: true,
    deployment_lock: lock,
    fence_engaged_at: fenceEngagedAt.toISOString(),
    fence_expires_at: expiresAt,
    inventory_sha256: SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
    operation: 'pause-schema-v1-writers-and-ingress',
    reconnect_blocked: true,
    release,
    schema: 'sara.schema-v1-runtime-controller-pause.v1',
    target,
    transaction_id: transactionId,
  })
  return seal({
    all_writers_paused: true,
    captured_at: attestedAt,
    controller_attestation: controller,
    expires_at: expiresAt,
    observations: SHARED_ADOPTION_WRITERS.map((writer) => ({
      controller_transaction_id: transactionId,
      observed_at: attestedAt,
      reconnect_blocked: true,
      source: 'governed-runtime-controller',
      state: 'paused',
      writer,
    })),
    release,
    schema: 'sara.schema-v1-writer-pause-evidence.v1',
    target,
  })
}

export function controllerChildEnvironment() {
  // pm2 and node exist only under nvm on the governed host, so a fixed system PATH resolves
  // neither and every writer inspection fails with `pm2 jlist failed` before the ceremony can
  // start. Resolve them beside the node already running this controller rather than hardcoding
  // an nvm version, and keep the rest of the child environment exactly as narrow as before.
  return Object.freeze({
    HOME: '/root',
    PATH: [dirname(process.execPath), SYSTEM_PATH].join(':'),
    USER: 'root',
  })
}

function run(executable, args) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    env: controllerChildEnvironment(),
  })
  if (result.status !== 0) fail(`${executable} ${args[0] ?? ''} failed`)
  return result.stdout
}

function databaseTargetFromConnectionString(value) {
  if (typeof value !== 'string' || value.length === 0) {
    fail('PM2 writer database target is missing')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail('PM2 writer database target is malformed')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    fail('PM2 writer database target is not PostgreSQL')
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  return runtimeDatabaseTarget({
    database,
    host: parsed.hostname,
    port: Number(parsed.port || '5432'),
  })
}

export function systemRuntime() {
  return {
    inspectPm2(name) {
      const rows = JSON.parse(run('pm2', ['jlist'])).filter((row) => row.name === name)
      if (rows.length !== 1) fail(`expected exactly one PM2 process ${name}`)
      return {
        ...(name === 'sara-core-demo'
          ? {
              database_target: databaseTargetFromConnectionString(rows[0].pm2_env?.DATABASE_URL),
            }
          : {}),
        pid: Number(rows[0].pid ?? 0),
        status: rows[0].pm2_env?.status,
      }
    },
    stopPm2: (name) => run('pm2', ['stop', name]),
    startPm2: (name) => run('pm2', ['start', name]),
    savePm2: () => run('pm2', ['save']),
    inspectDocker(name) {
      const rows = JSON.parse(run('docker', ['inspect', name]))
      if (rows.length !== 1 || rows[0].Name !== `/${name}`) fail(`expected exact container ${name}`)
      return {
        container_id: rows[0].Id,
        paused: rows[0].State?.Paused,
        restart_policy: rows[0].HostConfig?.RestartPolicy?.Name,
        running: rows[0].State?.Running,
      }
    },
    disableDockerRestart: (id) => run('docker', ['update', '--restart=no', id]),
    restoreDockerRestart: (id, policy) => run('docker', ['update', `--restart=${policy}`, id]),
    pauseDocker: (id) => run('docker', ['pause', id]),
    unpauseDocker: (id) => run('docker', ['unpause', id]),
  }
}

function readProtectedJsonArtifact(path, expectedMode) {
  if (!isAbsolute(path) || realpathSync(path) !== path)
    fail('control input must be an absolute canonical path')
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC)
  try {
    const stat = fstatSync(descriptor)
    if (
      !stat.isFile() ||
      stat.uid !== 0 ||
      stat.gid !== 0 ||
      stat.nlink !== 1 ||
      mode(stat) !== expectedMode ||
      stat.size < 1 ||
      stat.size > 65_536
    ) {
      fail('control input must be a root-owned owner-only single-link regular file')
    }
    const bytes = readFileSync(descriptor)
    return Object.freeze({
      document: JSON.parse(bytes.toString('utf8')),
      fileSha256: sha256(bytes),
    })
  } finally {
    closeSync(descriptor)
  }
}

function readProtectedJson(path, expectedMode) {
  return readProtectedJsonArtifact(path, expectedMode).document
}

function readOptionalProtectedJson(path, expectedMode) {
  return existsSync(path) ? readProtectedJson(path, expectedMode) : null
}

function writeProtectedJson(path, document, fileMode = 0o600) {
  if (!isAbsolute(path)) fail('control output must be absolute')
  writeFileSync(path, `${JSON.stringify(document)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: fileMode,
  })
}

function replaceProtectedJson(path, document, fileMode = 0o400) {
  if (!isAbsolute(path)) fail('control output must be absolute')
  if (existsSync(path)) readProtectedJsonArtifact(path, fileMode)
  const temporaryPath = `${path}.next-${process.pid}`
  writeProtectedJson(temporaryPath, document, fileMode)
  renameSync(temporaryPath, path)
}

function createAdoptionLease(statePath) {
  const parent = dirname(statePath)
  if (!isAbsolute(parent) || realpathSync(parent) !== parent) {
    fail('runtime-controller state directory must be canonical')
  }
  const parentStat = lstatSync(parent)
  if (
    !parentStat.isDirectory() ||
    parentStat.isSymbolicLink() ||
    parentStat.uid !== 0 ||
    parentStat.gid !== 0 ||
    mode(parentStat) !== 0o700
  ) {
    fail('runtime-controller state directory must be root:root mode 0700')
  }
  const path = adoptionLeasePath(statePath)
  const descriptor = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW |
      constants.O_CLOEXEC,
    0o600
  )
  closeSync(descriptor)
  validateLeaseFile(path)
  return path
}

export function buildTransactionState(authorization, entries, deploymentLock) {
  return seal({
    deployment_lock: validateLockIdentity(deploymentLock, deploymentLock?.path),
    entries,
    inventory_sha256: SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
    pause_authorization_sha256: authorization.sha256,
    release: authorization.release,
    schema: 'sara.schema-v1-runtime-controller-state.v1',
    target: authorization.target,
    transaction_id: authorization.transaction_id,
  })
}

export function validateTransactionState(state, authorization = null) {
  const { sha256: claimedSha256, ...unsigned } = state ?? {}
  const entriesValid =
    Array.isArray(state?.entries) &&
    state.entries.length === RUNTIME_BINDINGS.length &&
    state.entries.every((entry, index) => {
      const expected = RUNTIME_BINDINGS[index]
      if (
        entry?.kind !== expected.kind ||
        entry?.runtime !== expected.runtime ||
        entry?.writer !== expected.writer
      ) {
        return false
      }
      return entry.kind === 'pm2'
        ? exactKeys(entry, [
            ...(expected.requires_target_match === true ? ['database_target'] : []),
            'kind',
            'prior_status',
            ...(expected.requires_target_match === true ? ['requires_target_match'] : []),
            'runtime',
            'writer',
          ]) &&
            ['online', 'stopped'].includes(entry.prior_status) &&
            (expected.requires_target_match !== true ||
              (() => {
                try {
                  runtimeDatabaseTarget(entry.database_target)
                  return entry.requires_target_match === true
                } catch {
                  return false
                }
              })())
        : exactKeys(entry, ['container_id', 'kind', 'prior_restart_policy', 'runtime', 'writer']) &&
            SHA256.test(entry.container_id ?? '') &&
            typeof entry.prior_restart_policy === 'string' &&
            entry.prior_restart_policy.length > 0
    })
  if (
    !exactKeys(state, [
      'deployment_lock',
      'entries',
      'inventory_sha256',
      'pause_authorization_sha256',
      'release',
      'schema',
      'sha256',
      'target',
      'transaction_id',
    ]) ||
    state.schema !== 'sara.schema-v1-runtime-controller-state.v1' ||
    state.inventory_sha256 !== SHARED_ADOPTION_WRITER_INVENTORY_SHA256 ||
    (() => {
      try {
        validateLockIdentity(state.deployment_lock, state.deployment_lock?.path)
        return false
      } catch {
        return true
      }
    })() ||
    !entriesValid ||
    (authorization !== null && state.transaction_id !== authorization.transaction_id) ||
    (authorization !== null &&
      state.pause_authorization_sha256 !== authorization.pause_authorization_sha256) ||
    sha256(canonicalJson(unsigned)) !== claimedSha256 ||
    (authorization !== null &&
      canonicalJson(state.release) !== canonicalJson(authorization.release)) ||
    (authorization !== null &&
      canonicalJson(state.target) !== canonicalJson(authorization.target)) ||
    canonicalJson(state.entries.map(({ writer }) => writer)) !==
      canonicalJson([...SHARED_ADOPTION_WRITERS])
  ) {
    fail('runtime-controller state differs from resume authorization')
  }
  return state.entries
}

export function adoptionLeasePath(statePath) {
  if (!isAbsolute(statePath)) fail('runtime-controller state path must be absolute')
  return `${statePath}${ADOPTION_LEASE_SUFFIX}`
}

export function resumeRequestPath(statePath) {
  if (!isAbsolute(statePath)) fail('runtime-controller state path must be absolute')
  return `${statePath}${RESUME_REQUEST_SUFFIX}`
}

export function engagementJournalPath(statePath) {
  if (!isAbsolute(statePath)) fail('runtime-controller state path must be absolute')
  return `${statePath}${ENGAGEMENT_JOURNAL_SUFFIX}`
}

function engagementSteps(entries) {
  return Object.freeze([
    ...entries
      .filter(({ kind }) => kind === 'pm2')
      .map(({ runtime }) => Object.freeze({ action: 'stop', runtime })),
    Object.freeze({ action: 'save', runtime: 'pm2-process-list' }),
    ...entries
      .filter(({ kind }) => kind === 'docker')
      .flatMap(({ runtime }) => [
        Object.freeze({ action: 'disable-restart', runtime }),
        Object.freeze({ action: 'pause', runtime }),
      ]),
  ])
}

export function buildEngagementJournal(state) {
  validateTransactionState(state)
  return seal({
    events: [],
    release: state.release,
    schema: 'sara.schema-v1-runtime-controller-engagement-journal.v1',
    state_sha256: state.sha256,
    target: state.target,
    transaction_id: state.transaction_id,
  })
}

export function validateEngagementJournal(journal, state, { requireComplete = false } = {}) {
  const { sha256: claimedSha256, ...unsigned } = journal ?? {}
  const entries = validateTransactionState(state)
  const steps = engagementSteps(entries)
  const expectedEvents = steps.flatMap((step, sequence) => [
    { ...step, phase: 'before', sequence },
    { ...step, phase: 'after', sequence },
  ])
  if (
    !exactKeys(journal, [
      'events',
      'release',
      'schema',
      'sha256',
      'state_sha256',
      'target',
      'transaction_id',
    ]) ||
    journal.schema !== 'sara.schema-v1-runtime-controller-engagement-journal.v1' ||
    journal.state_sha256 !== state.sha256 ||
    journal.transaction_id !== state.transaction_id ||
    canonicalJson(journal.release) !== canonicalJson(state.release) ||
    canonicalJson(journal.target) !== canonicalJson(state.target) ||
    !Array.isArray(journal.events) ||
    journal.events.length > expectedEvents.length ||
    journal.events.some(
      (event, index) =>
        !exactKeys(event, ['action', 'phase', 'runtime', 'sequence']) ||
        canonicalJson(event) !== canonicalJson(expectedEvents[index])
    ) ||
    (requireComplete && journal.events.length !== expectedEvents.length) ||
    sha256(canonicalJson(unsigned)) !== claimedSha256
  ) {
    fail('runtime-controller engagement journal is invalid or incomplete')
  }
  return Object.freeze({ entries, startedSteps: Math.ceil(journal.events.length / 2), steps })
}

export function recordEngagementJournalEvent({ journal, phase, state, step }) {
  const validated = validateEngagementJournal(journal, state)
  const nextExpectedIndex = journal.events.length
  const sequence = Math.floor(nextExpectedIndex / 2)
  const expectedPhase = nextExpectedIndex % 2 === 0 ? 'before' : 'after'
  const expectedStep = validated.steps[sequence]
  if (
    phase !== expectedPhase ||
    expectedStep === undefined ||
    canonicalJson(step) !== canonicalJson(expectedStep)
  ) {
    fail('runtime-controller engagement event is out of order')
  }
  return seal({
    events: [...journal.events, { ...step, phase, sequence }],
    release: journal.release,
    schema: journal.schema,
    state_sha256: journal.state_sha256,
    target: journal.target,
    transaction_id: journal.transaction_id,
  })
}

export function assertRecoverableRuntimeState(runtime, state, journal) {
  const { entries, startedSteps, steps } = validateEngagementJournal(journal, state)
  const started = new Set(
    steps
      .slice(0, startedSteps)
      .map(({ action, runtime: runtimeName }) => `${action}:${runtimeName}`)
  )
  for (const entry of entries) {
    if (entry.kind === 'pm2') {
      const observed = runtime.inspectPm2(entry.runtime)
      const stopStarted = started.has(`stop:${entry.runtime}`)
      const prior = observed.status === entry.prior_status
      const fenced = observed.status === 'stopped' && observed.pid === 0
      const targetMatches =
        entry.requires_target_match !== true ||
        canonicalJson(runtimeDatabaseTarget(observed.database_target)) ===
          canonicalJson(entry.database_target)
      if (!targetMatches || (!stopStarted && !prior) || (stopStarted && !prior && !fenced)) {
        fail(`PM2 writer ${entry.runtime} differs from the recoverable journal`)
      }
    } else {
      const observed = runtime.inspectDocker(entry.runtime)
      const restartStarted = started.has(`disable-restart:${entry.runtime}`)
      const pauseStarted = started.has(`pause:${entry.runtime}`)
      if (
        observed.container_id !== entry.container_id ||
        observed.running !== true ||
        (!restartStarted && observed.restart_policy !== entry.prior_restart_policy) ||
        (restartStarted && ![entry.prior_restart_policy, 'no'].includes(observed.restart_policy)) ||
        (!pauseStarted && observed.paused !== false) ||
        (pauseStarted && ![false, true].includes(observed.paused))
      ) {
        fail(`container writer ${entry.runtime} differs from the recoverable journal`)
      }
    }
  }
  return entries
}

export function controllerHeartbeatPath(statePath) {
  if (!isAbsolute(statePath)) fail('runtime-controller state path must be absolute')
  return `${statePath}${HEARTBEAT_SUFFIX}`
}

export function buildControllerHeartbeat({ evidence, observedAt = new Date(), state }) {
  validateTransactionState(state)
  if (
    evidence?.schema !== 'sara.schema-v1-writer-pause-evidence.v1' ||
    !SHA256.test(evidence.sha256 ?? '') ||
    evidence.controller_attestation?.transaction_id !== state.transaction_id ||
    canonicalJson(evidence.release) !== canonicalJson(state.release) ||
    canonicalJson(evidence.target) !== canonicalJson(state.target) ||
    canonicalJson(evidence.controller_attestation?.deployment_lock) !==
      canonicalJson(state.deployment_lock)
  ) {
    fail('runtime-controller heartbeat cannot bind unverified pause evidence')
  }
  return seal({
    deployment_lock: state.deployment_lock,
    evidence_sha256: evidence.sha256,
    fence_expires_at: evidence.expires_at,
    observed_at: observedAt.toISOString(),
    release: state.release,
    schema: 'sara.schema-v1-runtime-controller-heartbeat.v1',
    target: state.target,
    transaction_id: state.transaction_id,
  })
}

export function validateControllerHeartbeat({
  evidence,
  heartbeat,
  now = new Date(),
  requireFresh = true,
  state,
}) {
  const { sha256: claimedSha256, ...unsigned } = heartbeat ?? {}
  if (
    !exactKeys(heartbeat, [
      'deployment_lock',
      'evidence_sha256',
      'fence_expires_at',
      'observed_at',
      'release',
      'schema',
      'sha256',
      'target',
      'transaction_id',
    ]) ||
    heartbeat.schema !== 'sara.schema-v1-runtime-controller-heartbeat.v1' ||
    heartbeat.evidence_sha256 !== evidence?.sha256 ||
    heartbeat.fence_expires_at !== evidence?.expires_at ||
    heartbeat.transaction_id !== state?.transaction_id ||
    canonicalJson(heartbeat.deployment_lock) !== canonicalJson(state?.deployment_lock) ||
    canonicalJson(heartbeat.release) !== canonicalJson(state?.release) ||
    canonicalJson(heartbeat.target) !== canonicalJson(state?.target) ||
    sha256(canonicalJson(unsigned)) !== claimedSha256
  ) {
    fail('runtime-controller heartbeat differs from the paused transaction')
  }
  const observedAt = Date.parse(heartbeat.observed_at)
  const capturedAt = Date.parse(evidence.captured_at)
  const fenceExpiresAt = Date.parse(heartbeat.fence_expires_at)
  const nowMs = now.getTime()
  if (
    !Number.isFinite(observedAt) ||
    !Number.isFinite(capturedAt) ||
    !Number.isFinite(fenceExpiresAt) ||
    observedAt < capturedAt ||
    observedAt > fenceExpiresAt ||
    (requireFresh &&
      (nowMs < observedAt || nowMs > fenceExpiresAt || nowMs - observedAt > MAX_HEARTBEAT_AGE_MS))
  ) {
    fail('runtime-controller heartbeat is stale or outside the bounded fence lifetime')
  }
  return Object.freeze({ observedAt, transactionId: heartbeat.transaction_id })
}

function validateLeaseFile(path) {
  if (!isAbsolute(path) || realpathSync(path) !== path) fail('adoption lease must be canonical')
  const stat = lstatSync(path)
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== 0 ||
    stat.gid !== 0 ||
    mode(stat) !== 0o600 ||
    stat.nlink !== 1
  ) {
    fail('adoption lease must be a root:root mode 0600 single-link regular file')
  }
  return path
}

export function assertActiveWriterPause({
  deploymentLockOptions,
  evidence,
  heartbeat,
  now = new Date(),
  runtime,
  state,
}) {
  const entries = validateTransactionState(state)
  if (
    evidence?.schema !== 'sara.schema-v1-writer-pause-evidence.v1' ||
    evidence.controller_attestation?.transaction_id !== state.transaction_id ||
    evidence.controller_attestation?.inventory_sha256 !== state.inventory_sha256 ||
    canonicalJson(evidence.release) !== canonicalJson(state.release) ||
    canonicalJson(evidence.target) !== canonicalJson(state.target) ||
    canonicalJson(evidence.controller_attestation?.deployment_lock) !==
      canonicalJson(state.deployment_lock) ||
    !Number.isFinite(Date.parse(evidence.expires_at)) ||
    Date.parse(evidence.expires_at) < now.getTime()
  ) {
    fail('writer-pause evidence is not bound to the active controller state')
  }
  validateControllerHeartbeat({ evidence, heartbeat, now, state })
  assertDeploymentLockHeld(state.deployment_lock, deploymentLockOptions)
  assertReconnectFence(runtime, entries)
  return Object.freeze({
    transactionId: state.transaction_id,
    writers: Object.freeze([...SHARED_ADOPTION_WRITERS]),
  })
}

function evidenceValidationTarget(target) {
  return Object.freeze({
    expectedDatabase: target.database,
    expectedDatabaseOid: String(target.database_oid),
    expectedSystemIdentifier: String(target.system_identifier),
    host: target.host,
    port: String(target.port),
  })
}

function assertSameDeploymentLockFile(expected, observed) {
  const expectedFile = {
    device: expected.device,
    inode: expected.inode,
    path: expected.path,
    schema: expected.schema,
  }
  if (canonicalJson(expectedFile) !== canonicalJson(observed)) {
    fail('orphan recovery deployment lock identity differs from the paused transaction')
  }
}

export function assertOrphanedWriterPause({
  adoptionLeaseContended = false,
  authorization,
  deploymentLockOptions = {},
  evidence = null,
  heartbeat = null,
  journal,
  now = new Date(),
  requireUncontended = true,
  runtime,
  state,
}) {
  const validatedAuthorization = validateAuthorization(authorization, {
    command: 'resume',
    now,
  })
  validateTransactionState(state, validatedAuthorization)
  const entries = assertRecoverableRuntimeState(runtime, state, journal)
  if (evidence === null && heartbeat !== null) {
    fail('orphan recovery refuses a heartbeat without pause evidence')
  }
  if (evidence !== null) {
    if (heartbeat === null) {
      validateEngagementJournal(journal, state, { requireComplete: true })
    }
    const capturedAt = Date.parse(evidence?.captured_at)
    if (!Number.isFinite(capturedAt)) fail('orphan recovery evidence timestamp is invalid')
    const validatedEvidence = validateWriterPauseEvidence({
      document: evidence,
      now: new Date(capturedAt),
      releaseBinding: validatedAuthorization.release,
      target: evidenceValidationTarget(validatedAuthorization.target),
    })
    if (
      validatedEvidence.transactionId !== state.transaction_id ||
      canonicalJson(validatedEvidence.deploymentLock) !== canonicalJson(state.deployment_lock)
    ) {
      fail('orphan recovery evidence differs from the paused transaction')
    }
    if (heartbeat !== null) {
      validateControllerHeartbeat({
        evidence,
        heartbeat,
        now,
        requireFresh: false,
        state,
      })
    }
  }
  const inspect = deploymentLockOptions.inspect ?? inspectDeploymentLock
  const isHolderActive = deploymentLockOptions.isHolderActive ?? processIdentityIsActive
  const isContended = deploymentLockOptions.isContended ?? lockIsContended
  assertSameDeploymentLockFile(state.deployment_lock, inspect(state.deployment_lock.path))
  if (isHolderActive(state.deployment_lock)) {
    fail('orphan recovery refuses a live controller owner')
  }
  if (requireUncontended && isContended(state.deployment_lock.path)) {
    fail('orphan recovery refuses a deployment lock held by another transaction')
  }
  if (adoptionLeaseContended) {
    fail('orphan recovery refuses while an adoption mutation lease is held')
  }
  return Object.freeze({ authorization: validatedAuthorization, entries })
}

export function recoverOrphanedRuntime({
  authorization,
  deploymentLockOptions = {},
  evidence,
  heartbeat,
  journal,
  now = new Date(),
  recoveryDeploymentLock,
  runtime,
  state,
  adoptionLeaseHeld = false,
}) {
  const recovered = assertOrphanedWriterPause({
    authorization,
    deploymentLockOptions,
    evidence,
    heartbeat,
    journal,
    now,
    requireUncontended: false,
    runtime,
    state,
  })
  const heldLock = assertDeploymentLockHeld(recoveryDeploymentLock, deploymentLockOptions)
  assertSameDeploymentLockFile(state.deployment_lock, {
    device: heldLock.device,
    inode: heldLock.inode,
    path: heldLock.path,
    schema: heldLock.schema,
  })
  if (!adoptionLeaseHeld) {
    fail('orphan recovery must hold the adoption mutation lease')
  }
  resumeRuntime(runtime, recovered.entries, { journal, state })
  return recovered
}

export function loadAndAssertActiveWriterPause({
  deploymentLockOptions,
  environment,
  isLeaseContended = lockIsContended,
  now = new Date(),
  releaseBinding,
  resumePending = existsSync,
  runtime = systemRuntime(),
  target,
}) {
  const statePath = environment.SARA_DB_V1_RUNTIME_CONTROLLER_STATE_PATH
  const evidencePath = environment.SARA_DB_V1_WRITER_PAUSE_EVIDENCE_PATH
  const expectedEvidenceFileSha256 = environment.SARA_DB_V1_WRITER_PAUSE_EVIDENCE_FILE_SHA256
  if (
    !statePath ||
    !evidencePath ||
    !SHA256.test(expectedEvidenceFileSha256 ?? '') ||
    environment.SARA_DB_V1_ADOPTION_LEASE_TRANSACTION_ID === undefined
  ) {
    fail('active writer-pause state, evidence digest, and adoption lease are required')
  }
  const state = readProtectedJson(statePath, 0o600)
  const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
  validateEngagementJournal(journal, state, { requireComplete: true })
  const artifact = readProtectedJsonArtifact(evidencePath, 0o400)
  const heartbeat = readProtectedJson(controllerHeartbeatPath(statePath), 0o400)
  if (artifact.fileSha256 !== expectedEvidenceFileSha256) {
    fail('writer-pause evidence file digest differs at the mutation boundary')
  }
  const validatedEvidence = validateWriterPauseEvidence({
    document: artifact.document,
    now,
    releaseBinding,
    target,
  })
  if (
    validatedEvidence.transactionId !== state.transaction_id ||
    validatedEvidence.transactionId !== environment.SARA_DB_V1_ADOPTION_LEASE_TRANSACTION_ID ||
    canonicalJson(validatedEvidence.deploymentLock) !== canonicalJson(state.deployment_lock)
  ) {
    fail('adoption lease is not bound to the active writer-pause transaction')
  }
  const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
  if (!isLeaseContended(leasePath)) fail('adoption mutation lease is not held')
  if (resumePending(resumeRequestPath(statePath))) {
    fail('resume was requested before the adoption mutation boundary')
  }
  return assertActiveWriterPause({
    deploymentLockOptions,
    evidence: artifact.document,
    heartbeat,
    now,
    runtime,
    state,
  })
}

export function runAdoptionUnderLease({
  args,
  environment,
  executable = process.execPath,
  scriptPath,
  spawn = spawnSync,
}) {
  const statePath = environment.SARA_DB_V1_RUNTIME_CONTROLLER_STATE_PATH
  if (!statePath || !isAbsolute(scriptPath)) fail('shared adoption controller paths are required')
  const state = readProtectedJson(statePath, 0o600)
  validateTransactionState(state)
  assertDeploymentLockHeld(state.deployment_lock)
  const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
  if (existsSync(resumeRequestPath(statePath))) {
    fail('resume was requested before the adoption lease could be acquired')
  }
  const result = spawn(
    '/usr/bin/flock',
    ['--exclusive', '--nonblock', leasePath, executable, scriptPath, ...args],
    {
      env: {
        ...environment,
        SARA_DB_V1_ADOPTION_LEASE_TRANSACTION_ID: state.transaction_id,
      },
      stdio: 'inherit',
    }
  )
  if (result.status !== 0) fail('shared adoption lease is busy or the governed adoption failed')
}

export function invalidateWriterPauseEvidence(path, transactionId) {
  if (!isAbsolute(path) || !SHA256.test(transactionId))
    fail('writer-pause invalidation input is invalid')
  const invalidatedPath = `${path}.resumed-${transactionId}`
  renameSync(path, invalidatedPath)
  return invalidatedPath
}

const delay = (milliseconds) =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))

export function installSignalCleanup(cleanup, { processObject = process } = {}) {
  if (typeof cleanup !== 'function') fail('signal cleanup callback is required')
  let handled = false
  const handlers = new Map()
  for (const [signal, exitCode] of [
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    const handler = () => {
      if (handled) return
      handled = true
      try {
        cleanup()
      } catch (error) {
        processObject.stderr?.write?.(
          `[schema-v1-runtime-controller] ERROR: signal cleanup failed: ${error.message}\n`
        )
      }
      processObject.exit(exitCode)
    }
    handlers.set(signal, handler)
    processObject.once(signal, handler)
  }
  return () => {
    for (const [signal, handler] of handlers) processObject.removeListener(signal, handler)
  }
}

function runLockedController({ arguments: args, lockPath, nonblocking, transactionId }) {
  const result = spawnSync(
    '/usr/bin/flock',
    [
      '--exclusive',
      ...(nonblocking ? ['--nonblock'] : []),
      lockPath,
      process.execPath,
      fileURLToPath(import.meta.url),
      ...args,
    ],
    {
      env: {
        HOME: '/root',
        PATH: '/usr/bin:/bin',
        SARA_SCHEMA_V1_CONTROLLER_INTERNAL: transactionId,
        USER: 'root',
      },
      stdio: 'inherit',
    }
  )
  if (result.status !== 0) {
    fail(
      nonblocking
        ? `lock is busy or the locked controller failed: ${lockPath}`
        : `locked controller failed: ${lockPath}`
    )
  }
}

export function cleanupRuntimeUnderLease({
  evidencePath,
  leasePath,
  runLocked = runLockedController,
  statePath,
  transactionId,
}) {
  runLocked({
    arguments: [LOCKED_CLEANUP_COMMAND, '-', statePath, evidencePath],
    lockPath: leasePath,
    nonblocking: true,
    transactionId,
  })
}

export async function waitForResumeRequest({
  clock = Date.now,
  evidence,
  state,
  statePath,
  wait = delay,
  writeHeartbeat = replaceProtectedJson,
}) {
  const requestPath = resumeRequestPath(statePath)
  const heartbeatPath = controllerHeartbeatPath(statePath)
  const expiresAt = Date.parse(evidence.expires_at)
  while (clock() <= expiresAt) {
    if (existsSync(requestPath)) return requestPath
    writeHeartbeat(
      heartbeatPath,
      buildControllerHeartbeat({ evidence, observedAt: new Date(), state }),
      0o400
    )
    await wait(HEARTBEAT_INTERVAL_MS)
  }
  return null
}

function invalidateControllerArtifacts({ evidencePath, leasePath, statePath, transactionId }) {
  if (existsSync(evidencePath)) invalidateWriterPauseEvidence(evidencePath, transactionId)
  const journalPath = engagementJournalPath(statePath)
  if (existsSync(journalPath)) {
    renameSync(journalPath, `${journalPath}.resumed-${transactionId}`)
  }
  const heartbeatPath = controllerHeartbeatPath(statePath)
  if (existsSync(heartbeatPath)) {
    renameSync(heartbeatPath, `${heartbeatPath}.resumed-${transactionId}`)
  }
  if (existsSync(leasePath)) renameSync(leasePath, `${leasePath}.resumed-${transactionId}`)
  if (existsSync(statePath)) renameSync(statePath, `${statePath}.resumed-${transactionId}`)
}

export async function main(argv = process.argv.slice(2), runtime = systemRuntime()) {
  if (process.getuid() !== 0)
    fail('runtime controller must execute from its reviewed root boundary')
  const [command, authorizationPath, statePath, evidencePath] = argv
  if (command === 'pause') {
    if (!authorizationPath || !statePath || !evidencePath) {
      fail('usage: pause <authorization> <state> <evidence>')
    }
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command,
    })
    inspectDeploymentLock()
    runLockedController({
      arguments: [LOCKED_PAUSE_COMMAND, authorizationPath, statePath, evidencePath],
      lockPath: DEPLOYMENT_LOCK_PATH,
      nonblocking: true,
      transactionId: authorization.transaction_id,
    })
    return
  }
  if (command === LOCKED_PAUSE_COMMAND) {
    if (!authorizationPath || !statePath || !evidencePath) fail('invalid locked pause invocation')
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'pause',
    })
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== authorization.transaction_id) {
      fail('locked pause transaction marker differs')
    }
    const deploymentLock = activeDeploymentLockIdentity(inspectDeploymentLock())
    assertDeploymentLockHeld(deploymentLock)
    const leasePath = createAdoptionLease(statePath)
    const entries = captureRuntimeState(runtime, authorization.target)
    const state = buildTransactionState(authorization, entries, deploymentLock)
    writeProtectedJson(statePath, state)
    const journalPath = engagementJournalPath(statePath)
    let journal = buildEngagementJournal(state)
    writeProtectedJson(journalPath, journal)
    let cleanupRequired = true
    const cleanup = () => {
      if (!cleanupRequired) return
      cleanupRuntimeUnderLease({
        evidencePath,
        leasePath,
        statePath,
        transactionId: authorization.transaction_id,
      })
      cleanupRequired = false
    }
    const removeSignalCleanup = installSignalCleanup(cleanup)
    try {
      const record = (phase, step) => {
        journal = recordEngagementJournalEvent({ journal, phase, state, step })
        replaceProtectedJson(journalPath, journal, 0o600)
      }
      engageReconnectFence(runtime, entries, {
        afterStep: (step) => record('after', step),
        beforeStep: (step) => record('before', step),
        rollbackOnFailure: false,
      })
      validateEngagementJournal(journal, state, { requireComplete: true })
      const fenceEngagedAt = new Date()
      assertReconnectFence(runtime, entries)
      const evidence = buildWriterPauseEvidence({
        authorization,
        deploymentLock,
        fenceEngagedAt,
        observedAt: new Date(),
      })
      writeProtectedJson(evidencePath, evidence, 0o400)
      const requestPath = await waitForResumeRequest({ evidence, state, statePath })
      if (requestPath === null) {
        cleanupRequired = false
        fail('bounded writer-pause lifetime ended; authorized orphan recovery is required')
      }
      runLockedController({
        arguments: [LOCKED_RESUME_COMMAND, requestPath, statePath, evidencePath],
        lockPath: leasePath,
        nonblocking: false,
        transactionId: authorization.transaction_id,
      })
      cleanupRequired = false
    } catch (error) {
      try {
        cleanup()
      } catch (cleanupError) {
        fail(
          `${error.message}; fence remains active because safe cleanup failed: ${cleanupError.message}`
        )
      }
      throw error
    } finally {
      removeSignalCleanup()
    }
    return
  }
  if (command === LOCKED_CLEANUP_COMMAND) {
    if (!statePath || !evidencePath) fail('invalid locked cleanup invocation')
    const state = readProtectedJson(statePath, 0o600)
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== state.transaction_id) {
      fail('locked cleanup transaction marker differs')
    }
    const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
    const entries = assertRecoverableRuntimeState(runtime, state, journal)
    assertDeploymentLockHeld(state.deployment_lock)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    if (!lockIsContended(leasePath)) fail('locked cleanup does not hold the adoption lease')
    resumeRuntime(runtime, entries, { journal, state })
    invalidateControllerArtifacts({
      evidencePath,
      leasePath,
      statePath,
      transactionId: state.transaction_id,
    })
    return
  }
  if (command === 'resume') {
    if (!authorizationPath || !statePath || !evidencePath) {
      fail('usage: resume <authorization> <state> <evidence>')
    }
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command,
    })
    const state = readProtectedJson(statePath, 0o600)
    validateTransactionState(state, authorization)
    validateEngagementJournal(readProtectedJson(engagementJournalPath(statePath), 0o600), state, {
      requireComplete: true,
    })
    assertDeploymentLockHeld(state.deployment_lock)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    runLockedController({
      arguments: [WRITE_RESUME_REQUEST_COMMAND, authorizationPath, statePath, evidencePath],
      lockPath: leasePath,
      nonblocking: true,
      transactionId: authorization.transaction_id,
    })
    while (existsSync(evidencePath) && Date.now() <= Date.parse(authorization.expires_at)) {
      await delay(100)
    }
    if (existsSync(evidencePath))
      fail('resume request was not completed before authorization expiry')
    return
  }
  if (command === WRITE_RESUME_REQUEST_COMMAND) {
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'resume',
    })
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== authorization.transaction_id) {
      fail('resume-request transaction marker differs')
    }
    const state = readProtectedJson(statePath, 0o600)
    validateTransactionState(state, authorization)
    validateEngagementJournal(readProtectedJson(engagementJournalPath(statePath), 0o600), state, {
      requireComplete: true,
    })
    assertDeploymentLockHeld(state.deployment_lock)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    if (!lockIsContended(leasePath)) fail('resume request does not hold the adoption lease')
    writeProtectedJson(resumeRequestPath(statePath), authorization, 0o400)
    return
  }
  if (command === LOCKED_RESUME_COMMAND) {
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'resume',
    })
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== authorization.transaction_id) {
      fail('locked resume transaction marker differs')
    }
    const state = readProtectedJson(statePath, 0o600)
    const entries = validateTransactionState(state, authorization)
    validateEngagementJournal(readProtectedJson(engagementJournalPath(statePath), 0o600), state, {
      requireComplete: true,
    })
    assertDeploymentLockHeld(state.deployment_lock)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    if (!lockIsContended(leasePath)) fail('locked resume does not hold the adoption lease')
    assertReconnectFence(runtime, entries)
    const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
    validateEngagementJournal(journal, state, { requireComplete: true })
    resumeRuntime(runtime, entries, { journal, state })
    invalidateControllerArtifacts({
      evidencePath,
      leasePath,
      statePath,
      transactionId: authorization.transaction_id,
    })
    renameSync(authorizationPath, `${authorizationPath}.applied-${authorization.transaction_id}`)
    return
  }
  if (command === 'recover-orphan') {
    if (!authorizationPath || !statePath || !evidencePath) {
      fail('usage: recover-orphan <resume-authorization> <state> <evidence>')
    }
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'resume',
    })
    const state = readProtectedJson(statePath, 0o600)
    const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
    const evidence = readOptionalProtectedJson(evidencePath, 0o400)
    const heartbeat = readOptionalProtectedJson(controllerHeartbeatPath(statePath), 0o400)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    assertOrphanedWriterPause({
      adoptionLeaseContended: lockIsContended(leasePath),
      authorization,
      evidence,
      heartbeat,
      journal,
      runtime,
      state,
    })
    inspectDeploymentLock()
    runLockedController({
      arguments: [LOCKED_RECOVER_ORPHAN_COMMAND, authorizationPath, statePath, evidencePath],
      lockPath: DEPLOYMENT_LOCK_PATH,
      nonblocking: true,
      transactionId: authorization.transaction_id,
    })
    return
  }
  if (command === LOCKED_RECOVER_ORPHAN_COMMAND) {
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'resume',
    })
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== authorization.transaction_id) {
      fail('locked orphan recovery transaction marker differs')
    }
    const state = readProtectedJson(statePath, 0o600)
    const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
    const evidence = readOptionalProtectedJson(evidencePath, 0o400)
    const heartbeat = readOptionalProtectedJson(controllerHeartbeatPath(statePath), 0o400)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    assertOrphanedWriterPause({
      adoptionLeaseContended: lockIsContended(leasePath),
      authorization,
      evidence,
      heartbeat,
      journal,
      requireUncontended: false,
      runtime,
      state,
    })
    runLockedController({
      arguments: [LOCKED_RECOVER_ORPHAN_LEASE_COMMAND, authorizationPath, statePath, evidencePath],
      lockPath: leasePath,
      nonblocking: true,
      transactionId: authorization.transaction_id,
    })
    return
  }
  if (command === LOCKED_RECOVER_ORPHAN_LEASE_COMMAND) {
    const authorization = validateAuthorization(readProtectedJson(authorizationPath, 0o400), {
      command: 'resume',
    })
    if (process.env.SARA_SCHEMA_V1_CONTROLLER_INTERNAL !== authorization.transaction_id) {
      fail('locked orphan recovery transaction marker differs')
    }
    const state = readProtectedJson(statePath, 0o600)
    const journal = readProtectedJson(engagementJournalPath(statePath), 0o600)
    const evidence = readOptionalProtectedJson(evidencePath, 0o400)
    const heartbeat = readOptionalProtectedJson(controllerHeartbeatPath(statePath), 0o400)
    const leasePath = validateLeaseFile(adoptionLeasePath(statePath))
    if (!lockIsContended(leasePath)) fail('orphan recovery does not hold the adoption lease')
    const recoveryDeploymentLock = activeDeploymentLockIdentity(inspectDeploymentLock())
    recoverOrphanedRuntime({
      adoptionLeaseHeld: true,
      authorization,
      evidence,
      heartbeat,
      journal,
      recoveryDeploymentLock,
      runtime,
      state,
    })
    invalidateControllerArtifacts({
      evidencePath,
      leasePath,
      statePath,
      transactionId: authorization.transaction_id,
    })
    renameSync(authorizationPath, `${authorizationPath}.applied-${authorization.transaction_id}`)
    return
  }
  fail('usage: schema-v1-runtime-controller.mjs <pause|resume|recover-orphan> ...')
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
if (invoked) {
  main().catch((error) => {
    process.stderr.write(`[schema-v1-runtime-controller] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
