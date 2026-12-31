import { describe, expect, it } from 'vitest'

import {
  FORBIDDEN_CREDENTIAL_ENV,
  forbiddenCredentialKeys,
  GATEWAY_ENV_KEYS,
  GatewayConfigError,
  loadGatewayConfig,
} from '../src/config'
import { baseEnv, CORE_TOKEN, PRODUCT_ORIGIN, PUBLIC_ORIGIN } from './helpers'

const refusal = (env: Record<string, string | undefined>): GatewayConfigError => {
  try {
    loadGatewayConfig(env)
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayConfigError)
    return error as GatewayConfigError
  }
  throw new Error('configuration was accepted')
}

describe('configuration contract', () => {
  it('accepts the documented loopback configuration', () => {
    const config = loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_LISTEN_PORT: '3042' }))
    expect(config.listenHost).toBe('127.0.0.1')
    expect(config.listenPort).toBe(3042)
    expect(config.publicOrigin).toBe(PUBLIC_ORIGIN)
    expect(config.productOrigins).toEqual([PRODUCT_ORIGIN])
    expect(config.limits.drainTimeoutMs).toBe(10_000)
  })

  it.each(['0.0.0.0', '::', '192.168.1.10', 'localhost', '', '127.0.0.1 ', '10.0.0.1'])(
    'refuses non-loopback listen host %j',
    (host) => {
      expect(refusal(baseEnv({ PLUGIN_GATEWAY_LISTEN_HOST: host })).message).toContain(
        'PLUGIN_GATEWAY_LISTEN_HOST'
      )
    }
  )

  it.each([
    'http://plugins.sara.test',
    'https://plugins.sara.test/',
    'https://plugins.sara.test/path',
    'https://user:pw@plugins.sara.test',
    'plugins.sara.test',
    '',
  ])('refuses public origin %j that is not an exact https origin', (origin) => {
    expect(refusal(baseEnv({ PLUGIN_GATEWAY_PUBLIC_ORIGIN: origin })).message).toContain(
      'PLUGIN_GATEWAY_PUBLIC_ORIGIN'
    )
  })

  it('refuses product origins that are missing, insecure, or equal to the gateway origin', () => {
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_PRODUCT_ORIGINS: '' }))).toThrow(
      GatewayConfigError
    )
    expect(() =>
      loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_PRODUCT_ORIGINS: 'http://app.sara.test' }))
    ).toThrow(GatewayConfigError)
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_PRODUCT_ORIGINS: '*' }))).toThrow(
      GatewayConfigError
    )
    expect(() =>
      loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_PRODUCT_ORIGINS: PUBLIC_ORIGIN }))
    ).toThrow(GatewayConfigError)
  })

  it.each([
    'http://localhost:3041',
    'http://10.0.0.5:3041',
    'https://127.0.0.1:3041',
    'http://127.0.0.1',
    'http://127.0.0.1:3041/api',
    'http://user:pw@127.0.0.1:3041',
  ])('refuses Core base URL %j that is not a literal loopback http origin', (url) => {
    expect(refusal(baseEnv({ PLUGIN_GATEWAY_CORE_BASE_URL: url })).message).toContain(
      'PLUGIN_GATEWAY_CORE_BASE_URL'
    )
  })

  it('accepts an IPv6 loopback Core origin', () => {
    expect(
      loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_CORE_BASE_URL: 'http://[::1]:3041' })).coreBaseUrl
    ).toBe('http://[::1]:3041')
  })

  it('refuses missing required keys, relative asset roots, unknown keys, and out-of-range limits', () => {
    expect(() => loadGatewayConfig({})).toThrow(GatewayConfigError)
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_ASSET_ROOT: 'assets' }))).toThrow(
      GatewayConfigError
    )
    expect(refusal(baseEnv({ PLUGIN_GATEWAY_LISTEN_PROT: '3042' })).message).toContain(
      'PLUGIN_GATEWAY_LISTEN_PROT'
    )
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS: '60000' }))).toThrow(
      GatewayConfigError
    )
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_LISTEN_PORT: '65536' }))).toThrow(
      GatewayConfigError
    )
    expect(() => loadGatewayConfig(baseEnv({ PLUGIN_GATEWAY_MAX_BODY_BYTES: '-1' }))).toThrow(
      GatewayConfigError
    )
  })
})

describe('credential inventory', () => {
  it('admits no database, storage, or cache credential key in the configuration schema', () => {
    // The single exception: the gateway→Core bearer token, which reaches only Core's internal
    // resolution endpoints (no storage, no database). It is named here so a second one cannot hide.
    const credentialKeys = GATEWAY_ENV_KEYS.filter((key) =>
      /TOKEN|SECRET|PASSWORD|_KEY$/u.test(key)
    )
    expect(credentialKeys).toEqual(['PLUGIN_GATEWAY_CORE_TOKEN'])
    for (const key of GATEWAY_ENV_KEYS.filter((name) => name !== 'PLUGIN_GATEWAY_CORE_TOKEN')) {
      expect(key).toMatch(/^PLUGIN_GATEWAY_/u)
      expect(key).not.toMatch(
        /DATABASE|POSTGRES|SUPABASE|REDIS|SECRET|PASSWORD|TOKEN|STORAGE|_KEY$/u
      )
      expect(FORBIDDEN_CREDENTIAL_ENV.some((pattern) => pattern.test(key))).toBe(false)
    }
  })

  it.each([
    'DATABASE_URL',
    'DATABASE_URL_POOLED',
    'PGPASSWORD',
    'PGHOST',
    'POSTGRES_PASSWORD',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_URL',
    'REDIS_URL',
    'AWS_SECRET_ACCESS_KEY',
    'S3_BUCKET',
    'PLUGIN_STORAGE_DSN',
    'SARA_DB_URL',
  ])('refuses to start when %s is present in the environment', (key) => {
    const error = refusal(baseEnv({ [key]: 'value-that-must-not-be-echoed' }))
    expect(error.message).toContain(key)
    expect(error.message).not.toContain('value-that-must-not-be-echoed')
  })

  it.each([
    'database_url',
    'Supabase_Service_Role_Key',
    'JWT_SECRET',
    'SESSION_SECRET',
    'GITHUB_TOKEN',
    'SARA_INTERNAL_API_KEY',
    'OPENAI_APIKEY',
    'PM2_SECRET_KEY',
    'SMTP_PASSWORD',
    'SENTRY_DSN',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ])('refuses any other secret-shaped key %s, case-insensitively', (key) => {
    const error = refusal(baseEnv({ [key]: 'value-that-must-not-be-echoed' }))
    expect(error.message).toContain(key)
    expect(error.message).not.toContain('value-that-must-not-be-echoed')
  })

  it('requires the Core token and does not refuse it as a forbidden credential', () => {
    expect(loadGatewayConfig(baseEnv()).coreToken).toBe(CORE_TOKEN)
    expect(forbiddenCredentialKeys(baseEnv())).toEqual([])
    for (const value of [undefined, '', 'a'.repeat(42), `${'a'.repeat(42)}=`, `${CORE_TOKEN}+/`]) {
      const error = refusal(baseEnv({ PLUGIN_GATEWAY_CORE_TOKEN: value }))
      expect(error.message).toContain('PLUGIN_GATEWAY_CORE_TOKEN')
      if (value !== undefined && value !== '') expect(error.message).not.toContain(value)
    }
  })

  it('never echoes the Core token when another key refuses startup', () => {
    const error = refusal(baseEnv({ PLUGIN_GATEWAY_LISTEN_HOST: '0.0.0.0' }))
    expect(error.message).not.toContain(CORE_TOKEN)
  })

  it('refuses a credential-bearing URL under any key, naming only the key', () => {
    const error = refusal(baseEnv({ SOME_UPSTREAM: 'amqp://svc:hunter2@127.0.0.1:5672/' }))
    expect(error.message).toContain('SOME_UPSTREAM')
    expect(error.message).not.toContain('hunter2')
  })

  it('admits the ordinary process environment a PM2 service carries', () => {
    expect(() =>
      loadGatewayConfig(
        baseEnv({
          PATH: '/usr/bin:/bin',
          HOME: '/root',
          PWD: '/srv/sara',
          OLDPWD: '/',
          LESSKEY: '/etc/lesskey',
          NODE_ENV: 'production',
          PM2_HOME: '/root/.pm2',
          PM2_USAGE: 'CLI',
          pm_id: '7',
          unique_id: 'b0c9',
          NODE_APP_INSTANCE: '0',
          SSH_AUTH_SOCK: '/tmp/agent.sock',
          UPSTREAM: 'http://127.0.0.1:3041/',
        })
      )
    ).not.toThrow()
  })

  it('never echoes a configuration value in a refusal', () => {
    const error = refusal(
      baseEnv({ PLUGIN_GATEWAY_PUBLIC_ORIGIN: 'https://secret-looking-value.test/x?token=abc' })
    )
    expect(error.message).not.toContain('secret-looking-value')
    expect(error.message).not.toContain('token=abc')
  })
})
