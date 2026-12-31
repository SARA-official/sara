import { readFileSync, writeFileSync } from 'node:fs'

const invocation = JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(
  1,
  `${JSON.stringify({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: invocation.dispatch_id,
    attempt_id: invocation.attempt_id,
    ok: true,
    result: {
      environment_keys: Object.keys(process.env).sort(),
      input: invocation.input,
    },
  })}\n`
)
process.stderr.write('fixture log\n')
