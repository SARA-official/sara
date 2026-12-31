import { readFileSync } from 'node:fs'

// TD-046 S1 fixture: grows RESIDENT memory with Buffers, which V8 tracks as external memory and
// `--max-old-space-size` therefore does not bound. Only a kernel limit (the scope's MemoryMax) can
// stop it. `fill` touches every page so the allocation is real, not lazily mapped.
readFileSync(0)
const retained = []
for (;;) {
  retained.push(Buffer.alloc(16 * 1024 * 1024).fill(1))
}
