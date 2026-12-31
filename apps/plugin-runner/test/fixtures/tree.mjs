import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

readFileSync(0)
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
})
writeFileSync(join(process.env.SARA_PLUGIN_SCRATCH, 'grandchild.pid'), String(grandchild.pid))
setInterval(() => undefined, 1_000)
