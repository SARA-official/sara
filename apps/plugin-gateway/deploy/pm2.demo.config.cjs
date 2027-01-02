'use strict'

/**
 * PM2 app entry for the plugin gateway on Demo (`sara-plugin-gateway-demo`).
 *
 * Same shape and guarantees as `pm2.dev-preview.config.cjs`, bound to Demo's values: loopback
 * `127.0.0.1:3043` (3042 belongs to dev-preview on the same host), public origin
 * `https://plugins-dev.hosted-sara.example` by default, product origin `https://demo.hosted-sara.example` (the only one allowed
 * to bootstrap), Demo's API-only Core over loopback on `3011`, and the UI content root
 * `/srv/sara/.sara-plugin-ui-content/demo` — which must be the literal same directory Demo Core
 * reads as `SARA_PLUGIN_UI_CONTENT_ROOT`, and which
 * `scripts/plugin-platform/publish-plugin-ui-content.mjs` fills. Demo has no immutable release
 * directory: the process runs from the Demo tree itself (`readlink -f /srv/sara/sara-demo`), built
 * there with `pnpm --filter @sara/plugin-gateway build`.
 *
 * This file names environment keys only. The one secret, `PLUGIN_GATEWAY_CORE_TOKEN`, is read at
 * `pm2 start` time from a root-private env file (`SARA_PLUGIN_GATEWAY_ENV_FILE`, default below;
 * owner root, mode 0600/0400), filtered to the gateway's own key names, and handed to PM2 with
 * `filter_env: true`, so nothing the operator's shell carries reaches the process. The gateway
 * origin is read from `DEMO_PLUGIN_GATEWAY_ORIGIN` in the canonical Demo environment snapshot, the
 * same file the runtime renderer uses for Core and Web. Only exact approved origins are accepted.
 *
 * Usage (on the host):
 *
 *   SARA_PLUGIN_GATEWAY_DEMO_TREE=$(readlink -f /srv/sara/sara-demo) \
 *     pm2 start "$(readlink -f /srv/sara/sara-demo)/apps/plugin-gateway/deploy/pm2.demo.config.cjs"
 *
 * `SARA_DEMO_ENV_FILE`, when set, must be the same path used by the Demo runtime renderer. The
 * default path is read from `ops/demo/runtime.contract.json`.
 *
 * Nothing here starts, reloads or reads anything when merely required without
 * `SARA_PLUGIN_GATEWAY_DEMO_TREE` (as the tests do).
 */
const { lstatSync, readFileSync, realpathSync, statSync } = require('node:fs')
const { isAbsolute, join, resolve } = require('node:path')

const PROCESS_NAME = 'sara-plugin-gateway-demo'
const DEFAULT_ENV_FILE = '/srv/sara/sara-demo-dev/.env.plugin-gateway.demo.local'
const NODE_BINARY = '/root/.nvm/versions/node/v22.22.0/bin/node'
const UI_CONTENT_ROOT = '/srv/sara/.sara-plugin-ui-content/demo'
const DEFAULT_PUBLIC_ORIGIN = 'https://plugins-dev.hosted-sara.example'
const PUBLIC_ORIGIN_KEY = 'DEMO_PLUGIN_GATEWAY_ORIGIN'
const ALLOWED_PUBLIC_ORIGINS = Object.freeze([
  DEFAULT_PUBLIC_ORIGIN,
  'https://plugins-demo.hosted-sara.example',
])

/** Keys the operator's env file must provide (values are never part of this repository). */
const REQUIRED_KEYS = ['PLUGIN_GATEWAY_CORE_TOKEN']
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
  PLUGIN_GATEWAY_LISTEN_PORT: '3043',
  PLUGIN_GATEWAY_PUBLIC_ORIGIN: DEFAULT_PUBLIC_ORIGIN,
  PLUGIN_GATEWAY_PRODUCT_ORIGINS: 'https://demo.hosted-sara.example',
  PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:3011',
  PLUGIN_GATEWAY_ASSET_ROOT: UI_CONTENT_ROOT,
}

const fail = (message) => {
  throw new Error(`${PROCESS_NAME}: ${message}`)
}

/** Reads only the canonical gateway origin from Demo's protected environment snapshot. */
const readDemoPublicOrigin = (demoTree, environment, fs) => {
  const contractPath = join(demoTree, 'ops/demo/runtime.contract.json')
  let contract
  try {
    contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'))
  } catch {
    fail('Demo runtime contract cannot be read')
  }

  const contractEnvFile = contract?.secret_material?.environment
  if (typeof contractEnvFile !== 'string' || !isAbsolute(contractEnvFile)) {
    fail('Demo runtime contract must name an absolute environment snapshot path')
  }
  const envFile = environment.SARA_DEMO_ENV_FILE ?? contractEnvFile
  if (!isAbsolute(envFile)) fail('SARA_DEMO_ENV_FILE must be an absolute path')
  if (resolve(envFile) !== resolve(contractEnvFile)) {
    fail('SARA_DEMO_ENV_FILE must match the Demo runtime contract')
  }

  const canonicalEnvFile = resolve(contractEnvFile)
  const link = fs.lstatSync(canonicalEnvFile)
  if (link.isSymbolicLink()) fail('Demo environment snapshot must not be a symbolic link')
  if (fs.realpathSync(canonicalEnvFile) !== canonicalEnvFile) {
    fail('Demo environment snapshot must not traverse a symbolic-link parent')
  }
  const stat = fs.statSync(canonicalEnvFile)
  if (!stat.isFile()) fail('Demo environment snapshot is not a regular file')
  if (stat.uid !== 0) fail('Demo environment snapshot must be owned by root')
  if ((stat.mode & 0o777) !== 0o600) fail('Demo environment snapshot must have mode 0600')

  let text
  try {
    text = fs.readFileSync(canonicalEnvFile, 'utf8')
  } catch {
    fail('Demo environment snapshot cannot be read')
  }

  const seen = new Set()
  let publicOrigin
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('export ')) {
      fail(`Demo environment snapshot must not contain shell syntax (line ${index + 1})`)
    }
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(rawLine)
    if (match === null) fail(`Demo environment snapshot has an invalid entry (line ${index + 1})`)
    const [, key, value] = match
    if (seen.has(key)) fail(`Demo environment snapshot duplicates ${key}`)
    seen.add(key)
    if (key === PUBLIC_ORIGIN_KEY) publicOrigin = value
  }

  if (publicOrigin === undefined) fail(`Demo environment snapshot is missing ${PUBLIC_ORIGIN_KEY}`)
  if (!ALLOWED_PUBLIC_ORIGINS.includes(publicOrigin)) {
    fail(`${PUBLIC_ORIGIN_KEY} must be one of the approved exact Demo gateway origins`)
  }
  return publicOrigin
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
 * Builds the PM2 ecosystem object. `environment` is the invoking shell's environment; only the
 * Demo tree and gateway/private env-file locators are read from it. The gateway origin comes from
 * the same Demo snapshot Core and Web use. `fs` is injectable for tests.
 */
const buildGatewayPm2Config = (
  environment,
  fs = { lstatSync, readFileSync, realpathSync, statSync }
) => {
  const demoTree = environment.SARA_PLUGIN_GATEWAY_DEMO_TREE ?? ''
  if (!isAbsolute(demoTree)) fail('SARA_PLUGIN_GATEWAY_DEMO_TREE must be an absolute path')
  const publicOrigin = readDemoPublicOrigin(demoTree, environment, fs)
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
        args: [join(demoTree, 'apps/plugin-gateway/dist/main.cjs')],
        cwd: join(demoTree, 'apps/plugin-gateway'),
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
          PLUGIN_GATEWAY_PUBLIC_ORIGIN: publicOrigin,
        },
      },
    ],
  }
}

module.exports = {
  buildGatewayPm2Config,
  PROCESS_NAME,
  REQUIRED_KEYS,
  OPTIONAL_KEYS,
  BOUND_VALUES,
  DEFAULT_PUBLIC_ORIGIN,
  PUBLIC_ORIGIN_KEY,
  ALLOWED_PUBLIC_ORIGINS,
  UI_CONTENT_ROOT,
}

if (process.env.SARA_PLUGIN_GATEWAY_DEMO_TREE !== undefined) {
  // Loaded by `pm2 start <this file>` with the Demo tree locator set: PM2 reads `apps` from the export.
  module.exports.apps = buildGatewayPm2Config(process.env).apps
}
