import { readFileSync } from 'node:fs'

// TD-046 S1 negative-pole fixture: prints the exact V8 heap-limit marker AND exits with the code
// the V8 classifier accepts as an abnormal abort (134 = 128 + SIGABRT), without exhausting any
// memory. The stderr classifier alone is forged by this; the kernel `oom_kill` counter is not.
// Exit code instead of `process.abort()`, so no core dump is produced on the host.
readFileSync(0)
process.stderr.write(
  'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n'
)
process.exitCode = 134
