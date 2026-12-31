import { describe, expect, it } from 'vitest'

import { FORBIDDEN_CREDENTIAL_ENV, RUNNER_ENV_KEYS, loadRunnerConfig } from '../../src/config'

interface Pm2App {
  readonly name: string
  readonly script: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly filter_env: boolean
  readonly treekill: boolean
  readonly kill_signal: string
  readonly kill_timeout: number
  readonly instances: number
  readonly env: Record<string, string>
}

interface Pm2Module {
  buildRunnerPm2Config(
    environment: Record<string, string | undefined>,
    fs: {
      readFileSync(path: string, encoding: 'utf8'): string
      statSync(path: string): { isFile(): boolean; uid: number; mode: number }
    }
  ): { apps: Pm2App[] }
  readonly apps?: unknown
  readonly REQUIRED_KEYS: readonly string[]
  readonly OPTIONAL_KEYS: readonly string[]
  readonly BOUND_VALUES: Readonly<Record<string, string>>
  readonly DERIVED_KEYS: readonly string[]
  readonly KILL_TIMEOUT_MS: number
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pm2 = require('../../deploy/pm2.dev-preview.config.cjs') as Pm2Module

const RELEASE = '/srv/sara/.sara-releases/dev-preview/abc/tx1'
const TOKEN = 'A'.repeat(43)

const fakeFs = (text: string, stat: { uid?: number; mode?: number; file?: boolean } = {}) => ({
  readFileSync: () => text,
  statSync: () => ({
    isFile: () => stat.file ?? true,
    uid: stat.uid ?? 0,
    mode: stat.mode ?? 0o100600,
  }),
})

const build = (text: string, stat?: Parameters<typeof fakeFs>[1]) =>
  pm2.buildRunnerPm2Config({ SARA_PLUGIN_RUNNER_RELEASE_DIR: RELEASE }, fakeFs(text, stat))

const VALID = `# runner\nPLUGIN_RUNNER_CORE_TOKEN=${TOKEN}\n`

describe('runner PM2 dev-preview entry (TD-046 S3)', () => {
  it('does not compute apps when merely required', () => {
    expect(pm2.apps).toBeUndefined()
  })

  it('binds the operating values, filters the inherited environment and signals only the runner', () => {
    const [app] = build(VALID).apps
    expect(app.name).toBe('sara-plugin-runner-dev-preview')
    expect(app.args).toEqual([`${RELEASE}/apps/plugin-runner/dist/main.cjs`])
    expect(app.cwd).toBe(`${RELEASE}/apps/plugin-runner`)
    expect(app.filter_env).toBe(true)
    expect(app.treekill).toBe(false)
    expect(app.kill_signal).toBe('SIGTERM')
    expect(app.instances).toBe(1)
    expect(app.env).toMatchObject({
      PLUGIN_RUNNER_CORE_BASE_URL: 'http://127.0.0.1:3041',
      PLUGIN_RUNNER_BUNDLE_ROOT: `${RELEASE}/plugins`,
      PLUGIN_RUNNER_CORE_TOKEN: TOKEN,
    })
  })

  it('keeps drain plus cancel grace below the kill timeout', () => {
    const [app] = build(VALID).apps
    const config = loadRunnerConfig(app.env)
    expect(app.kill_timeout).toBe(pm2.KILL_TIMEOUT_MS)
    expect(config.drainTimeoutMs + config.cancelGraceMs).toBeLessThan(app.kill_timeout)
  })

  it('produces exactly the key set the runner itself accepts, with no secret but its token', () => {
    const [app] = build(VALID).apps
    expect(() => loadRunnerConfig(app.env)).not.toThrow()
    expect(Object.keys(app.env).sort()).toEqual(
      [
        'NODE_ENV',
        ...pm2.REQUIRED_KEYS,
        ...Object.keys(pm2.BOUND_VALUES),
        ...pm2.DERIVED_KEYS,
      ].sort()
    )
    const secretShaped = Object.keys(app.env).filter((key) =>
      FORBIDDEN_CREDENTIAL_ENV.some((pattern) => pattern.test(key))
    )
    expect(secretShaped).toEqual(['PLUGIN_RUNNER_CORE_TOKEN'])
  })

  it('covers exactly the runner environment contract', () => {
    const named = [
      ...pm2.REQUIRED_KEYS,
      ...pm2.OPTIONAL_KEYS,
      ...Object.keys(pm2.BOUND_VALUES),
      ...pm2.DERIVED_KEYS,
    ]
    expect([...named].sort()).toEqual([...RUNNER_ENV_KEYS].sort())
  })

  it.each([
    [
      'a key the runner does not own',
      `${VALID}DATABASE_URL=postgres://x\n`,
      /does not own: DATABASE_URL/u,
    ],
    ['a bound key', `${VALID}PLUGIN_RUNNER_CORE_BASE_URL=http://127.0.0.1:1\n`, /is bound/u],
    ['the derived bundle root', `${VALID}PLUGIN_RUNNER_BUNDLE_ROOT=/tmp\n`, /is bound/u],
    ['a missing token', '# empty\n', /must set PLUGIN_RUNNER_CORE_TOKEN/u],
    ['a duplicate key', `${VALID}PLUGIN_RUNNER_CORE_TOKEN=${TOKEN}\n`, /twice/u],
    ['a malformed line', `${VALID}not a line\n`, /line 3 is not KEY=VALUE/u],
  ])('refuses an env file with %s, never echoing a value', (_label, text, message) => {
    let error: unknown
    try {
      build(text)
    } catch (caught) {
      error = caught
    }
    expect((error as Error).message).toMatch(message)
    expect((error as Error).message).not.toContain(TOKEN)
  })

  it.each([
    ['not owned by root', { uid: 1000 }, /owned by root/u],
    ['group-readable', { mode: 0o100640 }, /group- or world-accessible/u],
    ['not a regular file', { file: false }, /regular file/u],
  ])('refuses an env file that is %s', (_label, stat, message) => {
    expect(() => build(VALID, stat)).toThrow(message)
  })

  it('refuses a relative release or env file locator', () => {
    expect(() =>
      pm2.buildRunnerPm2Config({ SARA_PLUGIN_RUNNER_RELEASE_DIR: 'release' }, fakeFs(VALID))
    ).toThrow(/RELEASE_DIR must be an absolute path/u)
    expect(() =>
      pm2.buildRunnerPm2Config(
        { SARA_PLUGIN_RUNNER_RELEASE_DIR: RELEASE, SARA_PLUGIN_RUNNER_ENV_FILE: 'env' },
        fakeFs(VALID)
      )
    ).toThrow(/ENV_FILE must be an absolute path/u)
  })
})
