import { readFileSync } from 'node:fs'

// OPS-702 negative-pole fixture: prints the exact V8 heap-limit marker text to stderr -- what a
// plugin could do to try to forge a `PLUGIN_MEMORY_LIMIT` classification -- but exits normally
// (no signal, non-zero code), never actually exhausting the heap. A classifier that keys off the
// marker text alone would misclassify this; it must require the abnormal V8 abort exit shape too,
// so this stays a generic `PLUGIN_RUNNER_CRASH`.
readFileSync(0)
process.stderr.write(
  'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n'
)
process.exitCode = 23
