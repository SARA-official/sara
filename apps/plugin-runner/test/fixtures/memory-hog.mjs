import { readFileSync } from 'node:fs'

// OPS-702 fixture: reads its invocation like every other fixture, then grows the V8 old-space
// heap without bound. Long-lived JS strings are used (not `Buffer.alloc`/TypedArrays, which V8
// tracks as external memory) so this reliably exhausts whatever `--max-old-space-size` the runner
// injects, instead of exhausting host RAM. Never produces a result line: a real child killed for
// exceeding the runner's memory ceiling never gets the chance to.
readFileSync(0)
const retained = []
for (;;) {
  retained.push('x'.repeat(200_000))
}
