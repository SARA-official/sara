import { spawn } from 'node:child_process'

// TD-046 S1 fixture (spawned directly, not through the plugin protocol): an intermediate process
// starts a grandchild in a NEW SESSION (`detached: true` = setsid) and exits, so the grandchild is
// reparented away and sits outside the child's process group. A process-group kill cannot reach
// it; only the cgroup can. The grandchild exits on its own after 30 s as a host-safety net.
const pidFile = process.env.SARA_TEST_PID_FILE
const intermediate = spawn(
  process.execPath,
  [
    '-e',
    `const { spawn } = require('node:child_process')
     const { writeFileSync } = require('node:fs')
     const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
       detached: true,
       stdio: 'ignore',
     })
     g.unref()
     writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
  ],
  { stdio: 'ignore' }
)
intermediate.on('exit', () => undefined)
setInterval(() => undefined, 1_000)
