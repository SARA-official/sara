import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BrowserRunnerSupervisor, coreNodeModulesDirs, resolveBrowserRunnerLaunch } from './BrowserRunnerSupervisor'
import { readBrowserSettings } from './BrowserSettings'

const RUNNER_ENTRY = path.resolve(__dirname, '../../../../browser-runner/src/main.ts')

describe('resolveBrowserRunnerLaunch', () => {
  it.each(['dist', 'dist/workers'])('prefers the bundled runner of the bundled Core, from %s', folder => {
    const dist = mkdtempSync(path.join(tmpdir(), 'sara-core-dist-'))
    try {
      const from = path.join(dist, folder)
      mkdirSync(from, { recursive: true })
      mkdirSync(path.join(dist, 'node_modules'))
      writeFileSync(path.join(dist, 'dist/browser-runner.js'), '')
      expect(resolveBrowserRunnerLaunch({}, from, ['--import', 'tsx'])).toEqual({
        entry: path.join(dist, 'dist/browser-runner.js'),
        execArgv: [],
      })
      expect(coreNodeModulesDirs(from)).toEqual([path.join(dist, 'node_modules')])
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })

  it('reports no runner when neither a bundle nor the source entry exists', () => {
    expect(
      resolveBrowserRunnerLaunch({}, path.join(tmpdir(), 'no-such-dist', 'a', 'b'), [])
    ).toBeNull()
  })

  it('finds the source runner from Core source and inherits the tsx loader flags', () => {
    const launch = resolveBrowserRunnerLaunch({}, __dirname, [
      '--require',
      '/x/node_modules/tsx/dist/preflight.cjs',
      '--import',
      'file:///x/node_modules/tsx/dist/loader.mjs',
      '--max-old-space-size=4096',
    ])
    expect(launch).toEqual({
      entry: RUNNER_ENTRY,
      execArgv: [
        '--require',
        '/x/node_modules/tsx/dist/preflight.cjs',
        '--import',
        'file:///x/node_modules/tsx/dist/loader.mjs',
      ],
    })
  })
})

/**
 * Spawns the REAL runner process over the real unix-socket IPC. Only the production egress policy
 * exists in a spawned runner, so this proves system protection end to end: Core's own loopback
 * services are unreachable, and Core secrets never enter the runner environment.
 */
describe('BrowserRunnerSupervisor (real child process)', () => {
  let fixture: http.Server
  let port = 0
  const supervisor = new BrowserRunnerSupervisor({
    launch: { entry: RUNNER_ENTRY, execArgv: ['--import', 'tsx'] },
    settings: () => readBrowserSettings({}),
    env: {
      ...process.env,
      DATABASE_URL: 'postgres://sara:not-a-real-secret@127.0.0.1:5432/sara',
      SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-service-role-key',
    },
  })

  beforeAll(async () => {
    fixture = http.createServer((_req, res) => res.end('core-internal'))
    await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', () => resolve()))
    port = (fixture.address() as AddressInfo).port
  })

  afterAll(async () => {
    await supervisor.stop()
    await new Promise<void>((resolve) => fixture.close(() => resolve()))
  })

  it('refuses SARA-internal addresses and keeps Core secrets out of the runner', async () => {
    for (const url of [
      `http://127.0.0.1:${port}/`,
      `http://localhost:${port}/`,
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.0.1/',
    ]) {
      const result = await supervisor.browse({ url, operation: 'render' })
      expect(result, url).toMatchObject({ status: 'error', code: 'URL_BLOCKED' })
    }

    const pid = (supervisor as any).running?.child?.pid as number
    expect(pid).toBeGreaterThan(0)
    const environ = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    const keys = environ.map((entry) => entry.split('=')[0])
    expect(keys).not.toContain('DATABASE_URL')
    expect(keys).not.toContain('SUPABASE_SERVICE_ROLE_KEY')
    expect(keys).toContain('SARA_BROWSER_RUNNER_SOCKET')
  }, 120_000)
})
