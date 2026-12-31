import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { format, resolveConfig } from 'prettier'
import { generateJsonSchemas, serializeGeneratedJsonSchema } from '../src/json-schema'

const output = fileURLToPath(new URL('../schemas/', import.meta.url))
mkdirSync(output, { recursive: true })

// The checked-in artifacts are formatted by the repository formatter (lint-staged runs it on
// commit). Apply the same formatter here so regeneration reproduces the checked-in bytes exactly;
// src/schema-drift.test.ts asserts that byte identity.
// tsx runs this script as CommonJS, so there is no top-level await.
const main = async (): Promise<void> => {
  for (const [filename, schema] of Object.entries(generateJsonSchemas())) {
    const path = fileURLToPath(new URL(filename, new URL('../schemas/', import.meta.url)))
    writeFileSync(
      path,
      await format(serializeGeneratedJsonSchema(schema), {
        ...(await resolveConfig(path)),
        filepath: path,
      }),
      'utf8'
    )
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
