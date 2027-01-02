import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const path = name => fileURLToPath(new URL(name, import.meta.url))
const switches = readFileSync(path('./switches.conf'), 'utf8').split('\n').filter(line => /^\w/u.test(line))
  .map(line => line.split('|').map(field => field.trim())).map(([scope, name, value, effect, need]) => ({ scope, name, value, effect, need }))
const byName = new Map(switches.map(entry => [entry.name, entry]))

test('every function the hosted SARA switches on is on here too, or left out with a reason', t => {
  const hosted = path('../demo-runtime/lib.mjs')
  if (!existsSync(hosted)) return t.skip('the public export has no hosted configuration')
  const source = readFileSync(hosted, 'utf8')
  const start = source.indexOf('function backendRuntimeEnvironment'), block = source.slice(start, source.indexOf('\n}\n', start))
  const on = [...block.matchAll(/^ {4}([A-Z][A-Z0-9_]+): '(true|schema|membership)',$/gmu)]
    .filter(([, name]) => !name.startsWith('SARA_COMMUNICATION_REBUILD_'))
  assert.ok(on.length >= 25)
  for (const [, name, value] of on) {
    const entry = byName.get(name)
    assert.ok(entry, `${name} is on in the hosted SARA and not mentioned in switches.conf`)
    if (entry.scope !== 'off') assert.equal(entry.value, value, name)
  }
})

test('each entry names its effect and its need', () => {
  assert.equal(byName.size, switches.length)
  for (const { scope, effect, need } of switches) {
    assert.match(scope, /^(?:all|core|worker|off)$/u)
    assert.ok(effect && need)
  }
})

test('the self-hosted worker prepares Today through the existing heartbeat dispatcher', () => {
  assert.ok(byName.get('HEARTBEAT_ENABLED_LANES').value.split(',').includes('lagebild.refresh'))
  assert.ok(byName.get('SARA_WORKER_ENABLED_QUEUES').value.split(',').includes('heartbeat_tick'))
})

test('mails with the user\'s click are sent in the background: the switch and its lane belong together', () => {
  assert.equal(byName.get('HEARTBEAT_OUTBOUND_DRAIN_ENABLED').value, 'true')
  assert.equal(byName.get('HEARTBEAT_OUTBOUND_DRAIN_ENABLED').scope, 'worker')
  assert.ok(byName.get('HEARTBEAT_ENABLED_LANES').value.split(',').includes('outbound.send_drain'))
})

test('the launcher applies the list, lets the environment win, shares generated keys and reports the missing filter', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sara-switches-'))
  try {
    writeFileSync(join(directory, 'pnpm'), '#!/bin/sh\nenv\n', { mode: 0o755 })
    const run = (command, extra = {}) => {
      const result = spawnSync(path('./start'), [command], { encoding: 'utf8', input: '', env: {
        PATH: `${directory}:${process.env.PATH}`, HOME: directory, SARA_DEPLOYMENT_MODE: 'foss', SARA_FOSS_PROFILE: 'regular',
        DATABASE_URL: 'postgresql://a:x@127.0.0.1:5433/postgres', PLATFORM_ADMIN_DATABASE_URL: 'postgresql://b:y@127.0.0.1:5433/postgres', ...extra } })
      assert.equal(result.status, 0, result.stderr)
      return { env: Object.fromEntries(result.stdout.split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])), ...result }
    }
    const core = run('core', { TOOL_BROKER_ENABLED: 'false' }), worker = run('worker')
    assert.equal(core.env.TOOL_BROKER_ENABLED, 'false')
    assert.equal(core.env.HEARTBEAT_ENABLED_LANES, undefined)
    for (const { scope, name, value } of switches) if (scope === 'all' || scope === 'worker') assert.equal(worker.env[name], value, name)
    for (const name of ['BOARDS_CURSOR_SECRET', 'ATOMIC_UNIT_FINGERPRINT_KEK_V1']) {
      assert.match(core.env[name], /^[0-9a-f]{64}$/u)
      assert.equal(core.env[name], worker.env[name])
      assert.equal(statSync(join(directory, '.local/state/sara-foss/keys', name)).mode & 0o077, 0)
    }
    assert.equal(worker.env.EMAIL_TRIAGE_RSPAMD_ENABLED, 'false')
    assert.match(worker.stderr, /spam filter \(Rspamd\) is not installed.*start mail-filter/u)
    const fresh = run('fresh')
    assert.match(fresh.stdout, /not installed.*SARA_FOSS_MAIL_FILTER=yes or no/su)
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('reset-password runs only in a self-hosted installation and takes no password as an argument', () => {
  const run = (args, env = {}) => spawnSync(path('./start'), ['reset-password', ...args], { encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: tmpdir(), ...env } })
  const secret = 'Typed-By-Mistake-1'
  const outside = run(['owner@example.test'])
  assert.equal(outside.status, 1)
  assert.match(outside.stderr, /SARA_DEPLOYMENT_MODE=foss/u)
  const argument = run(['owner@example.test', secret], { SARA_DEPLOYMENT_MODE: 'foss' })
  assert.equal(argument.status, 1)
  assert.match(argument.stderr, /asks for the new password itself/u)
  assert.ok(!`${argument.stdout}${argument.stderr}`.includes(secret))
  const piped = run(['owner@example.test'], { SARA_DEPLOYMENT_MODE: 'foss', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x' })
  assert.equal(piped.status, 1)
  assert.match(piped.stderr, /in a terminal/u)
  const hosted = run(['owner@example.test'], { SARA_DEPLOYMENT_MODE: 'foss', SUPABASE_URL: 'https://demo.hosted-sara.example' })
  assert.equal(hosted.status, 1)
  assert.match(hosted.stderr, /hosted SARA environment/u)
})
