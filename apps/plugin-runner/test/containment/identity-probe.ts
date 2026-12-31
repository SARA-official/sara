import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveChildIdentity } from '../../src/containment/child-identity'
import { createDelegatedCgroupProcess } from '../../src/containment/delegated-cgroup'

/**
 * TD-046 S4 host probe: the RUNNER side of runner-identity.host.test.ts.
 *
 * Bundled by that test (esbuild) into a world-readable temporary directory and started by it with
 * `systemd-run` as a transient `sara-plugin-runner-hosttest-*.service` with the production unit's
 * identity settings (User=sara-plugin-runner, AmbientCapabilities and CapabilityBoundingSet
 * CAP_SETUID CAP_SETGID, NoNewPrivileges=yes, Delegate=yes). It resolves the child identity, takes
 * over the delegated cgroup, spawns `identity-child.mjs` through the real delegated-cgroup port
 * (setpriv drop + preload gate) and prints one JSON report line: what the runner observed plus
 * what the child observed about itself. It never prints file contents -- only outcomes.
 */

const MIB = 1024 * 1024

const collect = async (stream: AsyncIterable<unknown>): Promise<string> => {
  let text = ''
  for await (const chunk of stream) text += String(chunk)
  return text
}

const main = async (): Promise<void> => {
  const directory = process.env.SARA_PROBE_DIR ?? ''
  const childUser = process.env.SARA_PROBE_CHILD_USER ?? 'sara-plugin'
  const report: Record<string, unknown> = {
    runner: {
      uid: process.getuid?.(),
      gid: process.getgid?.(),
      status: readFileSync('/proc/self/status', 'utf8')
        .split('\n')
        .filter((line) => /^(?:Uid|Gid|Groups|Cap(?:Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs):/u.test(line)),
    },
  }
  try {
    const identity = await resolveChildIdentity(childUser)
    const port = await createDelegatedCgroupProcess({
      nodeExecutable: process.execPath,
      preloadPath: join(directory, 'child-preload.mjs'),
      limits: { memoryMaxBytes: 128 * MIB, tasksMax: 32, cpuQuotaPercent: 50, runtimeMaxSec: 30 },
      childIdentity: identity,
    })
    const child = port.spawn({
      executable: process.execPath,
      arguments: [join(directory, 'identity-child.mjs')],
      cwd: directory,
      environment: {
        SARA_PLUGIN_ATTEMPT_ID: 'hosttest',
        SARA_PROBE_RUNNER_PID: String(process.pid),
        SARA_PROBE_RUNNER_UID: String(process.getuid?.() ?? -1),
        SARA_PROBE_DENIED_PATHS: process.env.SARA_PROBE_DENIED_PATHS ?? '',
        SARA_PROBE_DENIED_DIRECTORIES: process.env.SARA_PROBE_DENIED_DIRECTORIES ?? '',
      },
    })
    await child.input.end()
    const [output, placement, exit] = await Promise.all([
      collect(child.resultOutput),
      child.placementSettled,
      child.wait(),
    ])
    report.identity = identity
    report.layout = port.layout
    report.placement = placement
    report.exit = exit
    report.evidence = await child.containment?.evidence()
    report.child = JSON.parse(output) as unknown
    report.leftoverChildren = await port.reapLeftovers()
  } catch (error) {
    report.error = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'
  }
  process.stdout.write(`${JSON.stringify(report)}\n`)
}

void main()
