import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, readFileSync } from 'node:fs'

/**
 * TD-046 S4: the dedicated OS identity plugin children run as.
 *
 * Decision D1: two users. The runner runs as `sara-plugin-runner` and holds exactly CAP_SETUID and
 * CAP_SETGID (ambient, from its systemd unit); every plugin child runs as `sara-plugin`. One shared
 * user would be no boundary at all: a child running as the runner's uid may read
 * `/proc/<runner>/environ`, which carries the runner's Core token.
 *
 * WHY `setpriv` AND NOT Node's `spawn({ uid, gid })` (the choice the task asked to justify):
 *
 * - Node (libuv) calls setgroups(0)/setgid/setuid in the forked child and then execs. From a
 *   NON-ROOT runner (uid != 0) a setuid() to another non-zero uid does NOT clear the capability
 *   sets (capabilities(7): the clearing rule fires only when a uid leaves 0). The runner's AMBIENT
 *   CAP_SETUID/CAP_SETGID therefore survive into the exec'd plugin child, which could setuid()
 *   straight back to `sara-plugin-runner` and read the runner's environment and memory. libuv has no
 *   way to drop ambient or inheritable capabilities, and none to set no_new_privs.
 * - `setpriv --reuid --regid --clear-groups --no-new-privs --inh-caps=-all --ambient-caps=-all`
 *   does all of that in one exec, before the child's Node starts: supplementary groups empty,
 *   inheritable and ambient sets empty (so the exec of Node yields empty permitted and effective
 *   sets), and no_new_privs so no setuid binary on the host can hand a privilege back.
 * - The bounding set is NOT touched: lowering it needs CAP_SETPCAP, which the runner deliberately
 *   lacks. The unit's CapabilityBoundingSet already limits it to CAP_SETUID CAP_SETGID, and with
 *   empty permitted/inheritable/ambient sets plus no_new_privs nothing can re-acquire those two.
 *
 * Every refusal names rules and user names (configuration, not secrets), never a value read from
 * the environment.
 */

export interface ChildIdentity {
  readonly user: string
  readonly uid: number
  readonly gid: number
}

export interface RunnerIds {
  readonly uid: number
  readonly euid: number
  readonly gid: number
  readonly egid: number
}

export class ChildIdentityUnavailableError extends Error {
  constructor(reason: string) {
    super(`Plugin child identity is unavailable: ${reason}`)
    this.name = 'ChildIdentityUnavailableError'
  }
}

export const CHILD_USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/u
export const DEFAULT_SETPRIV_PATH = '/usr/bin/setpriv'
const DEFAULT_GETENT_PATH = '/usr/bin/getent'
const CAP_SETGID = 6n
const CAP_SETUID = 7n

export interface ChildIdentityDependencies {
  /** The raw `getent passwd <name>` line, or null when the user does not exist. */
  readonly lookupPasswd: (name: string) => Promise<string | null>
  readonly runnerIds: () => RunnerIds
  /** `/proc/self/status` of the runner. */
  readonly readSelfStatus: () => string
  readonly isExecutable: (path: string) => boolean
}

/** Parses one passwd line for exactly `name`; null on any shape it does not recognise. */
export const parsePasswdEntry = (
  line: string,
  name: string
): { readonly uid: number; readonly gid: number } | null => {
  const fields = line.trim().split(':')
  if (fields.length !== 7 || fields[0] !== name) return null
  const [uidText, gidText] = [fields[2] ?? '', fields[3] ?? '']
  if (!/^\d{1,10}$/u.test(uidText) || !/^\d{1,10}$/u.test(gidText)) return null
  const uid = Number(uidText)
  const gid = Number(gidText)
  // 4294967295 is (uid_t)-1, "no change" to setresuid; never a real identity.
  if (uid >= 4294967295 || gid >= 4294967295) return null
  return { uid, gid }
}

/** The `CapEff` mask from a `/proc/<pid>/status` text; null when absent or malformed. */
export const capabilityMask = (
  statusText: string,
  field: 'CapEff' | 'CapPrm' | 'CapInh' | 'CapAmb' | 'CapBnd'
): bigint | null => {
  const match = new RegExp(`^${field}:\\s*([0-9a-f]{1,16})$`, 'mu').exec(statusText)
  return match?.[1] === undefined ? null : BigInt(`0x${match[1]}`)
}

const hasCapability = (mask: bigint, capability: bigint): boolean =>
  ((mask >> capability) & 1n) === 1n

/**
 * Refuses a child identity that is no separation: root, the runner's own uid or gid (real or
 * effective), or group 0. Exported so the process port re-asserts it at every spawn.
 */
export const assertSeparatedFromRunner = (identity: ChildIdentity, runner: RunnerIds): void => {
  if (identity.uid === 0 || identity.gid === 0) {
    throw new ChildIdentityUnavailableError(
      `child user ${identity.user} resolves to uid or gid 0; plugin children never run as root`
    )
  }
  if (identity.uid === runner.uid || identity.uid === runner.euid) {
    throw new ChildIdentityUnavailableError(
      `child user ${identity.user} is the runner's own uid; the runner refuses to spawn children ` +
        'as itself when identity separation is configured'
    )
  }
  if (identity.gid === runner.gid || identity.gid === runner.egid) {
    throw new ChildIdentityUnavailableError(
      `child user ${identity.user} shares the runner's gid; a shared group is no boundary`
    )
  }
}

/**
 * Resolves the configured child user by NAME at start (uid/gid are allocated by
 * `useradd --system` and deliberately not pinned), and proves the runner can switch to it.
 * Any failure throws: there is no fallback to running children as the runner.
 */
export const resolveChildIdentity = async (
  user: string,
  dependencies: Partial<ChildIdentityDependencies> = {},
  setprivPath: string = DEFAULT_SETPRIV_PATH
): Promise<ChildIdentity> => {
  const composed: ChildIdentityDependencies = { ...defaultIdentityDependencies(), ...dependencies }
  if (!CHILD_USER_NAME.test(user)) {
    throw new ChildIdentityUnavailableError('child user name must match [a-z_][a-z0-9_-]{0,31}')
  }
  const line = await composed.lookupPasswd(user)
  if (line === null) {
    throw new ChildIdentityUnavailableError(`configured child user ${user} does not exist`)
  }
  const entry = parsePasswdEntry(line, user)
  if (entry === null) {
    throw new ChildIdentityUnavailableError(`passwd entry for ${user} is not recognisable`)
  }
  const identity: ChildIdentity = { user, uid: entry.uid, gid: entry.gid }
  const runner = composed.runnerIds()
  assertSeparatedFromRunner(identity, runner)
  if (!setprivPath.startsWith('/') || !composed.isExecutable(setprivPath)) {
    throw new ChildIdentityUnavailableError(`setpriv is not executable at ${setprivPath}`)
  }
  // A root runner may switch anyway; a non-root runner needs both capabilities in its effective
  // set now, not at the first spawn -- a unit without them must not start.
  if (runner.euid !== 0) {
    const effective = capabilityMask(composed.readSelfStatus(), 'CapEff')
    if (
      effective === null ||
      !hasCapability(effective, CAP_SETUID) ||
      !hasCapability(effective, CAP_SETGID)
    ) {
      throw new ChildIdentityUnavailableError(
        'the runner lacks CAP_SETUID and CAP_SETGID in its effective set ' +
          '(the unit must grant them as AmbientCapabilities)'
      )
    }
  }
  return identity
}

/**
 * The `setpriv` options (before `--`) that drop one child to `identity`. Numeric ids, so no NSS
 * lookup happens between resolution at start and the switch.
 */
export const identityDropArguments = (identity: ChildIdentity): string[] => [
  `--reuid=${identity.uid}`,
  `--regid=${identity.gid}`,
  '--clear-groups',
  '--no-new-privs',
  '--inh-caps=-all',
  '--ambient-caps=-all',
]

/**
 * Removes what a child left in its scratch directory, AS the child identity. The runner cannot:
 * the files belong to the child uid, and a directory the child made 0700 is closed to the runner
 * (it holds no CAP_DAC_OVERRIDE/CAP_FOWNER by design). The fixed script walks with lstat (no
 * symlink is followed), restores owner write on the child's own directories and removes every
 * entry; the scratch directory itself stays, for the runner to remove.
 */
const REAPER_SCRIPT =
  "const f=require('node:fs'),p=require('node:path');const d=process.argv[1];" +
  'const fix=(x)=>{let s;try{s=f.lstatSync(x)}catch{return}if(!s.isDirectory())return;' +
  'try{f.chmodSync(x,0o700)}catch{}for(const c of f.readdirSync(x))fix(p.join(x,c))};' +
  'for(const e of f.readdirSync(d)){const t=p.join(d,e);fix(t);f.rmSync(t,{recursive:true,force:true})}'

export const createScratchReaper =
  (
    identity: ChildIdentity,
    nodeExecutable: string,
    setprivPath: string = DEFAULT_SETPRIV_PATH,
    timeoutMs = 15_000
  ) =>
  (directory: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (!directory.startsWith('/') || directory.includes('\0')) {
        reject(new Error('Scratch reaper needs an absolute path.'))
        return
      }
      const child = spawn(
        setprivPath,
        [...identityDropArguments(identity), '--', nodeExecutable, '-e', REAPER_SCRIPT, directory],
        { env: {}, shell: false, stdio: 'ignore', timeout: timeoutMs, windowsHide: true }
      )
      child.once('error', reject)
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`Scratch reaper exited with ${String(code)}.`))
      )
    })

const defaultIdentityDependencies = (): ChildIdentityDependencies => ({
  lookupPasswd: (name) =>
    new Promise((resolve, reject) => {
      execFile(
        DEFAULT_GETENT_PATH,
        ['passwd', name],
        { shell: false, timeout: 10_000, maxBuffer: 64 * 1024, env: { LANG: 'C' } },
        (error, stdout) => {
          if (error === null) resolve(String(stdout))
          // getent exits 2 when the key is not found.
          else if (error.code === 2) resolve(null)
          else reject(new ChildIdentityUnavailableError('getent passwd failed'))
        }
      )
    }),
  runnerIds: () => ({
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
    egid: process.getegid?.() ?? -1,
  }),
  readSelfStatus: () => readFileSync('/proc/self/status', 'utf8'),
  isExecutable: (path) => {
    try {
      accessSync(path, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  },
})
