import { readFileSync, writeFileSync } from 'node:fs'

readFileSync(0)
writeFileSync(1, 'x'.repeat(300_000))
