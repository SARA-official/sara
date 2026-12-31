import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * TD-046 S3: the complete environment contract of the plugin runner SERVICE (`src/main.ts`).
 *
 * Every key the process reads is listed here; an unknown `PLUGIN_RUNNER_*` key refuses startup so a
 * typo cannot fall back to a default. The one credential the runner holds is its runner->Core
 * service token (`PLUGIN_RUNNER_CORE_TOKEN`, Core's `SARA_PLUGIN_RUNNER_CORE_TOKEN`). It holds no
 * database, storage, cache or Core application secret, and it refuses to start (exit 78) when one is
 * present in its environment at all -- the precedent is the plugin gateway's `config.ts`. Problems
 * name keys and rules, never values.
 *
 * What this does NOT give yet (TD-046 S4): the runner and its children still run as root, the
 * user Core runs as. A separate process with a filtered environment removes Core's secrets from the
 * runner's MEMORY; it does not stop a root process from reading them from disk.
 */
export const RUNNER_ENV_KEYS = [
  'PLUGIN_RUNNER_ID',
  'PLUGIN_RUNNER_CORE_BASE_URL',
  'PLUGIN_RUNNER_CORE_TOKEN',
  'PLUGIN_RUNNER_BUNDLE_ROOT',
  'PLUGIN_RUNNER_SCRATCH_ROOT',
  'PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS',
  'PLUGIN_RUNNER_IDLE_POLL_MS',
  'PLUGIN_RUNNER_CORE_TIMEOUT_MS',
  'PLUGIN_RUNNER_DRAIN_TIMEOUT_MS',
  'PLUGIN_RUNNER_CANCEL_GRACE_MS',
  'PLUGIN_RUNNER_MEMORY_LIMIT_MB',
  'PLUGIN_RUNNER_LEASE_DURATION_MS',
  'PLUGIN_RUNNER_LEASE_RENEWAL_MS',
  // TD-046 S1's opt-in kernel containment, same key and values as in Core's in-process host.
  'SARA_PLUGIN_CHILD_CONTAINMENT',
  'SARA_PLUGIN_CHILD_CONTAINMENT_OWNER',
  // TD-046 S4: the OS user plugin children run as (resolved by name at start). Requires the
  // delegated-cgroup containment; unset = children run as the runner (the S3 identity gap).
  'PLUGIN_RUNNER_CHILD_USER',
] as const

export type RunnerEnvKey = (typeof RUNNER_ENV_KEYS)[number]

/** At least 43 base64url characters, i.e. at least 32 bytes (Core's `isWellFormedServiceToken`). */
export const RUNNER_CORE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}$/u

/**
 * Environment names that denote a database, cache, storage or other secret. Their mere presence
 * refuses startup: PM2 must start the runner with a filtered environment (`filter_env`), and a leak
 * fails loudly instead of sitting in the runner's memory where a child could look for it.
 */
export const FORBIDDEN_CREDENTIAL_ENV: readonly RegExp[] = [
  /^DATABASE_/iu,
  /^DATABASE$/iu,
  /^PG[A-Z_]*$/iu,
  /^POSTGRES/iu,
  /^SUPABASE/iu,
  /^REDIS/iu,
  /^S3_/iu,
  /^AWS_/iu,
  /^MINIO_/iu,
  /SERVICE_ROLE/iu,
  /^PLUGIN_STORAGE/iu,
  /^SARA_DB/iu,
  /^JWT/iu,
  /(?:^|_)(?:SECRETS?|TOKENS?|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|KEYS?|APIKEY|DSN|COOKIE|KEYRING)(?:_|$)/iu,
]

/** A value that embeds credentials in a URL (`scheme://user:password@host`), whatever its key. */
const CREDENTIAL_URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]*@/iu

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const OWNER_KEY = /^[a-z0-9]{1,16}$/u
const CHILD_USER = /^[a-z_][a-z0-9_-]{0,31}$/u

export type ChildContainmentMode = 'none' | 'systemd-scope' | 'delegated-cgroup'

export interface RunnerServiceConfig {
  readonly runnerId: string
  /** Core loopback origin, e.g. `http://127.0.0.1:3041`. */
  readonly coreBaseUrl: string
  /** Bearer credential for Core's `/internal/plugin-runner/v1/*`. Never logged or echoed. */
  readonly coreToken: string
  /** Absolute directory holding one built bundle directory per plugin slug. */
  readonly bundleRoot: string
  readonly scratchRoot: string
  readonly maxConcurrentInvocations: number
  readonly idlePollMs: number
  readonly coreTimeoutMs: number
  readonly drainTimeoutMs: number
  readonly cancelGraceMs: number
  readonly memoryLimitMb: number | undefined
  readonly leaseDurationMs: number
  readonly leaseRenewalMs: number
  readonly containment: {
    readonly mode: ChildContainmentMode
    readonly ownerKey: string
  }
  /** TD-046 S4: the configured child user name; null = no identity separation. */
  readonly childUser: string | null
}

export class RunnerConfigError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(`Plugin runner configuration refused: ${problems.join('; ')}`)
    this.name = 'RunnerConfigError'
    this.problems = problems
  }
}

type Env = Readonly<Record<string, string | undefined>>

const integer = (
  env: Env,
  key: RunnerEnvKey,
  fallback: number,
  min: number,
  max: number,
  problems: string[]
): number => {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d{1,10}$/u.test(raw)) {
    problems.push(`${key} must be a decimal integer`)
    return fallback
  }
  const value = Number(raw)
  if (value < min || value > max) {
    problems.push(`${key} must be between ${min} and ${max}`)
    return fallback
  }
  return value
}

const loopbackCoreOrigin = (value: string): string | null => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  // Literal loopback only: `localhost` goes through the resolver and is no loopback guarantee.
  if (url.protocol !== 'http:') return null
  if (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') return null
  if (url.username !== '' || url.password !== '' || url.port === '') return null
  if (url.origin !== value) return null
  return url.origin
}

const absolutePath = (value: string | undefined): string | null =>
  value !== undefined && value !== '' && isAbsolute(value) && !value.includes('\0') ? value : null

/** Names of keys that denote a credential the runner must never hold (sorted; never values). */
export const forbiddenCredentialKeys = (env: Env): string[] => {
  const known = new Set<string>(RUNNER_ENV_KEYS)
  return Object.keys(env)
    .filter((key) => env[key] !== undefined && !known.has(key))
    .filter(
      (key) =>
        FORBIDDEN_CREDENTIAL_ENV.some((pattern) => pattern.test(key)) ||
        CREDENTIAL_URL_VALUE.test(env[key] as string)
    )
    .sort()
}

export const LEASE_DURATION_MS = 30_000
export const LEASE_RENEWAL_MS = 5_000

export const loadRunnerConfig = (env: Env): RunnerServiceConfig => {
  const problems: string[] = []

  const credentials = forbiddenCredentialKeys(env)
  if (credentials.length > 0) {
    problems.push(
      `credential-bearing environment keys are present and refused: ${credentials.join(', ')}`
    )
  }

  const known = new Set<string>(RUNNER_ENV_KEYS)
  const unknown = Object.keys(env)
    .filter((key) => key.startsWith('PLUGIN_RUNNER_') && !known.has(key))
    .sort()
  if (unknown.length > 0) problems.push(`unknown runner keys: ${unknown.join(', ')}`)

  const runnerId = env.PLUGIN_RUNNER_ID ?? ''
  if (!UUID.test(runnerId)) problems.push('PLUGIN_RUNNER_ID must be a lowercase UUID')

  const coreBaseUrl = loopbackCoreOrigin(env.PLUGIN_RUNNER_CORE_BASE_URL ?? '')
  if (coreBaseUrl === null) {
    problems.push(
      'PLUGIN_RUNNER_CORE_BASE_URL must be an http origin on 127.0.0.1 or [::1] with an explicit port'
    )
  }

  const coreToken = env.PLUGIN_RUNNER_CORE_TOKEN ?? ''
  if (!RUNNER_CORE_TOKEN_PATTERN.test(coreToken)) {
    problems.push(
      'PLUGIN_RUNNER_CORE_TOKEN is required and must be at least 43 base64url characters (32 bytes)'
    )
  }

  const bundleRoot = absolutePath(env.PLUGIN_RUNNER_BUNDLE_ROOT)
  if (bundleRoot === null) problems.push('PLUGIN_RUNNER_BUNDLE_ROOT must be an absolute path')

  const scratchRaw = env.PLUGIN_RUNNER_SCRATCH_ROOT
  const scratchRoot =
    scratchRaw === undefined || scratchRaw === ''
      ? join(tmpdir(), 'sara-plugin-runner-scratch')
      : absolutePath(scratchRaw)
  if (scratchRoot === null) problems.push('PLUGIN_RUNNER_SCRATCH_ROOT must be an absolute path')

  const memoryRaw = env.PLUGIN_RUNNER_MEMORY_LIMIT_MB
  const memoryLimitMb =
    memoryRaw === undefined || memoryRaw === ''
      ? undefined
      : integer(env, 'PLUGIN_RUNNER_MEMORY_LIMIT_MB', 256, 32, 2048, problems)

  const containmentRaw = env.SARA_PLUGIN_CHILD_CONTAINMENT ?? ''
  let mode: ChildContainmentMode = 'none'
  if (containmentRaw === 'systemd-scope') mode = 'systemd-scope'
  else if (containmentRaw === 'delegated-cgroup') mode = 'delegated-cgroup'
  else if (containmentRaw !== '') {
    problems.push(
      'SARA_PLUGIN_CHILD_CONTAINMENT must be unset, "systemd-scope" or "delegated-cgroup"'
    )
  }
  const childUserRaw = env.PLUGIN_RUNNER_CHILD_USER ?? ''
  if (childUserRaw !== '' && !CHILD_USER.test(childUserRaw)) {
    problems.push('PLUGIN_RUNNER_CHILD_USER must match [a-z_][a-z0-9_-]{0,31}')
  }
  // Identity separation is only meaningful with a non-root runner in a delegated subtree:
  // systemd-scope needs a root runner, and without containment a child that double-forks keeps
  // running as the child user after its attempt ended.
  if (childUserRaw !== '' && mode !== 'delegated-cgroup') {
    problems.push(
      'PLUGIN_RUNNER_CHILD_USER requires SARA_PLUGIN_CHILD_CONTAINMENT=delegated-cgroup'
    )
  }
  const ownerRaw = env.SARA_PLUGIN_CHILD_CONTAINMENT_OWNER ?? ''
  if (ownerRaw !== '' && !OWNER_KEY.test(ownerRaw)) {
    problems.push('SARA_PLUGIN_CHILD_CONTAINMENT_OWNER must be 1 to 16 characters [a-z0-9]')
  }
  // Distinct from Core's in-process default (derived from its working directory), so neither
  // reaps the other's scopes at start-up.
  const ownerKey =
    ownerRaw !== ''
      ? ownerRaw
      : `r${createHash('sha256').update(runnerId).digest('hex').slice(0, 12)}`

  const leaseDurationMs = integer(
    env,
    'PLUGIN_RUNNER_LEASE_DURATION_MS',
    LEASE_DURATION_MS,
    2_000,
    60_000,
    problems
  )
  const leaseRenewalMs = integer(
    env,
    'PLUGIN_RUNNER_LEASE_RENEWAL_MS',
    LEASE_RENEWAL_MS,
    500,
    30_000,
    problems
  )
  // A renewal must land well inside the lease, or one slow round trip loses it.
  if (leaseRenewalMs * 2 > leaseDurationMs) {
    problems.push(
      'PLUGIN_RUNNER_LEASE_RENEWAL_MS must be at most half of PLUGIN_RUNNER_LEASE_DURATION_MS'
    )
  }
  const drainTimeoutMs = integer(
    env,
    'PLUGIN_RUNNER_DRAIN_TIMEOUT_MS',
    25_000,
    0,
    120_000,
    problems
  )
  const cancelGraceMs = integer(
    env,
    'PLUGIN_RUNNER_CANCEL_GRACE_MS',
    10_000,
    1_000,
    60_000,
    problems
  )

  const config: RunnerServiceConfig = {
    runnerId,
    coreBaseUrl: coreBaseUrl ?? '',
    coreToken,
    bundleRoot: bundleRoot ?? '',
    scratchRoot: scratchRoot ?? '',
    maxConcurrentInvocations: integer(
      env,
      'PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS',
      2,
      1,
      16,
      problems
    ),
    idlePollMs: integer(env, 'PLUGIN_RUNNER_IDLE_POLL_MS', 1_000, 100, 60_000, problems),
    coreTimeoutMs: integer(env, 'PLUGIN_RUNNER_CORE_TIMEOUT_MS', 15_000, 500, 60_000, problems),
    drainTimeoutMs,
    cancelGraceMs,
    memoryLimitMb,
    leaseDurationMs,
    leaseRenewalMs,
    containment: { mode, ownerKey },
    childUser: childUserRaw === '' ? null : childUserRaw,
  }

  if (problems.length > 0) throw new RunnerConfigError(problems)
  return config
}
