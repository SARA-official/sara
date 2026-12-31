import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { buildSync } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// TD-046 S4 host-gated suite: the dedicated-identity proofs P1-P6 of
// docs/progress/plugin-system/runner-process-ownership-design-2026-08-17.md §2.4, taken through
// the REAL mechanism instead of `runuser`: a transient `sara-plugin-runner-hosttest-*.service`
// with the production unit's identity settings runs identity-probe.ts, which spawns a child
// through the delegated-cgroup port (setpriv drop + preload gate). The child reports
// /proc/self/status (Uid/Gid/Groups/Cap*/NoNewPrivs), its cgroup, whether it can read
// /proc/<runner>/environ, setuid back to the runner, or read Core's env files, /root and the
// deploy keys. Outcomes only -- no file content is ever printed.
//
// Runs only when ALL hold: SARA_PLUGIN_IDENTITY_HOST_TESTS=1 (explicit opt-in), Linux, root (to
// start the transient unit), systemd, both users `sara-plugin-runner` and `sara-plugin` exist, and
// Node is installed outside /root at /opt/node/bin/node (ceremony steps 1-2). Root alone, or the
// env var alone, never starts it. It is NOT the S1 containment suite and never runs it.

const RUNNER_USER = 'sara-plugin-runner'
const CHILD_USER = 'sara-plugin'
const NODE = '/opt/node/bin/node'
const SYSTEMD_RUN = '/usr/bin/systemd-run'

const userExists = (name: string): boolean =>
  spawnSync('/usr/bin/getent', ['passwd', name], { stdio: 'ignore' }).status === 0

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const hostGate = (): string | null => {
  if (process.env.SARA_PLUGIN_IDENTITY_HOST_TESTS !== '1') {
    return 'SARA_PLUGIN_IDENTITY_HOST_TESTS=1 is not set (explicit opt-in required)'
  }
  if (process.platform !== 'linux') return 'not Linux'
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) {
    return 'not root — starting the transient runner unit needs the system manager'
  }
  if (!existsSync('/run/systemd/system')) return 'systemd is not the init system'
  if (!executable(SYSTEMD_RUN)) return `no ${SYSTEMD_RUN}`
  for (const user of [RUNNER_USER, CHILD_USER]) {
    if (!userExists(user)) return `user ${user} does not exist (host ceremony step 1 not done)`
  }
  if (!executable(NODE)) return `${NODE} is missing (host ceremony step 2 not done)`
  return null
}

const skipReason = hostGate()
if (skipReason !== null) {
  console.warn(`\n[TD-046 S4 host-gated runner identity suite (P1-P6)] SKIPPED: ${skipReason}\n`)
}

/** Existing files only: a denial of a path that does not exist proves nothing (ENOENT != EACCES). */
const existing = (paths: readonly string[]): string[] => paths.filter((path) => existsSync(path))

const firstFile = (directory: string, pattern: RegExp): string[] => {
  try {
    const name = readdirSync(directory).find((entry) => pattern.test(entry))
    return name === undefined ? [] : [join(directory, name)]
  } catch {
    return []
  }
}

interface ChildReport {
  readonly status: readonly string[]
  readonly cgroup: string
  readonly runnerEnviron: string
  readonly runnerMem: string
  readonly setuidBack: string
  readonly setgroupsRoot: string
  readonly deniedPaths: Record<string, string>
  readonly deniedDirectories: Record<string, string>
}

interface ProbeReport {
  readonly runner: { readonly uid: number; readonly status: readonly string[] }
  readonly identity?: { readonly uid: number; readonly gid: number }
  readonly layout?: { readonly relativeRoot: string }
  readonly placement?: string
  readonly exit?: { readonly code: number | null }
  readonly evidence?: { readonly established: boolean; readonly settled: boolean }
  readonly child?: ChildReport
  readonly leftoverChildren?: number
  readonly error?: string
}

const statusField = (lines: readonly string[], field: string): string =>
  (lines.find((line) => line.startsWith(`${field}:`)) ?? '').slice(field.length + 1).trim()

describe.skipIf(skipReason !== null)('TD-046 S4 dedicated identities on this host', () => {
  let directory = ''
  let report: ProbeReport
  let deniedPaths: string[] = []
  let deniedDirectories: string[] = []
  const unit = `sara-plugin-runner-hosttest-${randomBytes(4).toString('hex')}`

  beforeAll(async () => {
    // World-readable staging: the runner user cannot read anything under /root.
    directory = await mkdtemp(join(tmpdir(), 'sara-plugin-identity-'))
    chmodSync(directory, 0o755)
    buildSync({
      entryPoints: [resolve(__dirname, 'identity-probe.ts')],
      outfile: join(directory, 'probe.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      logLevel: 'warning',
    })
    copyFileSync(
      resolve(__dirname, '../../src/containment/child-preload.mjs'),
      join(directory, 'child-preload.mjs')
    )
    copyFileSync(
      resolve(__dirname, '../fixtures/identity-child.mjs'),
      join(directory, 'identity-child.mjs')
    )
    for (const name of ['probe.cjs', 'child-preload.mjs', 'identity-child.mjs']) {
      chmodSync(join(directory, name), 0o644)
    }
    // Chosen as root, by existence only (never read): P1 Core env, P2 secrets, P4 keys.
    deniedPaths = existing([
      '/srv/sara/sara/apps/core/.env',
      '/srv/sara/sara/.sara/gotrue-service-role.env',
      '/srv/sara/sara-dev/.env.local',
      '/srv/sara/sara-dev/.env.plugin-runner.local',
      ...firstFile('/etc/sara', /\.env$/u),
      '/root/.ssh/id_ed25519',
      '/root/.ssh/authorized_keys',
    ])
    // P3 source and releases, plus /root itself.
    deniedDirectories = existing(['/root', '/srv/sara/sara', '/srv/sara/.sara-releases'])
    const run = spawnSync(
      SYSTEMD_RUN,
      [
        `--unit=${unit}`,
        '--wait',
        '--pipe',
        '--quiet',
        '--collect',
        '--property=User=sara-plugin-runner',
        '--property=Group=sara-plugin-runner',
        '--property=AmbientCapabilities=CAP_SETUID CAP_SETGID',
        '--property=CapabilityBoundingSet=CAP_SETUID CAP_SETGID',
        '--property=NoNewPrivileges=yes',
        '--property=Delegate=yes',
        '--property=MemoryMax=256M',
        '--property=TasksMax=64',
        '--property=RuntimeMaxSec=60',
        `--setenv=SARA_PROBE_DIR=${directory}`,
        `--setenv=SARA_PROBE_CHILD_USER=${CHILD_USER}`,
        `--setenv=SARA_PROBE_DENIED_PATHS=${JSON.stringify(deniedPaths)}`,
        `--setenv=SARA_PROBE_DENIED_DIRECTORIES=${JSON.stringify(deniedDirectories)}`,
        '--',
        NODE,
        join(directory, 'probe.cjs'),
      ],
      { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const line = run.stdout.trim().split('\n').pop() ?? ''
    report = JSON.parse(line === '' ? '{"runner":{"status":[]},"error":"no report"}' : line)
  }, 120_000)

  afterAll(async () => {
    spawnSync('/usr/bin/systemctl', ['stop', '--', `${unit}.service`], { stdio: 'ignore' })
    if (directory !== '') await rm(directory, { recursive: true, force: true })
  })

  it('the probe ran end to end (runner started, child placed and settled)', () => {
    expect(report.error).toBeUndefined()
    expect(report.placement).toBe('placed')
    expect(report.exit?.code).toBe(0)
    expect(report.evidence).toMatchObject({ established: true, settled: true })
    expect(report.leftoverChildren).toBe(0)
  })

  it('the runner is sara-plugin-runner with exactly CAP_SETUID + CAP_SETGID (ambient)', () => {
    const runnerUid = Number(execFileSync('/usr/bin/id', ['-u', RUNNER_USER], { encoding: 'utf8' }))
    expect(report.runner.uid).toBe(runnerUid)
    // CAP_SETGID = bit 6, CAP_SETUID = bit 7.
    expect(statusField(report.runner.status, 'CapEff')).toBe('00000000000000c0')
    expect(statusField(report.runner.status, 'CapBnd')).toBe('00000000000000c0')
    expect(statusField(report.runner.status, 'NoNewPrivs')).toBe('1')
  })

  it('P5 + /proc/<child>/status: Uid/Gid are sara-plugin, no groups, every capability set empty', () => {
    const child = report.child as ChildReport
    const uid = Number(execFileSync('/usr/bin/id', ['-u', CHILD_USER], { encoding: 'utf8' }))
    const gid = Number(execFileSync('/usr/bin/id', ['-g', CHILD_USER], { encoding: 'utf8' }))
    expect(statusField(child.status, 'Uid').split(/\s+/u)).toEqual([uid, uid, uid, uid].map(String))
    expect(statusField(child.status, 'Gid').split(/\s+/u)).toEqual([gid, gid, gid, gid].map(String))
    expect(statusField(child.status, 'Groups')).toBe('')
    for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) {
      expect(statusField(child.status, set)).toBe('0000000000000000')
    }
    expect(statusField(child.status, 'NoNewPrivs')).toBe('1')
    expect(child.setuidBack).toBe('EPERM')
    expect(child.setgroupsRoot).toBe('EPERM')
  })

  it('the child ran inside its own cgroup under the delegated service subtree', () => {
    const child = report.child as ChildReport
    expect(child.cgroup).toMatch(
      new RegExp(`^0::/system\\.slice/${unit}\\.service/plugins/c-hosttest-[0-9a-f]{8}$`, 'u')
    )
  })

  it('the child cannot read /proc/<runner>/environ (the runner Core token)', () => {
    expect((report.child as ChildReport).runnerEnviron).toBe('EACCES')
  })

  it('P1, P2, P4: Core env files, Core secrets and deploy keys are denied to the child', () => {
    expect(deniedPaths.length).toBeGreaterThan(0)
    const outcomes = (report.child as ChildReport).deniedPaths
    for (const path of deniedPaths) expect([path, outcomes[path]]).toEqual([path, 'EACCES'])
  })

  it('P3: /root, the Core source checkout and the release tree are denied to the child', () => {
    const outcomes = (report.child as ChildReport).deniedDirectories
    expect(deniedDirectories).toContain('/root')
    for (const path of deniedDirectories) {
      // Beneath a 0700 /root the answer is EACCES at the first component either way.
      expect([path, outcomes[path]]).toEqual([path, 'EACCES'])
    }
  })

  it('P6: records the mode that P1-P4 rest on (/root 0700) as a visible pin', () => {
    const mode = statSync('/root').mode & 0o777
    console.info(`[TD-046 S4 P6] /root mode ${mode.toString(8)}`)
    expect(mode).toBe(0o700)
  })
})
