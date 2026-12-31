import { describe, expect, it, vi } from 'vitest'

import { procedureSkillContentHash } from '../capabilities/CapabilityProcedureSkillService'
import { getCanonicalAgentToolRegistryEntry } from '../ai-employees/canonical/tools/registry'
import type { ExposedCanonicalAgentToolName } from '../ai-employees/canonical/tools/schemas'
import { resolveCanonicalAgentToolSurface } from '../ai-employees/canonical/tools/surfaces/resolver'
import {
  PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
  runProcedureSkillSeed,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
  type ProcedureSkillSeedDependencies,
} from './capability-procedure-skill-seed'

const OTHER_TENANT = '0dafee6c-cdd8-4356-8223-08ffbb3c831e'
const SEED = THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE
const SEED_HASH = procedureSkillContentHash(SEED.instructions)

/** Mirrors the service's contract: one identity per text, created once, removed exactly. */
function fakeEngine() {
  const stored = new Map<string, { version: number; content_ref: string }>()
  const dependencies: ProcedureSkillSeedDependencies = {
    provision: vi.fn(async ({ tenantId, definition }) => {
      const hash = procedureSkillContentHash(definition.instructions)
      const existing = stored.get(hash)
      if (existing) {
        return {
          action: 'unchanged' as const,
          slug: definition.slug,
          content_hash: hash,
          ...existing,
        }
      }
      const created = {
        version: stored.size + 1,
        content_ref: `local-artifact://tenant/${tenantId}/capabilities/skill/v${stored.size + 1}/attempt-0/SKILL.md`,
      }
      stored.set(hash, created)
      return { action: 'created' as const, slug: definition.slug, content_hash: hash, ...created }
    }),
    remove: vi.fn(async ({ definition }) => {
      const hash = procedureSkillContentHash(definition.instructions)
      const existing = stored.get(hash)
      if (!existing) return { action: 'absent' as const, slug: definition.slug, content_hash: hash }
      stored.delete(hash)
      return { action: 'removed' as const, slug: definition.slug, content_hash: hash, ...existing }
    }),
  }
  return { stored, dependencies }
}

describe('capability-procedure-skill-seed', () => {
  it('uses only read-only tools the default task and chore profiles already authorize', () => {
    for (const sourceType of ['task', 'chore'] as const) {
      const offered = new Set<string>(
        resolveCanonicalAgentToolSurface({ sourceType }).tools.map((tool) => tool.name)
      )
      for (const tool of SEED.required_tools) {
        expect(offered.has(tool), `${tool} in default ${sourceType} profile`).toBe(true)
      }
    }
    for (const tool of SEED.required_tools) {
      const entry = getCanonicalAgentToolRegistryEntry(tool as ExposedCanonicalAgentToolName)
      expect(entry.metadata.side_effects, `${tool} is read-only`).toBe(false)
      expect(entry.handlerKind).toBe('read_handler')
    }
    expect(SEED.description).toBe('Summarize this thread and propose a reply draft; never send.')
  })

  it('refuses every tenant but the owner tenant before touching the Capability Engine', async () => {
    for (const tenantId of [OTHER_TENANT, null, 'not-a-uuid']) {
      const { dependencies } = fakeEngine()
      const outcome = await runProcedureSkillSeed({ tenantId, remove: false }, dependencies)
      expect(outcome.exitCode).toBe(1)
      expect(outcome.stdout).toBe('')
      expect(outcome.stderr).toContain('SKILL_SEED_TENANT_REFUSED')
      const removal = await runProcedureSkillSeed({ tenantId, remove: true }, dependencies)
      expect(removal.exitCode).toBe(1)
      expect(dependencies.provision).not.toHaveBeenCalled()
      expect(dependencies.remove).not.toHaveBeenCalled()
    }
  })

  it('is idempotent: a re-run prints the same identity and creates nothing new', async () => {
    const { stored, dependencies } = fakeEngine()
    const first = await runProcedureSkillSeed(
      { tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID, remove: false },
      dependencies
    )
    const second = await runProcedureSkillSeed(
      { tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID, remove: false },
      dependencies
    )

    expect(first.exitCode).toBe(0)
    expect(first.stderr).toBe('created\n')
    expect(second.stderr).toBe('unchanged\n')
    expect(second.stdout).toBe(first.stdout)
    expect(JSON.parse(first.stdout)).toEqual({
      slug: SEED.slug,
      version: 1,
      content_hash: SEED_HASH,
      content_ref: expect.stringContaining(PROCEDURE_SKILL_SEED_OWNER_TENANT_ID),
    })
    expect(stored.size).toBe(1)
    expect(dependencies.provision).toHaveBeenCalledWith({
      tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      definition: SEED,
    })
  })

  it('--remove deletes exactly the seed procedure and reports an absent one', async () => {
    const { stored, dependencies } = fakeEngine()
    const unrelated = { ...SEED, slug: 'unrelated', instructions: 'Unrelated procedure.' }
    await dependencies.provision({
      tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      definition: unrelated,
    })
    await runProcedureSkillSeed(
      { tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID, remove: false },
      dependencies
    )

    const removed = await runProcedureSkillSeed(
      { tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID, remove: true },
      dependencies
    )
    expect(removed.exitCode).toBe(0)
    expect(JSON.parse(removed.stdout)).toMatchObject({
      removed: true,
      slug: SEED.slug,
      content_hash: SEED_HASH,
    })
    expect(dependencies.remove).toHaveBeenCalledWith({
      tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      definition: SEED,
    })
    expect([...stored.keys()]).toEqual([procedureSkillContentHash(unrelated.instructions)])

    const again = await runProcedureSkillSeed(
      { tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID, remove: true },
      dependencies
    )
    expect(JSON.parse(again.stdout)).toEqual({
      removed: false,
      slug: SEED.slug,
      content_hash: SEED_HASH,
    })
  })
})
