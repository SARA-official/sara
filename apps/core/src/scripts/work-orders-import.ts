/**
 * Imports Themen, milestones and orders from JSON files into the Eingang of a project, as the
 * employee "Claude". Safe to repeat; entries a person has touched are never changed again.
 *
 *   pnpm exec tsx src/scripts/work-orders-import.ts --check <file.json> [more.json]      # no database
 *   pnpm exec tsx src/scripts/work-orders-import.ts --tenant <uuid> <file.json> [more.json]
 *
 * Run work-setup.ts first. Needs the environment of the Core it is meant for (DATABASE_URL).
 */
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

import { z } from 'zod'

import { checkWorkImport, WorkImportFileSchema, type WorkImportFile } from '../services/work/workImportFile'

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { tenant: { type: 'string' }, check: { type: 'boolean', default: false } },
  })
  if (!positionals.length) throw new Error('Name at least one JSON file')
  const files: WorkImportFile[] = []
  const problems: string[] = []
  for (const path of positionals) {
    const parsed = WorkImportFileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (parsed.success) files.push(parsed.data)
    else problems.push(`${path}:\n${z.prettifyError(parsed.error)}`)
  }
  if (!problems.length) problems.push(...checkWorkImport(files))
  if (problems.length) {
    process.stderr.write(`${problems.join('\n')}\n${problems.length} problem(s); nothing was written.\n`)
    return 1
  }
  const count = (kind: 'topics' | 'milestones' | 'orders') => files.reduce((sum, file) => sum + file[kind].length, 0)
  process.stderr.write(`Files are valid: ${count('topics')} topics, ${count('milestones')} milestones, ${count('orders')} orders.\n`)
  if (values.check) return 0
  if (!values.tenant) throw new Error('--tenant <uuid> is missing')
  // Loaded only now: checking a file needs neither a database nor its environment.
  // First: BoardItemMoveService and TaskService import each other, and only this order works.
  await import('../services/BoardItemMoveService')
  const [{ closeDatabase, suppressDatabaseQueryLog }, { importWork }] = await Promise.all([
    import('../config/database'), import('../services/work/WorkImportService'),
  ])
  suppressDatabaseQueryLog()
  try {
    for (const [index, file] of files.entries()) {
      const report = await importWork(values.tenant, file)
      process.stdout.write(`${JSON.stringify({ file: positionals[index], ...report }, null, 2)}\n`)
    }
  } finally {
    await closeDatabase().catch(() => undefined)
  }
  return 0
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  })
  .then((code) => process.exit(code))
