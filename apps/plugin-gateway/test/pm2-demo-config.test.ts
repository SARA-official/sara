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
      lstatSync(path: string): { isSymbolicLink(): boolean }
      realpathSync(path: string): string
      statSync(path: string): { isFile(): boolean; uid: number; mode: number }
    }
  ): { apps: Pm2App[] }
  readonly apps?: unknown
  readonly REQUIRED_KEYS: readonly string[]
  readonly OPTIONAL_KEYS: readonly string[]
  readonly BOUND_VALUES: Readonly<Record<string, string>>
  readonly DEFAULT_PUBLIC_ORIGIN: string
  readonly ALLOWED_PUBLIC_ORIGINS: readonly string[]
  readonly PROCESS_NAME: string
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pm2 = require('../deploy/pm2.demo.config.cjs') as Pm2Module
// eslint-disable-next-line @typescript-eslint/no-require-imports
const devPreview = require('../deploy/pm2.dev-preview.config.cjs') as Pm2Module

const TREE = '/srv/sara/sara-demo-dev'
const TOKEN = 'A'.repeat(43)
const DEFAULT_ENV_FILE = '/srv/sara/sara-demo-dev/.env.plugin-gateway.demo.local'
const DEMO_ENV_FILE = '/root/.sara/infra/demo-runtime.env'
const DEMO_CONTRACT_FILE = `${TREE}/ops/demo/runtime.contract.json`
const DEV_SNAPSHOT = 'DEMO_PLUGIN_GATEWAY_ORIGIN=https://plugins-dev.hosted-sara.example\n'

const fakeFs = (
  text: string,
  gatewayStat: { uid?: number; mode?: number; file?: boolean } = {},
  snapshot = DEV_SNAPSHOT,
  snapshotStat: {
    uid?: number
    mode?: number
    file?: boolean
    symlink?: boolean
  } = {}
) => {
  const read: string[] = []
  const fileStat = (path: string) => (path === DEMO_ENV_FILE ? snapshotStat : gatewayStat)
  return {
    read,
    readFileSync: (path: string, _encoding: 'utf8') => {
      read.push(path)
      if (path === DEMO_CONTRACT_FILE) {
        return JSON.stringify({ secret_material: { environment: DEMO_ENV_FILE } })
      }
      if (path === DEMO_ENV_FILE) return snapshot
      return text
    },
    lstatSync: (path: string) => ({
      isSymbolicLink: () => (fileStat(path) as typeof snapshotStat).symlink ?? false,
    }),
    realpathSync: (path: string) => path,
    statSync: (path: string) => ({
      isFile: () => fileStat(path).file ?? true,
      uid: fileStat(path).uid ?? 0,
      mode: fileStat(path).mode ?? 0o100600,
    }),
  }
}

const build = (
  text: string,
  stat?: Parameters<typeof fakeFs>[1],
  environment: Record<string, string | undefined> = {},
  snapshot?: string,
  snapshotStat?: Parameters<typeof fakeFs>[3]
) =>
  pm2.buildGatewayPm2Config(
    { SARA_PLUGIN_GATEWAY_DEMO_TREE: TREE, ...environment },
    fakeFs(text, stat, snapshot, snapshotStat)
  )

const VALID = `# gateway\nPLUGIN_GATEWAY_CORE_TOKEN=${TOKEN}\n`

describe('PM2 Demo entry', () => {
  it('does not compute apps when merely required', () => {
    expect(pm2.apps).toBeUndefined()
  })

  it('runs from the Demo tree with Demo operating values and a filtered environment', () => {
    const fs = fakeFs(VALID)
    const [app] = pm2.buildGatewayPm2Config({ SARA_PLUGIN_GATEWAY_DEMO_TREE: TREE }, fs).apps
    expect(fs.read).toEqual([DEMO_CONTRACT_FILE, DEMO_ENV_FILE, DEFAULT_ENV_FILE])
    expect(app.name).toBe('sara-plugin-gateway-demo')
    expect(app.args).toEqual([`${TREE}/apps/plugin-gateway/dist/main.cjs`])
    expect(app.cwd).toBe(`${TREE}/apps/plugin-gateway`)
    expect(app.filter_env).toBe(true)
    expect(app.kill_timeout).toBe(15000)
    expect(app.instances).toBe(1)
    expect(app.env).toMatchObject({
      PLUGIN_GATEWAY_LISTEN_HOST: '127.0.0.1',
      PLUGIN_GATEWAY_LISTEN_PORT: '3043',
      PLUGIN_GATEWAY_PUBLIC_ORIGIN: 'https://plugins-dev.hosted-sara.example',
      PLUGIN_GATEWAY_PRODUCT_ORIGINS: 'https://demo.hosted-sara.example',
      PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:3011',
      PLUGIN_GATEWAY_ASSET_ROOT: '/srv/sara/.sara-plugin-ui-content/demo',
    })
  })

  it('uses the approved plugins-demo origin from the canonical Demo snapshot only', () => {
    const selectedOrigin = 'https://plugins-demo.hosted-sara.example'
    const snapshot = `DEMO_PLUGIN_GATEWAY_ORIGIN=${selectedOrigin}\n`
    const [app] = build(
      VALID,
      undefined,
      { DEMO_PLUGIN_GATEWAY_ORIGIN: 'https://plugins-dev.hosted-sara.example' },
      snapshot
    ).apps
    expect(pm2.DEFAULT_PUBLIC_ORIGIN).toBe('https://plugins-dev.hosted-sara.example')
    expect(pm2.ALLOWED_PUBLIC_ORIGINS).toEqual(['https://plugins-dev.hosted-sara.example', selectedOrigin])
    expect(app.env.PLUGIN_GATEWAY_PUBLIC_ORIGIN).toBe(selectedOrigin)
    expect(app.env).not.toHaveProperty('DEMO_PLUGIN_GATEWAY_ORIGIN')
    expect(app.filter_env).toBe(true)
  })

  it.each([
    'https://plugins-demo.hosted-sara.example/path',
    'https://other.hosted-sara.example',
    'http://plugins-demo.hosted-sara.example',
  ])('rejects an unapproved snapshot origin %s without echoing the value', (origin) => {
    let message = ''
    try {
      build(VALID, undefined, {}, `DEMO_PLUGIN_GATEWAY_ORIGIN=${origin}\n`)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('DEMO_PLUGIN_GATEWAY_ORIGIN')
    expect(message).not.toContain(origin)
  })

  it('refuses a Demo env file that differs from the canonical runtime contract', () => {
    expect(() => build(VALID, undefined, { SARA_DEMO_ENV_FILE: '/tmp/other-demo.env' })).toThrow(
      /must match the Demo runtime contract/u
    )
  })

  it('requires the canonical Demo env snapshot to be root-owned and mode 0600', () => {
    expect(() => build(VALID, undefined, {}, DEV_SNAPSHOT, { mode: 0o100644 })).toThrow(
      /mode 0600/u
    )
    expect(() => build(VALID, undefined, {}, DEV_SNAPSHOT, { uid: 1000 })).toThrow(/owned by root/u)
    expect(() => build(VALID, undefined, {}, DEV_SNAPSHOT, { symlink: true })).toThrow(
      /symbolic link/u
    )
  })

  it('refuses a duplicate origin in the Demo snapshot', () => {
    expect(() =>
      build(
        VALID,
        undefined,
        {},
        `${DEV_SNAPSHOT}DEMO_PLUGIN_GATEWAY_ORIGIN=https://plugins-demo.hosted-sara.example\n`
      )
    ).toThrow(/duplicates DEMO_PLUGIN_GATEWAY_ORIGIN/u)
  })

  it('uses the approved gateway host with a distinct listener and process from dev-preview', () => {
    expect(pm2.BOUND_VALUES.PLUGIN_GATEWAY_LISTEN_PORT).not.toBe(
      devPreview.BOUND_VALUES.PLUGIN_GATEWAY_LISTEN_PORT
    )
    expect(pm2.PROCESS_NAME).not.toBe(devPreview.PROCESS_NAME)
    expect(pm2.BOUND_VALUES.PLUGIN_GATEWAY_PUBLIC_ORIGIN).toBe('https://plugins-dev.hosted-sara.example')
    expect(pm2.BOUND_VALUES.PLUGIN_GATEWAY_PUBLIC_ORIGIN).toBe(
      devPreview.BOUND_VALUES.PLUGIN_GATEWAY_PUBLIC_ORIGIN
    )
  })

  it('produces an environment the gateway itself accepts', () => {
    const [app] = build(VALID).apps
    const config = loadGatewayConfig(app.env)
    expect(config.listenPort).toBe(3043)
    expect(config.productOrigins).toEqual(['https://demo.hosted-sara.example'])
  })

  it('covers exactly the gateway environment contract', () => {
    const named = [...pm2.REQUIRED_KEYS, ...pm2.OPTIONAL_KEYS, ...Object.keys(pm2.BOUND_VALUES)]
    expect([...named].sort()).toEqual([...GATEWAY_ENV_KEYS].sort())
  })

  it.each([
    ['a foreign key', `${VALID}DATABASE_URL=postgres://x\n`],
    ['a bound key', `${VALID}PLUGIN_GATEWAY_LISTEN_PORT=4000\n`],
    ['a bound asset root', `${VALID}PLUGIN_GATEWAY_ASSET_ROOT=/elsewhere\n`],
    ['a missing token', '# empty\n'],
    ['a duplicate key', `${VALID}PLUGIN_GATEWAY_CORE_TOKEN=${TOKEN}\n`],
    ['a malformed line', `${VALID}export X\n`],
  ])('refuses an env file with %s, naming keys but never values', (_label, text) => {
    let message = ''
    try {
      build(text)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/^sara-plugin-gateway-demo: /u)
    expect(message).not.toContain(TOKEN)
    expect(message).not.toContain('postgres://')
  })

  it('refuses an env file that is not root-private', () => {
    expect(() => build(VALID, { mode: 0o100644 })).toThrow(/group- or world-accessible/u)
    expect(() => build(VALID, { uid: 1000 })).toThrow(/owned by root/u)
  })

  it('refuses a relative Demo tree', () => {
    expect(() =>
      pm2.buildGatewayPm2Config({ SARA_PLUGIN_GATEWAY_DEMO_TREE: 'rel' }, fakeFs(VALID))
    ).toThrow(/absolute path/u)
  })
})
