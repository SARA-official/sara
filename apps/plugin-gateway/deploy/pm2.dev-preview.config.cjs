'use strict'

/**
 * PM2 app entry for the plugin gateway on dev-preview (`sara-plugin-gateway-dev-preview`).
 *
 * Operating values bound by the owner decision
 * `decision:PLG:plugin-gateway-betriebswerte-zu-deiner-a-a01c5423` (option `bind-values`):
 * loopback `127.0.0.1:3042`, public origin `https://plugins-dev.hosted-sara.example`, product origin
 * `https://dev.hosted-sara.example` (the only one allowed to bootstrap), Core over loopback on
 * the dev-preview Core port `3041`, built by dev CD into the immutable dev-preview release directory.
 * dev-preview only; App stays reserved and has no entry.
 *
 * This file names environment keys only. Every value, including the secret
 * `PLUGIN_GATEWAY_CORE_TOKEN`, is read at `pm2 start` time from a root-private env file
 * (`SARA_PLUGIN_GATEWAY_ENV_FILE`, default below; owner root, mode 0600/0400), filtered to the
 * gateway's own key names, and handed to PM2 with `filter_env: true`, so nothing the operator's
 * shell carries (DATABASE_URL, SUPABASE_*, ...) reaches the process. The gateway refuses to start
 * (exit 78) on any secret-shaped key other than its own, so a leak fails loudly, not silently.
 *
 * Usage (the maintainer, on the host; the release directory is the current dev-preview release):
 *
 *   SARA_PLUGIN_GATEWAY_RELEASE_DIR=/srv/sara/.sara-releases/dev-preview/<sha>/<transaction> \
 *     pm2 start <release>/apps/plugin-gateway/deploy/pm2.dev-preview.config.cjs
 *
 * Nothing here starts, reloads or reads anything when merely required without
 * `SARA_PLUGIN_GATEWAY_RELEASE_DIR` (as the tests do): the builder is exported and `apps` is computed
 * only when that locator is set.
 */
const { readFileSync, statSync } = require('node:fs')
const { isAbsolute, join } = require('node:path')

const PROCESS_NAME = 'sara-plugin-gateway-dev-preview'
const DEFAULT_ENV_FILE = '/srv/sara/sara-dev/.env.plugin-gateway.local'
const NODE_BINARY = '/root/.nvm/versions/node/v22.22.0/bin/node'

/** Keys the operator's env file must provide (values are never part of this repository). */
const REQUIRED_KEYS = ['PLUGIN_GATEWAY_CORE_TOKEN', 'PLUGIN_GATEWAY_ASSET_ROOT']
/** Optional tuning keys the env file may provide (see the README's environment contract). */
const OPTIONAL_KEYS = [
  'PLUGIN_GATEWAY_CORE_TIMEOUT_MS',
  'PLUGIN_GATEWAY_MAX_ASSET_BYTES',
  'PLUGIN_GATEWAY_MAX_BODY_BYTES',
  'PLUGIN_GATEWAY_MAX_HEADER_BYTES',
  'PLUGIN_GATEWAY_MAX_HEADER_COUNT',
  'PLUGIN_GATEWAY_RATE_LIMIT_BURST',
  'PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND',
  'PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS',
]
/** Bound operating values. Fixed here so the env file cannot move the gateway off them. */
const BOUND_VALUES = {
  PLUGIN_GATEWAY_LISTEN_HOST: '127.0.0.1',
  PLUGIN_GATEWAY_LISTEN_PORT: '3042',
  PLUGIN_GATEWAY_PUBLIC_ORIGIN: 'https://plugins-dev.hosted-sara.example',
  PLUGIN_GATEWAY_PRODUCT_ORIGINS: 'https://dev.hosted-sara.example',
  PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:3041',
}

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
 * `SARA_PLUGIN_GATEWAY_*` locator keys are read from it); `fs` is injectable for tests.
 */
const buildGatewayPm2Config = (environment, fs = { readFileSync, statSync }) => {
  const releaseDir = environment.SARA_PLUGIN_GATEWAY_RELEASE_DIR ?? ''
  if (!isAbsolute(releaseDir)) fail('SARA_PLUGIN_GATEWAY_RELEASE_DIR must be an absolute path')
  const envFile = environment.SARA_PLUGIN_GATEWAY_ENV_FILE ?? DEFAULT_ENV_FILE
  if (!isAbsolute(envFile)) fail('SARA_PLUGIN_GATEWAY_ENV_FILE must be an absolute path')

  const stat = fs.statSync(envFile)
  if (!stat.isFile()) fail('env file is not a regular file')
  if (stat.uid !== 0) fail('env file must be owned by root')
  if ((stat.mode & 0o077) !== 0) fail('env file must not be group- or world-accessible')

  const values = parseEnvFile(fs.readFileSync(envFile, 'utf8'))
  const allowed = new Set([...REQUIRED_KEYS, ...OPTIONAL_KEYS])
  for (const key of values.keys()) {
    if (Object.hasOwn(BOUND_VALUES, key)) fail(`${key} is bound and must not be in the env file`)
    if (!allowed.has(key)) fail(`env file carries a key the gateway does not own: ${key}`)
  }
  for (const key of REQUIRED_KEYS) {
    if ((values.get(key) ?? '') === '') fail(`env file must set ${key}`)
  }

  return {
    apps: [
      {
        name: PROCESS_NAME,
        script: NODE_BINARY,
        args: [join(releaseDir, 'apps/plugin-gateway/dist/main.cjs')],
        cwd: join(releaseDir, 'apps/plugin-gateway'),
        interpreter: 'none',
        exec_mode: 'fork',
        instances: 1,
        autorestart: true,
        kill_timeout: 15000,
        filter_env: true,
        env: {
          NODE_ENV: 'production',
          ...Object.fromEntries(values),
          ...BOUND_VALUES,
        },
      },
    ],
  }
}

module.exports = { buildGatewayPm2Config, PROCESS_NAME, REQUIRED_KEYS, OPTIONAL_KEYS, BOUND_VALUES }

if (process.env.SARA_PLUGIN_GATEWAY_RELEASE_DIR !== undefined) {
  // Loaded by `pm2 start <this file>` with the release locator set: PM2 reads `apps` from the export.
  module.exports.apps = buildGatewayPm2Config(process.env).apps
}
