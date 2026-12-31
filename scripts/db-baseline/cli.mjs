#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import {
  buildManifest,
  buildRehearsalPlan,
  buildSchemaInventory,
  diffSchemaInventories,
  prettyJson,
  validateDatabaseTarget,
  writeFileAtomic,
} from './lib.mjs'
import { runBaselinePackage } from './runner.mjs'

function usage() {
  process.stderr.write(`Usage:
  node scripts/db-baseline/cli.mjs manifest --root DIR --descriptor PATH [--descriptor PATH...] --output FILE
  node scripts/db-baseline/cli.mjs inventory --input SQL --output FILE
  node scripts/db-baseline/cli.mjs diff --expected JSON --actual JSON --output FILE
  node scripts/db-baseline/cli.mjs validate-target --database-url URL --observed-identity MARKER
  node scripts/db-baseline/cli.mjs plan --manifest JSON --database-url URL --observed-identity MARKER --output FILE
  SARA_BASELINE_DATABASE_URL=<isolated-url> node scripts/db-baseline/cli.mjs run --root DIR --baseline-manifest PATH --forward-manifest PATH
`)
}

function parseArguments(arguments_) {
  const values = new Map()
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index]
    const value = arguments_[index + 1]
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error(`invalid argument near ${flag ?? '<end>'}`)
    }
    const key = flag.slice(2)
    const existing = values.get(key) ?? []
    existing.push(value)
    values.set(key, existing)
  }
  return values
}

function one(values, key) {
  const found = values.get(key) ?? []
  if (found.length !== 1) throw new Error(`exactly one --${key} is required`)
  return found[0]
}

function onlyKnown(values, known) {
  for (const key of values.keys()) {
    if (!known.includes(key)) throw new Error(`unknown option --${key}`)
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command) {
    usage()
    process.exitCode = 2
    return
  }
  const values = parseArguments(rest)
  if (command === 'manifest') {
    onlyKnown(values, ['root', 'descriptor', 'output'])
    const manifest = buildManifest({
      rootPath: one(values, 'root'),
      descriptorPaths: values.get('descriptor') ?? [],
    })
    writeFileAtomic(one(values, 'output'), prettyJson(manifest))
    return
  }
  if (command === 'inventory') {
    onlyKnown(values, ['input', 'output'])
    const input = one(values, 'input')
    const sql = readFileSync(input, 'utf8')
    const inventory = buildSchemaInventory({ sql })
    writeFileAtomic(one(values, 'output'), prettyJson(inventory))
    return
  }
  if (command === 'diff') {
    onlyKnown(values, ['expected', 'actual', 'output'])
    const report = diffSchemaInventories(
      readJson(one(values, 'expected')),
      readJson(one(values, 'actual'))
    )
    writeFileAtomic(one(values, 'output'), prettyJson(report))
    if (!report.equivalent) process.exitCode = 3
    return
  }
  if (command === 'validate-target') {
    onlyKnown(values, ['database-url', 'observed-identity'])
    const target = validateDatabaseTarget({
      databaseUrl: one(values, 'database-url'),
      observedIdentity: one(values, 'observed-identity'),
    })
    process.stdout.write(prettyJson(target))
    return
  }
  if (command === 'plan') {
    onlyKnown(values, ['manifest', 'database-url', 'observed-identity', 'output'])
    const plan = buildRehearsalPlan({
      manifest: readJson(one(values, 'manifest')),
      databaseUrl: one(values, 'database-url'),
      observedIdentity: one(values, 'observed-identity'),
    })
    writeFileAtomic(one(values, 'output'), prettyJson(plan))
    return
  }
  if (command === 'run') {
    onlyKnown(values, ['root', 'baseline-manifest', 'forward-manifest'])
    const result = await runBaselinePackage({
      rootPath: one(values, 'root'),
      baselineManifestPath: one(values, 'baseline-manifest'),
      forwardManifestPath: one(values, 'forward-manifest'),
    })
    process.stdout.write(prettyJson(result))
    return
  }
  usage()
  throw new Error(`unknown command: ${command}`)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`[db-baseline] ERROR: ${error.message}\n`)
  process.exitCode = 1
}
