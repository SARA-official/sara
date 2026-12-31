#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join, resolve } from 'node:path'

const ORDER = [
  'supabase_rest_web',
  'supabase_realtime_web',
  'supabase_storage_web',
  'supabase_auth_web',
  'supabase_kong_web',
  'supabase_studio_web',
  'supabase_edge_runtime_web',
]

function fail(message) {
  throw new Error(message)
}

function privateJson(path) {
  if ((statSync(path).mode & 0o777) !== 0o600) fail(`input must be mode 0600: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: options.encoding ?? 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  })
}

function containerExists(name) {
  try {
    docker(['inspect', name], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function inspect(name) {
  return JSON.parse(docker(['inspect', name]))[0]
}

function dockerApi(method, path, body) {
  return new Promise((resolveRequest, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const request = http.request(
      {
        socketPath: '/var/run/docker.sock',
        method,
        path: `/v1.53${path}`,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
          : {},
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const content = Buffer.concat(chunks).toString('utf8')
          if ((response.statusCode ?? 500) >= 300) {
            reject(new Error(`Docker API ${method} ${path} returned ${response.statusCode}`))
            return
          }
          resolveRequest(content ? JSON.parse(content) : null)
        })
      }
    )
    request.on('error', reject)
    if (payload) request.end(payload)
    else request.end()
  })
}

async function waitForContainer(name, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = inspect(name).State
    if (state.Status === 'exited' || state.Status === 'dead') {
      fail(`candidate container exited: ${name}`)
    }
    if (state.Health?.Status === 'unhealthy') fail(`candidate container is unhealthy: ${name}`)
    if (state.Status === 'running' && (!state.Health || state.Health.Status === 'healthy')) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
  }
  fail(`candidate container did not become healthy: ${name}`)
}

function backupName(name, transactionId, phase) {
  const compact = transactionId.replaceAll(/[^A-Za-z0-9]/gu, '')
  return `${name}_cutover_${compact}_${phase}`
}

function networks(spec) {
  return Object.entries(spec.NetworkingConfig?.EndpointsConfig ?? {})
}

function disconnect(name, spec) {
  for (const [network] of networks(spec)) {
    docker(['network', 'disconnect', '-f', network, name], { stdio: 'ignore' })
  }
}

function connect(name, spec) {
  for (const [network, endpoint] of networks(spec)) {
    const args = ['network', 'connect']
    for (const alias of endpoint.Aliases ?? []) args.push('--alias', alias)
    args.push(network, name)
    docker(args, { stdio: 'ignore' })
  }
}

async function replaceContainer(name, spec, backup) {
  if (!containerExists(name)) fail(`active container is missing: ${name}`)
  if (containerExists(backup)) fail(`rollback container already exists: ${backup}`)

  docker(['stop', '--time', '10', name], { stdio: 'ignore' })
  docker(['rename', name, backup], { stdio: 'ignore' })
  disconnect(backup, spec)
  try {
    const created = await dockerApi(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      spec
    )
    if (!created?.Id) fail(`Docker did not return a candidate ID for ${name}`)
    await dockerApi('POST', `/containers/${encodeURIComponent(name)}/start`)
    await waitForContainer(name)
  } catch (error) {
    if (containerExists(name)) {
      docker(['rm', '-f', name], { stdio: 'ignore' })
    }
    docker(['rename', backup, name], { stdio: 'ignore' })
    connect(name, spec)
    docker(['start', name], { stdio: 'ignore' })
    await waitForContainer(name)
    throw error
  }
}

async function rollbackReplacement(name, spec, backup) {
  if (containerExists(name)) docker(['rm', '-f', name], { stdio: 'ignore' })
  if (!containerExists(backup)) fail(`rollback container is missing: ${backup}`)
  docker(['rename', backup, name], { stdio: 'ignore' })
  connect(name, spec)
  docker(['start', name], { stdio: 'ignore' })
  await waitForContainer(name)
}

function writeManifest(path, manifest) {
  const temporary = `${path}.next`
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

async function main() {
  if (process.getuid?.() !== 0) fail('must run as root')
  const phase = process.argv[2]
  if (phase !== 'bridge' && phase !== 'final') fail('phase must be bridge or final')
  const transactionRoot = resolve(process.argv[3] ?? '')
  if (!transactionRoot.startsWith('/srv/sara/.sara-supabase-auth-cutovers/')) {
    fail('transaction root is outside the guarded cutover directory')
  }
  const manifestPath = join(transactionRoot, 'manifest.json')
  const manifest = privateJson(manifestPath)
  const requiredState = phase === 'bridge' ? 'prepared' : 'application_env_deployed'
  if (
    manifest.schema !== 'sara.supabase-auth-cutover.manifest.v1' ||
    manifest.state !== requiredState
  ) {
    fail(`manifest must be in ${requiredState} state`)
  }
  const specs = privateJson(join(transactionRoot, `${phase}-create-specs.json`))
  if (ORDER.some((name) => !specs[name])) fail('candidate specification is incomplete')

  const applied = []
  try {
    for (const name of ORDER) {
      const backup = backupName(
        name,
        manifest.transactionId,
        phase === 'bridge' ? 'prebridge' : 'bridge'
      )
      await replaceContainer(name, specs[name], backup)
      applied.push({ name, backup })
    }
  } catch (error) {
    const rollbackFailures = []
    for (const item of applied.reverse()) {
      try {
        await rollbackReplacement(item.name, specs[item.name], item.backup)
      } catch {
        rollbackFailures.push(item.name)
      }
    }
    if (rollbackFailures.length > 0) {
      manifest.state = `${phase}_failed_rollback_incomplete`
      manifest[phase] = {
        failedAt: new Date().toISOString(),
        rollbackComplete: false,
        rollbackFailureCount: rollbackFailures.length,
      }
      writeManifest(manifestPath, manifest)
      fail(`cutover failed and rollback is incomplete for ${rollbackFailures.join(',')}`)
    }
    manifest.state = `${phase}_failed_rolled_back`
    manifest[phase] = {
      failedAt: new Date().toISOString(),
      rollbackComplete: true,
      appliedPrefixCount: applied.length,
    }
    writeManifest(manifestPath, manifest)
    fail(`cutover failed and rolled back: ${error.message}`)
  }

  manifest.state = phase === 'bridge' ? 'bridge_active' : 'final_active'
  manifest[phase] = {
    appliedAt: new Date().toISOString(),
    containerCount: applied.length,
    rollbackContainersRetained: true,
  }
  writeManifest(manifestPath, manifest)
  process.stdout.write(
    `${JSON.stringify({
      status: 'applied',
      phase,
      transactionId: manifest.transactionId,
      containerCount: applied.length,
      rollbackContainersRetained: true,
    })}\n`
  )
}

main().catch((error) => {
  process.stderr.write(`[supabase-auth-cutover] ERROR: ${error.message}\n`)
  process.exitCode = 1
})
