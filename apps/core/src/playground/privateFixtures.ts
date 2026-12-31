import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const expectedBlock = z.record(z.string(), z.unknown())
const productBase = z.object({ prompt: z.string().min(1), address: z.string(), referenceSql: z.string(), reference: z.string() })
const observed = z.object({ observedAt: z.string().min(1) })
const schema = z.object({
  ownerTenantId: z.string().uuid(),
  products: z.object({
    'product-latest-mail': productBase.extend({ measuredReference: observed.extend({ subject: z.string(), from: z.string(), receivedAt: z.string(), body: z.string(), expectedTerms: z.array(z.string()).min(1) }) }),
    'product-tomorrow-calendar': productBase.extend({ measuredReference: observed.extend({ day: z.string(), events: z.array(z.object({ title: z.string(), start: z.string(), end: z.string() })) }) }),
    'product-person-contact': productBase.extend({ measuredReference: observed.extend({ firstName: z.string(), lastName: z.string(), email: z.string() }) }),
    'h2-product-latest-mail-person': productBase.extend({ measuredReference: z.record(z.string(), z.unknown()) }),
    'h2-product-calendar-2026-11-30': productBase.extend({ measuredReference: z.record(z.string(), z.unknown()) }),
  }),
  classes: z.object({
    'classes-join-open-tasks-per-active-project': expectedBlock,
    'classes-convert-overdue-days-vienna': expectedBlock,
    'classes-workflow-project-overdue-check': expectedBlock,
    'classes-workflow-priority-fallback': expectedBlock,
  }),
}).passthrough()

function repositoryRoot(start: string): string | undefined {
  let current = path.resolve(start)
  for (;;) {
    if (existsSync(path.join(current, '.git'))) return realpathSync(current)
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function loadPrivateFixtures() {
  const configured = process.env.PLAYGROUND_PRIVATE_FIXTURES_CONFIG
  if (!configured) {
    console.warn('PLAYGROUND_PRIVATE_FIXTURES_UNCONFIGURED')
    return undefined
  }
  if (!path.isAbsolute(configured)) throw new Error('PLAYGROUND_PRIVATE_FIXTURES_CONFIG must be an absolute path outside the repository and working directory.')
  let file: string
  try {
    file = realpathSync(configured)
  } catch (error) {
    throw new Error('PLAYGROUND_PRIVATE_FIXTURES_CONFIG does not identify a readable file.', { cause: error })
  }
  const cwd = realpathSync(process.cwd())
  const root = repositoryRoot(__dirname) ?? repositoryRoot(cwd)
  if (contains(cwd, file) || (root && contains(root, file)))
    throw new Error('PLAYGROUND_PRIVATE_FIXTURES_CONFIG must be outside the repository and working directory.')
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    throw new Error('PLAYGROUND_PRIVATE_FIXTURES_CONFIG is unreadable or invalid.', { cause: error })
  }
}

export const privateFixtures = loadPrivateFixtures()
