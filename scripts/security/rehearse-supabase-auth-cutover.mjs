#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { join, resolve } from 'node:path'

function fail(message) {
  process.stderr.write(`[supabase-auth-rehearsal] ERROR: ${message}\n`)
  process.exitCode = 1
  throw new Error(message)
}

function privateJson(path) {
  const mode = statSync(path).mode & 0o777
  if (mode !== 0o600) fail(`secret input must be mode 0600: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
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

function cloneForRehearsal(spec, containerPort) {
  const clone = structuredClone(spec)
  clone.Hostname = ''
  clone.ExposedPorts = { ...(clone.ExposedPorts ?? {}), [`${containerPort}/tcp`]: {} }
  clone.HostConfig.RestartPolicy = { Name: 'no', MaximumRetryCount: 0 }
  clone.HostConfig.AutoRemove = false
  clone.HostConfig.PortBindings = {
    [`${containerPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: '' }],
  }
  for (const endpoint of Object.values(clone.NetworkingConfig?.EndpointsConfig ?? {})) {
    endpoint.Aliases = []
  }
  return clone
}

function inspect(name) {
  return JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0]
}

function mappedPort(name, port) {
  const binding = inspect(name).NetworkSettings.Ports?.[`${port}/tcp`]?.[0]
  if (!binding?.HostPort) fail(`rehearsal port was not assigned for ${name}`)
  return Number(binding.HostPort)
}

async function waitForContainer(name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = inspect(name).State
    if (state.Status === 'exited' || state.Status === 'dead') {
      fail(`rehearsal container exited: ${name}`)
    }
    if (state.Status === 'running' && (!state.Health || state.Health.Status === 'healthy')) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
  }
  fail(`rehearsal container did not become healthy: ${name}`)
}

async function jsonRequest(url, init) {
  const response = await fetch(url, init)
  let body = null
  try {
    body = await response.json()
  } catch {
    // Status and headers remain sufficient for a failed rehearsal request.
  }
  return { response, body }
}

async function main() {
  if (process.getuid?.() !== 0) fail('must run as root')
  const transactionRoot = resolve(process.argv[2] ?? '')
  if (!transactionRoot.startsWith('/srv/sara/.sara-supabase-auth-cutovers/')) {
    fail('transaction root is outside the guarded cutover directory')
  }
  const manifest = privateJson(join(transactionRoot, 'manifest.json'))
  const secrets = privateJson(join(transactionRoot, 'cutover-secrets.json'))
  const specs = privateJson(join(transactionRoot, 'bridge-create-specs.json'))
  if (
    manifest.schema !== 'sara.supabase-auth-cutover.manifest.v1' ||
    manifest.transactionId !== secrets.transactionId ||
    manifest.state !== 'prepared'
  ) {
    fail('transaction manifest is invalid or no longer prepared')
  }

  const suffix = manifest.transactionId.replaceAll(/[^A-Za-z0-9]/gu, '').slice(-12)
  const authName = `sara_auth_rehearsal_${suffix}`
  const restName = `sara_rest_rehearsal_${suffix}`
  const created = []
  let userId = null
  let authBase = null
  const keepOnFailure = process.env.SARA_KEEP_FAILED_REHEARSAL === '1'
  let passed = false

  try {
    const authCreate = await dockerApi(
      'POST',
      `/containers/create?name=${encodeURIComponent(authName)}`,
      cloneForRehearsal(specs.supabase_auth_web, 9999)
    )
    created.push(authName)
    if (!authCreate?.Id) fail('Docker did not return an Auth rehearsal container ID')
    await dockerApi('POST', `/containers/${encodeURIComponent(authName)}/start`)
    await waitForContainer(authName)

    const restCreate = await dockerApi(
      'POST',
      `/containers/create?name=${encodeURIComponent(restName)}`,
      cloneForRehearsal(specs.supabase_rest_web, 3000)
    )
    created.push(restName)
    if (!restCreate?.Id) fail('Docker did not return a REST rehearsal container ID')
    await dockerApi('POST', `/containers/${encodeURIComponent(restName)}/start`)
    await waitForContainer(restName)

    authBase = `http://127.0.0.1:${mappedPort(authName, 9999)}`
    const restBase = `http://127.0.0.1:${mappedPort(restName, 3000)}`
    const tenantId = execFileSync(
      'docker',
      [
        'exec',
        'supabase_db_web',
        'psql',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-Atc',
        'select id::text from public.tenant order by created_at limit 1',
      ],
      { encoding: 'utf8' }
    ).trim()
    if (!tenantId) fail('no tenant is available for the bounded rehearsal user')

    const email = `codex-es256-${randomUUID()}@invalid.example`
    const password = randomBytes(48).toString('base64url')
    const create = await jsonRequest(`${authBase}/admin/users`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secrets.candidate.newLegacyService}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        password,
        email_confirm: true,
        app_metadata: { tenant_id: tenantId },
        user_metadata: { tenant_id: tenantId },
      }),
    })
    if (create.response.status !== 200 && create.response.status !== 201) {
      fail(`candidate Auth user creation returned ${create.response.status}`)
    }
    userId = create.body?.id
    if (!userId) fail('candidate Auth did not return a rehearsal user ID')

    const login = await jsonRequest(`${authBase}/token?grant_type=password`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secrets.candidate.newLegacyAnon}`,
        apikey: secrets.candidate.newLegacyAnon,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    })
    if (login.response.status !== 200 || !login.body?.access_token) {
      fail(`candidate Auth password grant returned ${login.response.status}`)
    }
    const token = login.body.access_token
    const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    if (
      header.alg !== 'ES256' ||
      header.kid !== secrets.candidate.newKid ||
      payload.iss !== 'https://app.hosted-sara.example/auth/v1' ||
      payload.aud !== 'authenticated'
    ) {
      fail('candidate Auth issued a token outside the locked ES256 claims contract')
    }

    let rest = null
    const restDeadline = Date.now() + 30_000
    while (Date.now() < restDeadline) {
      rest = await jsonRequest(`${restBase}/user_profiles?select=id&limit=1`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (rest.response.status !== 503) break
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    }
    if (rest?.response.status === 401 && rest?.body?.code === 'PGRST301') {
      fail('candidate PostgREST rejected the ES256 token')
    }
    if (!rest) {
      fail('candidate PostgREST did not return a response')
    }
    if (rest.response.status >= 500) {
      const safeCode =
        typeof rest?.body?.code === 'string' && /^[A-Z0-9_]+$/u.test(rest.body.code)
          ? rest.body.code
          : 'none'
      fail(`candidate PostgREST authenticated read returned ${rest.response.status} (${safeCode})`)
    }
    const serviceRoot = await jsonRequest(`${restBase}/`, {
      headers: { Authorization: `Bearer ${secrets.candidate.newInternalService}` },
    })
    if (serviceRoot.response.status !== 200) {
      fail(`candidate PostgREST service root returned ${serviceRoot.response.status}`)
    }

    process.stdout.write(
      `${JSON.stringify({
        status: 'passed',
        transactionId: manifest.transactionId,
        authStatus: login.response.status,
        tokenAlgorithm: header.alg,
        tokenKidMatched: true,
        restStatus: rest.response.status,
        restJwtRejected: false,
        serviceRootStatus: serviceRoot.response.status,
      })}\n`
    )
    passed = true
  } finally {
    if (userId && authBase) {
      await fetch(`${authBase}/admin/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${secrets.candidate.newLegacyService}` },
      }).catch(() => undefined)
    }
    if (passed || !keepOnFailure) {
      for (const name of created.reverse()) {
        await dockerApi('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch(
          () => undefined
        )
      }
    } else {
      process.stderr.write(
        `[supabase-auth-rehearsal] retained failed containers: ${created.join(',')}\n`
      )
    }
  }
}

main().catch((error) => {
  if (!process.exitCode) {
    process.stderr.write(`[supabase-auth-rehearsal] ERROR: ${error.message}\n`)
    process.exitCode = 1
  }
})
