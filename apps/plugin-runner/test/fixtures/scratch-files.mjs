import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const invocation = JSON.parse(readFileSync(0, 'utf8'))
writeFileSync(join(process.env.SARA_PLUGIN_SCRATCH, 'one.txt'), '')
writeFileSync(join(process.env.SARA_PLUGIN_SCRATCH, 'two.txt'), '')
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
