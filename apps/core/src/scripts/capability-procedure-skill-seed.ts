import { resolve } from 'node:path'

import dotenv from 'dotenv'

import {
  PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
} from '../capabilities/CapabilityProcedureSkillRegistry'
import type { ProcedureSkillDefinition } from '../capabilities/CapabilityProcedureSkillService'

export {
  PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
} from '../capabilities/CapabilityProcedureSkillRegistry'

/**
 * Idempotent provisioning of the seed procedural skill (AR15-SKILL) for the owner tenant, through
 * the Capability Engine (`capabilityEngineService.procedureSkills`). Never a raw INSERT and never
 * a second registry: the procedure is a `prompt_template` artifact on an approved capability
 * version, exactly what `loadProcedureSkill` reads.
 *
 * Usage (from apps/core, with the same CAPABILITY_ARTIFACT_DIR as the Core that will load it):
 *   pnpm exec tsx src/scripts/capability-procedure-skill-seed.ts --tenant <owner tenant uuid>
 *   pnpm exec tsx src/scripts/capability-procedure-skill-seed.ts --tenant <owner tenant uuid> --remove
 */

export interface ProcedureSkillSeedIdentity {
  slug: string
  version: number
  content_hash: string
  content_ref: string
}

export interface ProcedureSkillSeedDependencies {
  provision(input: {
    tenantId: string
    definition: ProcedureSkillDefinition
  }): Promise<ProcedureSkillSeedIdentity & { action: 'created' | 'unchanged' }>
  remove(input: {
    tenantId: string
    definition: ProcedureSkillDefinition
  }): Promise<
    | (ProcedureSkillSeedIdentity & { action: 'removed' })
    | { action: 'absent'; slug: string; content_hash: string }
  >
}

export interface ProcedureSkillSeedOutcome {
  exitCode: 0 | 1
  stdout: string
  stderr: string
}

function isUuid(value: string | null): value is string {
  return (
    value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
  )
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

export function procedureSkillSeedTenantRefusal(
  tenantId: string | null
): ProcedureSkillSeedOutcome | null {
  if (isUuid(tenantId) && tenantId === PROCEDURE_SKILL_SEED_OWNER_TENANT_ID) return null
  return {
    exitCode: 1,
    stdout: '',
    stderr: `SKILL_SEED_TENANT_REFUSED: this seed is provisioned only for the owner tenant ${PROCEDURE_SKILL_SEED_OWNER_TENANT_ID}.\n`,
  }
}

/**
 * The command itself, with its persistence injected. The tenant check comes first and returns
 * before any dependency is touched.
 */
export async function runProcedureSkillSeed(
  input: { tenantId: string | null; remove: boolean },
  dependencies: ProcedureSkillSeedDependencies,
  definition: ProcedureSkillDefinition = THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE
): Promise<ProcedureSkillSeedOutcome> {
  const refused = procedureSkillSeedTenantRefusal(input.tenantId)
  if (refused) return refused
  // Past the check the only tenant this command can act on is the owner tenant.
  const tenantId = PROCEDURE_SKILL_SEED_OWNER_TENANT_ID

  if (input.remove) {
    const removed = await dependencies.remove({ tenantId, definition })
    if (removed.action === 'absent') {
      return {
        exitCode: 0,
        stdout: json({ removed: false, slug: removed.slug, content_hash: removed.content_hash }),
        stderr: 'absent\n',
      }
    }
    return {
      exitCode: 0,
      stdout: json({
        removed: true,
        slug: removed.slug,
        version: removed.version,
        content_hash: removed.content_hash,
        content_ref: removed.content_ref,
      }),
      stderr: 'removed\n',
    }
  }

  const provisioned = await dependencies.provision({ tenantId, definition })
  return {
    exitCode: 0,
    stdout: json({
      slug: provisioned.slug,
      version: provisioned.version,
      content_hash: provisioned.content_hash,
      content_ref: provisioned.content_ref,
    }),
    stderr: `${provisioned.action}\n`,
  }
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm exec tsx src/scripts/capability-procedure-skill-seed.ts --tenant UUID [--remove]\n'
  )
}

async function main(): Promise<number> {
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
  dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })
  if (process.argv.includes('--help')) {
    printHelp()
    return 0
  }
  const requestedTenantId = option('--tenant')
  const remove = process.argv.includes('--remove')
  // Refuse before the database module is even loaded.
  const refused = procedureSkillSeedTenantRefusal(requestedTenantId)
  if (refused) {
    process.stderr.write(refused.stderr)
    return refused.exitCode
  }
  const tenantId = PROCEDURE_SKILL_SEED_OWNER_TENANT_ID

  const [{ closeDatabase }, { runWithDatabaseTenantContext }, { capabilityEngineService }] =
    await Promise.all([
      import('../config/database'),
      import('../services/DatabaseTenantContext'),
      import('../capabilities/CapabilityEngineService'),
    ])
  try {
    const outcome = await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        runProcedureSkillSeed(
          { tenantId, remove },
          {
            provision: (input) =>
              capabilityEngineService.procedureSkills.provisionProcedureSkill(input),
            remove: (input) => capabilityEngineService.procedureSkills.removeProcedureSkill(input),
          }
        )
    )
    process.stdout.write(outcome.stdout)
    process.stderr.write(outcome.stderr)
    return outcome.exitCode
  } finally {
    await closeDatabase()
  }
}

const isEntrypoint = process.argv[1]
  ?.replaceAll('\\', '/')
  .endsWith('/capability-procedure-skill-seed.ts')
if (isEntrypoint) {
  void main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error: unknown) => {
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : 'SEED_FAILED'
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`${code}: ${message}\n`)
      process.exitCode = 1
    }
  )
}
