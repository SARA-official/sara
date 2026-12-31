import { readFileSync, writeFileSync } from 'node:fs'

readFileSync(0)
writeFileSync(1, Buffer.from([0xc3, 0x28, 0x0a]))
