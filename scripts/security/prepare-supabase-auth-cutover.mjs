#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto'
import { basename, join, resolve } from 'node:path'

const CUTOVER_ROOT = '/srv/sara/.sara-supabase-auth-cutovers'
const REQUIRED_CONTAINERS = [
  'supabase_auth_web',
  'supabase_rest_web',
  'supabase_realtime_web',
  'supabase_storage_web',
  'supabase_kong_web',
  'supabase_studio_web',
  'supabase_edge_runtime_web',
]
const ENV_FILES = [
  '/srv/sara/sara/.env',
  '/srv/sara/sara/apps/core/.env',
  '/srv/sara/sara/apps/web/.env.local',
]
const PUBLISHABLE_KEY_PREFIX = ['sb', 'publishable', ''].join('_')
const SECRET_KEY_PREFIX = ['sb', 'secret', ''].join('_')

function fail(message) {
  process.stderr.write(`[supabase-auth-cutover] ERROR: ${message}\n`)
  process.exit(1)
}

function assertRoot() {
  if (process.getuid?.() !== 0) fail('must run as root')
}

function parseEnv(source) {
  const result = {}
  for (const line of source.split(/\r?\n/u)) {
    if (!line || /^\s*#/u.test(line)) continue
    const separator = line.indexOf('=')
    if (separator < 1) continue
    const key = line.slice(0, separator).trim()
    let value = line.slice(separator + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value
  }
  return result
}

function containerInspect(name) {
  try {
    return JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0]
  } catch {
    fail(`required container is unavailable: ${name}`)
  }
}

function containerEnv(inspect) {
  return Object.fromEntries(
    (inspect.Config.Env ?? []).map((entry) => {
      const separator = entry.indexOf('=')
      return [entry.slice(0, separator), entry.slice(separator + 1)]
    })
  )
}

function setContainerEnv(inspect, updates, removals = []) {
  const env = containerEnv(inspect)
  for (const key of removals) delete env[key]
  Object.assign(env, updates)
  inspect.Config.Env = Object.entries(env).map(([key, value]) => `${key}=${value}`)
}

function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signHs256(payload, secret, kid) {
  const header = { alg: 'HS256', typ: 'JWT', ...(kid ? { kid } : {}) }
  const body = `${base64urlJson(header)}.${base64urlJson(payload)}`
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

function signEs256(payload, privateKey, kid) {
  const body = `${base64urlJson({ alg: 'ES256', typ: 'JWT', kid })}.${base64urlJson(payload)}`
  const signature = sign('SHA256', Buffer.from(body), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${body}.${signature}`
}

function decodePayload(token) {
  const parts = token.split('.')
  if (parts.length !== 3) fail('active runtime contains an invalid JWT-shaped key')
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
}

function opaqueKey(prefix) {
  const random = randomBytes(17).toString('base64url').slice(0, 22)
  const intermediate = `${prefix}${random}`
  const checksum = createHash('sha256')
    .update(`supabase-self-hosted|${intermediate}`)
    .digest('base64url')
    .slice(0, 8)
  return `${intermediate}_${checksum}`
}

function signingMaterial(activeAuthKeys, activeKongCommand, activeLegacyAnon, activeLegacyService) {
  const oldEc = activeAuthKeys.find((key) => key.kty === 'EC')
  const oldOct = activeAuthKeys.find((key) => key.kty === 'oct')
  if (!oldEc || !oldOct) fail('active Auth key set must contain EC and oct verification keys')
  if (oldEc.d) fail('active Auth EC key unexpectedly contains private material')

  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const exported = privateKey.export({ format: 'jwk' })
  const kid = randomUUID()
  const symmetricKid = randomUUID()
  const newSecret = randomBytes(64).toString('base64url')
  const newPrivateEc = {
    kty: 'EC',
    kid,
    use: 'sig',
    key_ops: ['sign', 'verify'],
    alg: 'ES256',
    ext: true,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
    d: exported.d,
  }
  const newPublicEc = { ...newPrivateEc, key_ops: ['verify'] }
  delete newPublicEc.d
  const newOct = {
    kty: 'oct',
    kid: symmetricKid,
    k: Buffer.from(newSecret).toString('base64url'),
    alg: 'HS256',
  }
  const oldVerifierOct = { ...oldOct, key_ops: ['verify'] }

  const candidates = activeKongCommand.match(/eyJ[A-Za-z0-9._-]+/gu) ?? []
  const currentInternalByRole = new Map()
  for (const token of candidates) {
    try {
      const payload = decodePayload(token)
      if (payload.role === 'anon' || payload.role === 'service_role') {
        currentInternalByRole.set(payload.role, token)
      }
    } catch {
      // Ignore non-JWT fragments in the generated Kong command.
    }
  }
  if (!currentInternalByRole.has('anon') || !currentInternalByRole.has('service_role')) {
    fail('could not identify both current internal role JWTs in Kong')
  }

  const now = Math.floor(Date.now() / 1000)
  const expires = now + 5 * 365 * 24 * 60 * 60
  const legacyAnonPayload = { ...decodePayload(activeLegacyAnon), iat: now, exp: expires }
  const legacyServicePayload = { ...decodePayload(activeLegacyService), iat: now, exp: expires }
  delete legacyAnonPayload.nbf
  delete legacyServicePayload.nbf
  const internalIssuer = decodePayload(currentInternalByRole.get('anon')).iss ?? 'supabase-demo'
  const newInternalAnon = signEs256(
    { iss: internalIssuer, role: 'anon', iat: now, exp: expires },
    privateKey,
    kid
  )
  const newInternalService = signEs256(
    { iss: internalIssuer, role: 'service_role', iat: now, exp: expires },
    privateKey,
    kid
  )

  return {
    newJwtSecret: newSecret,
    newPublishableKey: opaqueKey(PUBLISHABLE_KEY_PREFIX),
    newSecretKey: opaqueKey(SECRET_KEY_PREFIX),
    newLegacyAnon: signHs256(legacyAnonPayload, newSecret, symmetricKid),
    newLegacyService: signHs256(legacyServicePayload, newSecret, symmetricKid),
    newInternalAnon,
    newInternalService,
    oldInternalAnon: currentInternalByRole.get('anon'),
    oldInternalService: currentInternalByRole.get('service_role'),
    bridgeAuthKeys: [newPrivateEc, newOct, oldVerifierOct, oldEc],
    bridgeVerifierKeys: [newPublicEc, newOct, oldVerifierOct, oldEc],
    finalAuthKeys: [newPrivateEc, newOct],
    finalVerifierKeys: [newPublicEc, newOct],
    newKid: kid,
    newSymmetricKid: symmetricKid,
  }
}

function cloneCreateSpec(inspect) {
  const configKeys = [
    'Hostname',
    'Domainname',
    'User',
    'AttachStdin',
    'AttachStdout',
    'AttachStderr',
    'ExposedPorts',
    'Tty',
    'OpenStdin',
    'StdinOnce',
    'Env',
    'Cmd',
    'Healthcheck',
    'ArgsEscaped',
    'Image',
    'Volumes',
    'WorkingDir',
    'Entrypoint',
    'NetworkDisabled',
    'MacAddress',
    'OnBuild',
    'Labels',
    'StopSignal',
    'StopTimeout',
    'Shell',
  ]
  const spec = {}
  for (const key of configKeys) {
    if (inspect.Config[key] !== undefined && inspect.Config[key] !== null) {
      spec[key] = inspect.Config[key]
    }
  }
  spec.HostConfig = inspect.HostConfig
  spec.NetworkingConfig = {
    EndpointsConfig: Object.fromEntries(
      Object.entries(inspect.NetworkSettings.Networks ?? {}).map(([network, value]) => [
        network,
        {
          Aliases: (value.Aliases ?? []).filter(
            (alias) => !/^[0-9a-f]{12,64}$/u.test(alias) && alias !== inspect.Name.slice(1)
          ),
          DriverOpts: value.DriverOpts ?? null,
          GwPriority: value.GwPriority ?? 0,
        },
      ])
    ),
  }
  return spec
}

function replaceKongRuntime(command, active, material, phase) {
  let candidate = command
    .replaceAll(material.oldInternalAnon, material.newInternalAnon)
    .replaceAll(material.oldInternalService, material.newInternalService)

  if (phase === 'bridge') {
    candidate = candidate
      .replaceAll(
        `headers.apikey == '${active.publishableKey}'`,
        `(headers.apikey == '${active.publishableKey}' or headers.apikey == '${material.newPublishableKey}')`
      )
      .replaceAll(
        `headers.apikey == '${active.secretKey}'`,
        `(headers.apikey == '${active.secretKey}' or headers.apikey == '${material.newSecretKey}')`
      )
      .replaceAll(
        `query_params.apikey == '${active.publishableKey}'`,
        `(query_params.apikey == '${active.publishableKey}' or query_params.apikey == '${material.newPublishableKey}')`
      )
      .replaceAll(
        `query_params.apikey == '${active.secretKey}'`,
        `(query_params.apikey == '${active.secretKey}' or query_params.apikey == '${material.newSecretKey}')`
      )
  } else {
    candidate = candidate
      .replaceAll(active.publishableKey, material.newPublishableKey)
      .replaceAll(active.secretKey, material.newSecretKey)
  }

  if (candidate === command) fail(`Kong ${phase} candidate did not change`)
  return candidate
}

function candidateSpecs(inspects, active, material, phase) {
  const authKeys = phase === 'bridge' ? material.bridgeAuthKeys : material.finalAuthKeys
  const verifierKeys = phase === 'bridge' ? material.bridgeVerifierKeys : material.finalVerifierKeys
  const jwks = JSON.stringify({ keys: verifierKeys })
  const result = structuredClone(inspects)

  setContainerEnv(
    result.supabase_auth_web,
    {
      GOTRUE_JWT_SECRET: material.newJwtSecret,
      GOTRUE_JWT_KEYS: JSON.stringify(authKeys),
      GOTRUE_JWT_ISSUER: 'https://app.hosted-sara.example/auth/v1',
    },
    ['GOTRUE_JWT_ALGORITHM']
  )
  setContainerEnv(result.supabase_rest_web, { PGRST_JWT_SECRET: jwks })
  setContainerEnv(result.supabase_realtime_web, {
    API_JWT_SECRET: material.newJwtSecret,
    API_JWT_JWKS: jwks,
    METRICS_JWT_SECRET: material.newJwtSecret,
  })
  if (result.supabase_realtime_web.Config.Healthcheck?.Test) {
    result.supabase_realtime_web.Config.Healthcheck.Test =
      result.supabase_realtime_web.Config.Healthcheck.Test.map((entry) =>
        entry.replaceAll(active.legacyAnon, material.newLegacyAnon)
      )
  }
  setContainerEnv(result.supabase_storage_web, {
    AUTH_JWT_SECRET: material.newJwtSecret,
    JWT_JWKS: jwks,
    ANON_KEY: material.newLegacyAnon,
    SERVICE_KEY: material.newLegacyService,
  })
  setContainerEnv(result.supabase_studio_web, {
    AUTH_JWT_SECRET: material.newJwtSecret,
    SUPABASE_ANON_KEY: material.newPublishableKey,
    SUPABASE_SERVICE_KEY: material.newSecretKey,
  })
  setContainerEnv(result.supabase_edge_runtime_web, {
    SUPABASE_INTERNAL_JWT_SECRET: material.newJwtSecret,
    SUPABASE_ANON_KEY: material.newPublishableKey,
    SUPABASE_SERVICE_ROLE_KEY: material.newSecretKey,
  })
  const kongCommand = result.supabase_kong_web.Config.Entrypoint?.[2]
  if (!kongCommand) fail('Kong generated entrypoint command is unavailable')
  result.supabase_kong_web.Config.Entrypoint[2] = replaceKongRuntime(
    kongCommand,
    active,
    material,
    phase
  )

  return Object.fromEntries(
    Object.entries(result).map(([name, inspect]) => [name, cloneCreateSpec(inspect)])
  )
}

function writePrivateJson(path, value) {
  const descriptor = openSync(path, 'wx', 0o600)
  writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' })
}

function main() {
  assertRoot()
  if (process.argv[2] !== 'prepare' || process.argv.length !== 3) {
    fail('usage: prepare-supabase-auth-cutover.mjs prepare')
  }

  mkdirSync(CUTOVER_ROOT, { recursive: true, mode: 0o700 })
  chmodSync(CUTOVER_ROOT, 0o700)
  const transactionId = `${new Date().toISOString().replaceAll(/[-:.]/gu, '').replace('T', 'T').slice(0, 15)}Z-${randomUUID().slice(0, 8)}`
  const transactionRoot = join(CUTOVER_ROOT, transactionId)
  mkdirSync(transactionRoot, { mode: 0o700 })
  mkdirSync(join(transactionRoot, 'container-inspect'), { mode: 0o700 })
  mkdirSync(join(transactionRoot, 'environment-backups'), { mode: 0o700 })

  const inspects = Object.fromEntries(
    REQUIRED_CONTAINERS.map((name) => [name, containerInspect(name)])
  )
  for (const [name, inspect] of Object.entries(inspects)) {
    writePrivateJson(join(transactionRoot, 'container-inspect', `${name}.json`), inspect)
  }
  for (const path of ENV_FILES) {
    if (!existsSync(path)) fail(`required environment file is missing: ${path}`)
    const destination = join(
      transactionRoot,
      'environment-backups',
      `${basename(resolve(path, '..'))}-${basename(path)}`
    )
    copyFileSync(path, destination)
    chmodSync(destination, 0o600)
  }

  const platform = parseEnv(readFileSync('/srv/sara/sara/.env', 'utf8'))
  const authEnv = containerEnv(inspects.supabase_auth_web)
  const storageEnv = containerEnv(inspects.supabase_storage_web)
  const activeAuthKeyValue = JSON.parse(authEnv.GOTRUE_JWT_KEYS ?? '[]')
  const activeAuthKeys = Array.isArray(activeAuthKeyValue)
    ? activeAuthKeyValue
    : (activeAuthKeyValue.keys ?? [])
  const kongCommand = inspects.supabase_kong_web.Config.Entrypoint?.[2]
  if (!kongCommand) fail('active Kong generated command is unavailable')
  const active = {
    jwtSecret: authEnv.GOTRUE_JWT_SECRET,
    publishableKey: platform.SUPABASE_ANON_KEY,
    secretKey: platform.SUPABASE_SERVICE_ROLE_KEY,
    legacyAnon: storageEnv.ANON_KEY,
    legacyService: storageEnv.SERVICE_KEY,
  }
  if (!active.jwtSecret || !active.publishableKey || !active.secretKey) {
    fail('active Supabase application credentials are incomplete')
  }
  const material = signingMaterial(
    activeAuthKeys,
    kongCommand,
    storageEnv.ANON_KEY,
    storageEnv.SERVICE_KEY
  )

  writePrivateJson(join(transactionRoot, 'cutover-secrets.json'), {
    schema: 'sara.supabase-auth-cutover.secrets.v1',
    transactionId,
    active,
    candidate: material,
  })
  writePrivateJson(
    join(transactionRoot, 'bridge-create-specs.json'),
    candidateSpecs(inspects, active, material, 'bridge')
  )
  writePrivateJson(
    join(transactionRoot, 'final-create-specs.json'),
    candidateSpecs(inspects, active, material, 'final')
  )
  writePrivateJson(join(transactionRoot, 'application-env-update.json'), {
    schema: 'sara.supabase-auth-cutover.application-env.v1',
    updates: {
      SUPABASE_ANON_KEY: material.newPublishableKey,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: material.newPublishableKey,
      SUPABASE_SERVICE_ROLE_KEY: material.newSecretKey,
      SUPABASE_JWT_SECRET: material.newJwtSecret,
    },
  })
  writePrivateJson(join(transactionRoot, 'manifest.json'), {
    schema: 'sara.supabase-auth-cutover.manifest.v1',
    transactionId,
    createdAt: new Date().toISOString(),
    state: 'prepared',
    source: {
      authImage: inspects.supabase_auth_web.Config.Image,
      restImage: inspects.supabase_rest_web.Config.Image,
      containerCount: REQUIRED_CONTAINERS.length,
      environmentBackupCount: ENV_FILES.length,
    },
    candidate: {
      algorithm: 'ES256',
      bridgeAuthKeyCount: material.bridgeAuthKeys.length,
      bridgeVerifierKeyCount: material.bridgeVerifierKeys.length,
      finalAuthKeyCount: material.finalAuthKeys.length,
      finalVerifierKeyCount: material.finalVerifierKeys.length,
      opaquePublicKeyType: 'publishable',
      opaquePrivilegedKeyType: 'secret',
    },
    secretFiles: [
      'cutover-secrets.json',
      'bridge-create-specs.json',
      'final-create-specs.json',
      'application-env-update.json',
      'container-inspect/',
      'environment-backups/',
    ],
  })

  const files = execFileSync('find', [transactionRoot, '-type', 'f', '-printf', '%m\n'], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
  if (files.some((mode) => mode !== '600')) fail('transaction contains a non-0600 file')
  if ((statSync(transactionRoot).mode & 0o777) !== 0o700) fail('transaction root is not mode 0700')

  process.stdout.write(
    `${JSON.stringify({ status: 'prepared', transactionId, root: transactionRoot })}\n`
  )
}

main()
