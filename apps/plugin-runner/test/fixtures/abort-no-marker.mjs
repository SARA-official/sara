import { readFileSync } from 'node:fs'

// OPS-702 negative-pole fixture: aborts with SIGABRT (the same signal a V8 heap-limit kill
// produces) but never prints the V8 "FATAL ERROR: ... JavaScript heap out of memory" marker. A
// memory-limit classifier that keys off the signal alone would misclassify this as
// `PLUGIN_MEMORY_LIMIT`; it must stay a generic `PLUGIN_RUNNER_CRASH`.
readFileSync(0)
process.abort()
