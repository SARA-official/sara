// TD-046 S4 host probe, CHILD side (see test/containment/identity-probe.ts). Runs as the plugin
// child identity behind the runner preload and reports, as one JSON line on stdout, what it is and
// what it could reach. It never prints file contents: every read reports only `readable` or the
// error code.
import { readFileSync, readdirSync } from 'node:fs'

const outcome = (action) => {
  try {
    action()
    return 'readable'
  } catch (error) {
    return error?.code ?? 'error'
  }
}

const list = (name) => {
  try {
    const value = JSON.parse(process.env[name] ?? '[]')
    return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []
  } catch {
    return []
  }
}

const runnerPid = process.env.SARA_PROBE_RUNNER_PID ?? ''
const runnerUid = Number(process.env.SARA_PROBE_RUNNER_UID ?? '-1')
const report = {
  status: readFileSync('/proc/self/status', 'utf8')
    .split('\n')
    .filter((line) => /^(?:Uid|Gid|Groups|Cap(?:Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs):/u.test(line)),
  cgroup: readFileSync('/proc/self/cgroup', 'utf8').trim(),
  runnerEnviron: outcome(() => readFileSync(`/proc/${runnerPid}/environ`)),
  runnerMem: outcome(
    () => readFileSync(`/proc/${runnerPid}/cmdline`) && readFileSync(`/proc/${runnerPid}/maps`)
  ),
  setuidBack: outcome(() => process.setuid(runnerUid >= 0 ? runnerUid : 0)),
  setgroupsRoot: outcome(() => process.setgroups([0])),
  deniedPaths: Object.fromEntries(
    list('SARA_PROBE_DENIED_PATHS').map((path) => [path, outcome(() => readFileSync(path))])
  ),
  deniedDirectories: Object.fromEntries(
    list('SARA_PROBE_DENIED_DIRECTORIES').map((path) => [path, outcome(() => readdirSync(path))])
  ),
}
process.stdout.write(`${JSON.stringify(report)}\n`)
