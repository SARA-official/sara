#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const TARGETS = [
  '/srv/sara/sara/.env',
  '/srv/sara/sara/apps/core/.env',
  '/srv/sara/sara/apps/web/.env.local',
]

function fail(message) {
  throw new Error(message)
}

function privateJson(path) {
  if ((statSync(path).mode & 0o777) !== 0o600) fail(`input must be mode 0600: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function expectedFor(key, active) {
  if (key === 'SUPABASE_ANON_KEY' || key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY') {
    return active.publishableKey
  }
  if (key === 'SUPABASE_SERVICE_ROLE_KEY') return active.secretKey
  if (key === 'SUPABASE_JWT_SECRET') return active.jwtSecret
  return null
}

function updateFile(path, active, candidate) {
  const stat = statSync(path)
  const source = readFileSync(path, 'utf8')
  const seen = new Map()
  const lines = source.split(/(?<=\n)/u).map((line) => {
    const match = line.match(/^([A-Z0-9_]+)=(.*?)(\r?\n)?$/u)
    if (!match) return line
    const [, key, value, ending = ''] = match
    if (!(key in candidate)) return line
    seen.set(key, (seen.get(key) ?? 0) + 1)
    const expected = expectedFor(key, active)
    if (value !== expected && value !== candidate[key]) {
      fail(`compare-and-swap rejected unexpected ${key} in ${path}`)
    }
    return `${key}=${candidate[key]}${ending}`
  })

  if (path.endsWith('/apps/core/.env')) {
    const control = 'SARA_AUTH_LEGACY_HS256_ENABLED'
    const index = lines.findIndex((line) => line.startsWith(`${control}=`))
    if (index < 0) fail(`missing ${control} in ${path}`)
    lines[index] = lines[index].replace(
      /^SARA_AUTH_LEGACY_HS256_ENABLED=.*?(\r?\n)?$/u,
      (_match, ending = '') => `SARA_AUTH_LEGACY_HS256_ENABLED=false${ending}`
    )
    seen.set(control, 1)
  }

  for (const [key, count] of seen) {
    if (count !== 1) fail(`expected exactly one ${key} in ${path}`)
  }
  if (seen.size === 0) fail(`no cutover settings were classified in ${path}`)

  const temporary = `${path}.sara-cutover-next`
  writeFileSync(temporary, lines.join(''), { mode: stat.mode & 0o777 })
  renameSync(temporary, path)
  return [...seen.keys()].sort()
}

function writeManifest(path, manifest) {
  const temporary = `${path}.next`
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

function transactionInputs(transactionRoot) {
  if (!transactionRoot.startsWith('/srv/sara/.sara-supabase-auth-cutovers/')) {
    fail('transaction root is outside the guarded cutover directory')
  }
  const manifestPath = join(transactionRoot, 'manifest.json')
  const manifest = privateJson(manifestPath)
  const secrets = privateJson(join(transactionRoot, 'cutover-secrets.json'))
  const update = privateJson(join(transactionRoot, 'application-env-update.json'))
  if (
    secrets.schema !== 'sara.supabase-auth-cutover.secrets.v1' ||
    update.schema !== 'sara.supabase-auth-cutover.application-env.v1' ||
    secrets.transactionId !== manifest.transactionId
  ) {
    fail('transaction inputs do not match')
  }
  return { manifestPath, manifest, secrets, update }
}

function applyEnvironment(transactionRoot) {
  const { manifestPath, manifest, secrets, update } = transactionInputs(transactionRoot)
  if (manifest.state !== 'bridge_active')
    fail('bridge must be active before application key switch')

  const changed = Object.fromEntries(
    TARGETS.map((path) => [path, updateFile(path, secrets.active, update.updates)])
  )
  manifest.state = 'application_env_updated'
  manifest.applicationEnvironment = {
    appliedAt: new Date().toISOString(),
    fileCount: TARGETS.length,
    classifiedKeyCount: Object.values(changed).reduce((total, keys) => total + keys.length, 0),
    legacyHs256Enabled: false,
  }
  writeManifest(manifestPath, manifest)
  process.stdout.write(
    `${JSON.stringify({
      status: 'applied',
      transactionId: manifest.transactionId,
      fileCount: TARGETS.length,
      legacyHs256Enabled: false,
    })}\n`
  )
}

function processEnvironment(pid) {
  return Object.fromEntries(
    readFileSync(`/proc/${pid}/environ`)
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const separator = entry.indexOf('=')
        return [entry.slice(0, separator), entry.slice(separator + 1)]
      })
  )
}

function confirmDeployment(transactionRoot, mainSha, devSha) {
  if (!/^[0-9a-f]{40}$/u.test(mainSha) || !/^[0-9a-f]{40}$/u.test(devSha)) {
    fail('confirmation requires exact 40-character main and dev SHAs')
  }
  const { manifestPath, manifest, secrets } = transactionInputs(transactionRoot)
  if (manifest.state !== 'application_env_updated') {
    fail('application environment must be updated before deployment confirmation')
  }
  const processes = JSON.parse(
    execFileSync('pm2', ['jlist'], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 })
  )
  const expected = [
    ['sara-core-dev', mainSha, 'core'],
    ['sara-web', mainSha, 'web'],
    ['sara-core-dev-preview', devSha, 'core'],
    ['sara-web-dev-preview', devSha, 'web'],
    ['sara-core-worker-dev', devSha, 'core'],
  ]
  for (const [name, sha, role] of expected) {
    const process = processes.find((entry) => entry.name === name)
    if (!process || process.pm2_env?.status !== 'online' || !process.pid) {
      fail(`required deployed process is not online: ${name}`)
    }
    if (!String(process.pm2_env.pm_cwd ?? '').includes(`/${sha}/`)) {
      fail(`deployed process does not run the confirmed SHA: ${name}`)
    }
    const env = processEnvironment(process.pid)
    if (role === 'web') {
      if (env.NEXT_PUBLIC_SUPABASE_ANON_KEY !== secrets.candidate.newPublishableKey) {
        fail(`Web process does not carry the candidate publishable key: ${name}`)
      }
      continue
    }
    if (
      env.SUPABASE_ANON_KEY !== secrets.candidate.newPublishableKey ||
      env.SUPABASE_SERVICE_ROLE_KEY !== secrets.candidate.newSecretKey ||
      env.SUPABASE_JWT_SECRET !== secrets.candidate.newJwtSecret ||
      env.SARA_AUTH_LEGACY_HS256_ENABLED !== 'false'
    ) {
      fail(`Core/worker process does not carry the final auth environment: ${name}`)
    }
  }

  manifest.state = 'application_env_deployed'
  manifest.applicationEnvironment.deployedAt = new Date().toISOString()
  manifest.applicationEnvironment.mainSha = mainSha
  manifest.applicationEnvironment.devSha = devSha
  writeManifest(manifestPath, manifest)
  process.stdout.write(
    `${JSON.stringify({
      status: 'confirmed',
      transactionId: manifest.transactionId,
      processCount: expected.length,
      legacyHs256Enabled: false,
    })}\n`
  )
}

function main() {
  if (process.getuid?.() !== 0) fail('must run as root')
  const command = process.argv[2]
  const transactionRoot = resolve(process.argv[3] ?? '')
  if (command === 'apply') {
    applyEnvironment(transactionRoot)
    return
  }
  if (command === 'confirm-deployed') {
    confirmDeployment(transactionRoot, process.argv[4] ?? '', process.argv[5] ?? '')
    return
  }
  fail('usage: apply|confirm-deployed <transaction-root> [main-sha dev-sha]')
}

try {
  main()
} catch (error) {
  process.stderr.write(`[supabase-application-env] ERROR: ${error.message}\n`)
  process.exitCode = 1
}
