'use strict'

/**
 * PM2 app entry for the plugin runner service on dev-preview (`sara-plugin-runner-dev-preview`),
 * TD-046 S3: the runner as its own process, pulling claims from the dev-preview Core
 * (`sara-core-dev-preview`, loopback `127.0.0.1:3041`) over the runner RPC, built by dev CD into
 * the immutable dev-preview release directory. dev-preview only; App has no entry.
 *
 * IDENTITY GAP (stated, not hidden): PM2 runs this process as root (decision D2), and every plugin
 * child it spawns runs as root too. What S3 removes is Core's secrets from the runner's memory and
 * environment; a root process can still read them from disk. Dedicated OS identities and a systemd
 * unit are TD-046 S4.
 *
 * This file names environment keys only. Every value, including the secret
 * `PLUGIN_RUNNER_CORE_TOKEN`, is read at `pm2 start` time from a root-private env file
 * (`SARA_PLUGIN_RUNNER_ENV_FILE`, default below; owner root, mode 0600/0400), filtered to the
 * runner's own key names, and handed to PM2 with `filter_env: true`, so nothing the operator's shell
 * carries (DATABASE_URL, SUPABASE_*, ...) reaches the process. The runner refuses to start (exit 78)
 * on any secret-shaped key other than its own token, so a leak fails loudly, not silently.
 *
 * Shutdown: PM2 sends SIGTERM (`kill_signal`) to the runner ONLY (`treekill: false`: the runner's
 * plugin children must not receive the signal before the runner has drained them). The runner stops
 * claiming, drains running attempts for PLUGIN_RUNNER_DRAIN_TIMEOUT_MS, cancels what is left with
 * `system_shutdown` and waits PLUGIN_RUNNER_CANCEL_GRACE_MS for those commits -- both bound here so
 * their sum stays below `kill_timeout`, after which PM2 sends SIGKILL.
 *
 * Usage (the maintainer, on the host; the release directory is the current dev-preview release):
 *
 *   SARA_PLUGIN_RUNNER_RELEASE_DIR=/srv/sara/.sara-releases/dev-preview/<sha>/<transaction> \
 *     pm2 start <release>/apps/plugin-runner/deploy/pm2.dev-preview.config.cjs
 *
 * Nothing here starts, reloads or reads anything when merely required without
 * `SARA_PLUGIN_RUNNER_RELEASE_DIR` (as the tests do): the builder is exported and `apps` is computed
 * only when that locator is set.
 */
const { readFileSync, statSync } = require('node:fs')
const { isAbsolute, join } = require('node:path')

const PROCESS_NAME = 'sara-plugin-runner-dev-preview'
const DEFAULT_ENV_FILE = '/srv/sara/sara-dev/.env.plugin-runner.local'
const NODE_BINARY = '/root/.nvm/versions/node/v22.22.0/bin/node'
const KILL_TIMEOUT_MS = 40000
const DRAIN_TIMEOUT_MS = 25000
const CANCEL_GRACE_MS = 10000

/** Keys the operator's env file must provide (values are never part of this repository). */
const REQUIRED_KEYS = ['PLUGIN_RUNNER_CORE_TOKEN']
/** Optional keys the env file may provide (see the README's environment contract). */
const OPTIONAL_KEYS = [
  'PLUGIN_RUNNER_SCRATCH_ROOT',
  'PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS',
  'PLUGIN_RUNNER_IDLE_POLL_MS',
  'PLUGIN_RUNNER_CORE_TIMEOUT_MS',
  'PLUGIN_RUNNER_MEMORY_LIMIT_MB',
  'PLUGIN_RUNNER_LEASE_DURATION_MS',
  'PLUGIN_RUNNER_LEASE_RENEWAL_MS',
  'SARA_PLUGIN_CHILD_CONTAINMENT',
  'SARA_PLUGIN_CHILD_CONTAINMENT_OWNER',
  // TD-046 S4 key; under PM2 (root, no delegated service cgroup) the runner refuses it at start.
  'PLUGIN_RUNNER_CHILD_USER',
]
/** Bound operating values. Fixed here so the env file cannot move the runner off them. */
const BOUND_VALUES = {
  PLUGIN_RUNNER_ID: '00000000-0000-4000-8000-00000000d012',
  PLUGIN_RUNNER_CORE_BASE_URL: 'http://127.0.0.1:3041',
  PLUGIN_RUNNER_DRAIN_TIMEOUT_MS: String(DRAIN_TIMEOUT_MS),
  PLUGIN_RUNNER_CANCEL_GRACE_MS: String(CANCEL_GRACE_MS),
}
/** Derived from the release directory: the plugin bundles that release built. */
const DERIVED_KEYS = ['PLUGIN_RUNNER_BUNDLE_ROOT']

const fail = (message) => {
  throw new Error(`${PROCESS_NAME}: ${message}`)
}

/** Parses `KEY=VALUE` lines; blank lines and `#` comments are skipped. Never echoes a value. */
const parseEnvFile = (text) => {
  const values = new Map()
  for (const [index, rawLine] of text.split('\n').entries()) {
    const line = rawLine.replace(/\r$/u, '')
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line)
    if (match === null) fail(`env file line ${index + 1} is not KEY=VALUE`)
    if (values.has(match[1])) fail(`env file sets ${match[1]} twice`)
    values.set(match[1], match[2])
  }
  return values
}

/**
 * Builds the PM2 ecosystem object. `environment` is the invoking shell's environment (only the two
 * `SARA_PLUGIN_RUNNER_*` locator keys are read from it); `fs` is injectable for tests.
 */
const buildRunnerPm2Config = (environment, fs = { readFileSync, statSync }) => {
  const releaseDir = environment.SARA_PLUGIN_RUNNER_RELEASE_DIR ?? ''
  if (!isAbsolute(releaseDir)) fail('SARA_PLUGIN_RUNNER_RELEASE_DIR must be an absolute path')
  const envFile = environment.SARA_PLUGIN_RUNNER_ENV_FILE ?? DEFAULT_ENV_FILE
  if (!isAbsolute(envFile)) fail('SARA_PLUGIN_RUNNER_ENV_FILE must be an absolute path')

  const stat = fs.statSync(envFile)
  if (!stat.isFile()) fail('env file is not a regular file')
  if (stat.uid !== 0) fail('env file must be owned by root')
  if ((stat.mode & 0o077) !== 0) fail('env file must not be group- or world-accessible')

  const values = parseEnvFile(fs.readFileSync(envFile, 'utf8'))
  const allowed = new Set([...REQUIRED_KEYS, ...OPTIONAL_KEYS])
  for (const key of values.keys()) {
    if (Object.hasOwn(BOUND_VALUES, key) || DERIVED_KEYS.includes(key)) {
      fail(`${key} is bound and must not be in the env file`)
    }
    if (!allowed.has(key)) fail(`env file carries a key the runner does not own: ${key}`)
  }
  for (const key of REQUIRED_KEYS) {
    if ((values.get(key) ?? '') === '') fail(`env file must set ${key}`)
  }

  return {
    apps: [
      {
        name: PROCESS_NAME,
        script: NODE_BINARY,
        args: [join(releaseDir, 'apps/plugin-runner/dist/main.cjs')],
        cwd: join(releaseDir, 'apps/plugin-runner'),
        interpreter: 'none',
        exec_mode: 'fork',
        instances: 1,
        autorestart: true,
        kill_signal: 'SIGTERM',
        kill_timeout: KILL_TIMEOUT_MS,
        treekill: false,
        filter_env: true,
        env: {
          NODE_ENV: 'production',
          ...Object.fromEntries(values),
          ...BOUND_VALUES,
          PLUGIN_RUNNER_BUNDLE_ROOT: join(releaseDir, 'plugins'),
        },
      },
    ],
  }
}

module.exports = {
  buildRunnerPm2Config,
  PROCESS_NAME,
  REQUIRED_KEYS,
  OPTIONAL_KEYS,
  BOUND_VALUES,
  DERIVED_KEYS,
  KILL_TIMEOUT_MS,
}

if (process.env.SARA_PLUGIN_RUNNER_RELEASE_DIR !== undefined) {
  // Loaded by `pm2 start <this file>` with the release locator set: PM2 reads `apps` from the export.
  module.exports.apps = buildRunnerPm2Config(process.env).apps
}
