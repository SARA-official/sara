import { readFileSync, writeFileSync } from 'node:fs'

const invocation = JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(2, Buffer.from([0xc3, 0x28]))
writeFileSync(
  1,
  `${JSON.stringify({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: invocation.dispatch_id,
    attempt_id: invocation.attempt_id,
    ok: true,
    result: null,
  })}\n`
)
