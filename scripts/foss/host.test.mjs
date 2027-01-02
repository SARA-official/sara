import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const start = fileURLToPath(new URL('./start', import.meta.url))
const host = fileURLToPath(new URL('./host.sh', import.meta.url))
// Programs that only write down how they were called. `docker` answers as the case needs it.
const machine = (docker = 'exit 0') => {
  const home = mkdtempSync(join(tmpdir(), 'sara-host-')), bin = join(home, 'bin')
  mkdirSync(bin)
  for (const [name, body] of [['docker', docker], ['curl', 'exit 0'], ['pnpm', 'exit 0']]) {
    writeFileSync(join(bin, name), `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "${home}/calls"\n${body}\n`, { mode: 0o755 })
  }
  const run = (args, env = {}) => spawnSync(start, args, { encoding: 'utf8', input: '', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env } })
  return { home, bin, run, state: join(home, '.local/state/sara-foss'), calls: () => readFileSync(join(home, 'calls'), 'utf8') }
}

test('configure creates private settings once and never changes them afterwards', () => {
  const { home, run, state } = machine()
  try {
    const first = run(['configure', 'https://sara.example.test/'])
    assert.equal(first.status, 0, first.stderr)
    const files = ['install.env', 'admin.env', 'keys/general-keyring.json', 'keys/api-keyring.json']
    const read = () => files.map(name => readFileSync(join(state, name), 'utf8'))
    const before = read()
    // assert.ok, so that a failure does not print the settings.
    assert.ok(/^PUBLIC_URL=https:\/\/sara\.example\.test$/mu.test(before[0]))
    assert.ok(!before[0].includes('supabase_admin'))
    for (const name of files) assert.equal(statSync(join(state, name)).mode & 0o077, 0, name)
    assert.equal(statSync(state).mode & 0o077, 0)
    // No password reaches the terminal.
    for (const [, secret] of before.join('').matchAll(/(?:PASSWORD|SECRET|KEY)=(\S+)/gu)) assert.ok(!`${first.stdout}${first.stderr}`.includes(secret))
    const second = run(['configure', 'https://other.example.test'])
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /already has its configuration.*Nothing in it was changed.*Its address is https:\/\/sara\.example\.test/su)
    assert.ok(read().every((text, index) => text === before[index]))
  } finally { rmSync(home, { recursive: true }) }
})

test('configure refuses a foreign address, and data whose passwords it does not have', () => {
  const { home, run, state } = machine('[[ "$1 $2" == "volume ls" ]] && echo sara-foss_db; exit 0')
  try {
    assert.notEqual(run(['configure', 'http://sara.example.test']).status, 0)
    assert.match(run(['configure', 'https://demo.hosted-sara.example']).stderr, /hosted SARA environment/u)
    assert.match(run(['configure']).stderr, /holds data of an earlier installation/u)
    assert.ok(!readdirSync(state).includes('install.env'))
  } finally { rmSync(home, { recursive: true }) }
})

test('configure takes over exported variables without creating any', () => {
  const { home, run, state } = machine()
  try {
    const env = { SARA_DEPLOYMENT_MODE: 'foss', DATABASE_URL: 'postgresql://sara_app:x@127.0.0.1:5433/postgres', SARA_DB_V1_DATABASE_URL: 'postgresql://supabase_admin:y@127.0.0.1:5433/postgres' }
    const result = run(['configure'], env)
    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(join(state, 'install.env'), 'utf8'), /^DATABASE_URL=postgresql:\/\/sara_app:x@/mu)
    assert.doesNotMatch(readFileSync(join(state, 'install.env'), 'utf8'), /SUPABASE_URL|supabase_admin/u)
    assert.equal(readFileSync(join(state, 'admin.env'), 'utf8').split('\n')[0], `SARA_DB_V1_DATABASE_URL=${env.SARA_DB_V1_DATABASE_URL}`)
    assert.ok(!readdirSync(join(state, 'keys')).length)
  } finally { rmSync(home, { recursive: true }) }
})

test('temporary access ends after a failure and after an abort, and a failed clean-up is reported', () => {
  // Commands for the container run here, on a file of this test. The database answers with that file and a count.
  const docker = 'shift; while [[ "$1" == -* ]]; do [[ "$1" != -u ]] || shift; shift; done; shift; if [[ "$1" == psql ]]; then q=$(cat); [[ "$q" == *hba_file* ]] && echo "$HBA"; [[ "$q" == *count* ]] && echo "${LEFT:-0}"; exit 0; fi; exec "$@"'
  const { home, bin } = machine(docker), hba = join(home, 'pg_hba.conf'), original = 'local all all peer\nhost all all 127.0.0.1/32 trust\n'
  const run = (work, env = {}) => spawnSync('bash', ['-c', `set -euo pipefail; fail() { echo "$1" >&2; exit 1; }; repo_root=/x; . "${host}"
    db_container=c; DATABASE_URL=postgresql://a:b@127.0.0.1:5433/postgres; work() { open_access 'host all x 1.2.3.4/32 trust' 'host all x ::/0 reject'; cat "$HBA"; ${work}; }; with_access work`],
  { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, HBA: hba, ...env } })
  try {
    chmodSync(home, 0o700)
    for (const [work, status] of [['true', 0], ['false; true', 1], ['kill -TERM $BASHPID; sleep 5', 130]]) {
      writeFileSync(hba, original)
      const result = run(work)
      assert.equal(result.status, status, `${work}: ${result.stderr}`)
      // During the work the rules come first, afterwards the file is as before.
      assert.match(result.stdout, /^# sara-foss temporary rules, begin\nhost all x 1\.2\.3\.4\/32 trust\nhost all x ::\/0 reject\n# .*end\nlocal all all peer\n/u)
      assert.equal(readFileSync(hba, 'utf8'), original, work)
    }
    const left = run('true', { LEFT: '1' })
    assert.equal(left.status, 1)
    assert.match(left.stderr, /ATTENTION.*could not be removed.*close-access/su)
  } finally { rmSync(home, { recursive: true }) }
})

test('a failed build leaves the version unchanged, so that the next try and an update are not refused', () => {
  const start = readFileSync(fileURLToPath(new URL('./start', import.meta.url)), 'utf8')
  const build = start.slice(start.indexOf('\n  build)'), start.indexOf('\n    # Core reads these files only if'))
  const home = mkdtempSync(join(tmpdir(), 'sara-build-')), file = join(home, 'apps/web/src/lib/generated/route-tree.json')
  try {
    for (const folder of ['apps/web/src/lib/generated', 'bin']) mkdirSync(join(home, folder), { recursive: true })
    writeFileSync(file, 'committed\n'); writeFileSync(join(home, 'apps/web/next-env.d.ts'), 'committed\n')
    writeFileSync(join(home, 'bin/pnpm'), `#!/bin/bash\necho rewritten > "${file}"\nexit 1\n`, { mode: 0o755 })
    const git = (...args) => assert.equal(spawnSync('git', ['-C', home, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).status, 0)
    git('init', '-q'); git('add', 'apps'); git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'x')
    const run = spawnSync('bash', ['-c', `set -euo pipefail; fail() { echo "$1" >&2; exit 1; }\n${build.replace('\n  build)', '')}`],
      { cwd: home, encoding: 'utf8', env: { PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home } })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /The build failed/u)
    assert.equal(readFileSync(file, 'utf8'), 'committed\n')
  } finally { rmSync(home, { recursive: true }) }
})

test('an update that fails or is aborted always ends with the old version running', () => {
  const home = mkdtempSync(join(tmpdir(), 'sara-update-')), next = join(home, 'next'), old = join(home, 'old'), log = join(home, 'log')
  const git = (folder, ...args) => {
    const run = spawnSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  }
  try {
    mkdirSync(join(next, 'scripts/foss'), { recursive: true }); mkdirSync(join(home, 'bin'))
    // The commands of one version. FAIL names the one that fails, HANG the one that waits for Ctrl+C.
    writeFileSync(join(next, 'scripts/foss/start'), `#!/bin/bash\ncase "$1" in\n  up) : ;;\nesac\n` +
      `echo "$(basename "$(cd "$(dirname "$0")/../.." && pwd)") $1" >> "${log}"\n` +
      `[[ "$1" != "\${HANG:-}" || "$0" != *next* ]] || { kill -INT "$PPID"; sleep 1; exit 130; }\n[[ "$1" != "\${FAIL:-}" || "$0" != *next* ]] || exit 1\n`, { mode: 0o755 })
    writeFileSync(join(home, 'bin/pnpm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
    git(next, 'init', '-q'); git(next, 'add', '.'); git(next, 'commit', '-qm', 'x')
    assert.equal(spawnSync('git', ['clone', '-q', next, old]).status, 0)
    const run = env => {
      writeFileSync(log, '')
      const result = spawnSync('bash', ['-c', `set -euo pipefail; fail() { echo "$1" >&2; exit 1; }; repo_root="${next}"; SARA_FOSS_STATE_DIR="${home}/state"; . "${host}"
        running_folder() { echo "${old}"; }; is_built() { true; }; has_systemd() { true; }; find_containers() { :; }; find_storage() { :; }
        stop_sara() { echo stop >> "${log}"; }; wait_until_unused() { [[ -z "\${BUSY:-}" ]] || fail busy; }; put_back() { echo "data back" >> "${log}"; }
        cd "${next}"; update ''`], { encoding: 'utf8', env: { PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home, SARA_DB_V1_DATABASE_URL: 'x', ...env } })
      return { ...result, steps: readFileSync(log, 'utf8').trim().split('\n').join(', ') }
    }
    const good = run({})
    assert.equal(good.status, 0, good.stderr)
    assert.equal(good.steps, 'stop, next backup, next migrate, next up')
    // Before the database changes, the old version only starts again. Afterwards the data comes back first.
    for (const [env, status, steps] of [
      [{ BUSY: '1' }, 1, 'stop, old up'],
      [{ FAIL: 'backup' }, 1, 'stop, next backup, old up'],
      [{ HANG: 'backup' }, 130, 'stop, next backup, old up'],
      [{ FAIL: 'migrate' }, 1, 'stop, next backup, next migrate, stop, data back, old up'],
      [{ HANG: 'migrate' }, 1, 'stop, next backup, next migrate, stop, data back, old up'],
      [{ FAIL: 'up' }, 1, 'stop, next backup, next migrate, next up, stop, data back, old up'],
    ]) {
      const result = run(env)
      assert.equal(result.steps, steps, `${JSON.stringify(env)}: ${result.stderr}`)
      assert.equal(result.status, status, JSON.stringify(env))
    }
  } finally { rmSync(home, { recursive: true }) }
})

test('the migration that needs the administrator runs its file once, only while it is pending, and a failure stops the update', () => {
  const docker = 'shift; [[ "$1" != -i ]] || shift; shift; text=$(cat); if [[ "$*" == *single-transaction* ]]; then echo "file: ${text%%$\'\\n\'*}" >> "$HOME/ran"; exit "${FILE_CODE:-0}"; fi; echo "${PENDING:-t}"'
  const { home, bin, state } = machine(docker), migrations = join(home, 'repo/database/migrations'), ran = join(home, 'ran')
  const run = (env = {}) => {
    writeFileSync(ran, '')
    const result = spawnSync('bash', ['-c', `set -euo pipefail; fail() { echo "$1" >&2; exit 1; }; repo_root="${home}/repo"; . "${host}"
      find_containers() { db_container=c; }; neighbour() { :; }; with_access() { echo migrated >> "${ran}"; }; migrate_database`], { encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, SARA_FOSS_STATE_DIR: state, DATABASE_URL: 'postgresql://a:b@127.0.0.1:5433/postgres', SARA_DB_V1_DATABASE_URL: 'x', ...env } })
    return [result.status, readFileSync(ran, 'utf8').trim().split('\n').join(', ')]
  }
  try {
    mkdirSync(migrations, { recursive: true })
    assert.deepEqual(run(), [0, 'migrated'])
    writeFileSync(join(migrations, 'V20990101000000__own_sign_ins.sql'), '-- functions\nSELECT 1;\n')
    assert.deepEqual(run(), [0, 'file: -- functions, migrated'])
    assert.deepEqual(run({ PENDING: 'f' }), [0, 'migrated'])
    assert.deepEqual(run({ FILE_CODE: '3' }), [1, 'file: -- functions'])
  } finally { rmSync(home, { recursive: true }) }
})
