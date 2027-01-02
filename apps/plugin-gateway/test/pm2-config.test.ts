import { describe, expect, it } from 'vitest'

import { GATEWAY_ENV_KEYS, loadGatewayConfig } from '../src/config'

interface Pm2App {
  readonly name: string
  readonly script: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly filter_env: boolean
  readonly kill_timeout: number
  readonly instances: number
  readonly env: Record<string, string>
}

interface Pm2Module {
  buildGatewayPm2Config(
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
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pm2 = require('../deploy/pm2.dev-preview.config.cjs') as Pm2Module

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
  pm2.buildGatewayPm2Config({ SARA_PLUGIN_GATEWAY_RELEASE_DIR: RELEASE }, fakeFs(text, stat))

const VALID = `# gateway\nPLUGIN_GATEWAY_CORE_TOKEN=${TOKEN}\nPLUGIN_GATEWAY_ASSET_ROOT=/srv/plugin-assets\n`

describe('PM2 dev-preview entry', () => {
  it('does not compute apps when merely required', () => {
    expect(pm2.apps).toBeUndefined()
  })

  it('binds the decided operating values and filters the inherited environment', () => {
    const [app] = build(VALID).apps
    expect(app.name).toBe('sara-plugin-gateway-dev-preview')
    expect(app.args).toEqual([`${RELEASE}/apps/plugin-gateway/dist/main.cjs`])
    expect(app.filter_env).toBe(true)
    expect(app.kill_timeout).toBe(15000)
    expect(app.instances).toBe(1)
    expect(app.env).toMatchObject({
      PLUGIN_GATEWAY_LISTEN_HOST: '127.0.0.1',
      PLUGIN_GATEWAY_LISTEN_PORT: '3042',
      PLUGIN_GATEWAY_PUBLIC_ORIGIN: 'https://plugins-dev.hosted-sara.example',
      PLUGIN_GATEWAY_PRODUCT_ORIGINS: 'https://dev.hosted-sara.example',
      PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:3041',
    })
  })

  it('produces an environment the gateway itself accepts', () => {
    const [app] = build(VALID).apps
    const config = loadGatewayConfig(app.env)
    expect(config.listenPort).toBe(3042)
    expect(config.productOrigins).toEqual(['https://dev.hosted-sara.example'])
  })

  it('covers exactly the gateway environment contract', () => {
    const named = [...pm2.REQUIRED_KEYS, ...pm2.OPTIONAL_KEYS, ...Object.keys(pm2.BOUND_VALUES)]
    expect([...named].sort()).toEqual([...GATEWAY_ENV_KEYS].sort())
  })

  it.each([
    ['a foreign key', `${VALID}DATABASE_URL=postgres://x\n`],
    ['a bound key', `${VALID}PLUGIN_GATEWAY_LISTEN_PORT=4000\n`],
    ['a missing token', 'PLUGIN_GATEWAY_ASSET_ROOT=/srv/plugin-assets\n'],
    ['a duplicate key', `${VALID}PLUGIN_GATEWAY_ASSET_ROOT=/elsewhere\n`],
    ['a malformed line', `${VALID}export X\n`],
  ])('refuses an env file with %s, naming keys but never values', (_label, text) => {
    let message = ''
    try {
      build(text)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/^sara-plugin-gateway-dev-preview: /u)
    expect(message).not.toContain(TOKEN)
    expect(message).not.toContain('postgres://')
  })

  it('refuses an env file that is not root-private', () => {
    expect(() => build(VALID, { mode: 0o100644 })).toThrow(/group- or world-accessible/u)
    expect(() => build(VALID, { uid: 1000 })).toThrow(/owned by root/u)
  })

  it('refuses a relative release directory', () => {
    expect(() =>
      pm2.buildGatewayPm2Config({ SARA_PLUGIN_GATEWAY_RELEASE_DIR: 'rel' }, fakeFs(VALID))
    ).toThrow(/absolute path/u)
  })
})
