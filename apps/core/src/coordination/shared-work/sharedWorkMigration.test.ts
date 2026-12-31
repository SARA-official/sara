import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../../..')
const proposedName = 'DRAFT_agent_shared_work_claim_v1.sql'
const draftPath = join(repoRoot, 'docs/agent0826/draft-sql', proposedName)
const canonicalForwardPath = join(repoRoot, 'database/forward/migrations', proposedName)
const canonicalSupabasePath = join(repoRoot, 'supabase/migrations', proposedName)
const draft = readFileSync(draftPath, 'utf8')

describe('P19 inert shared-work claim migration', () => {
  it('extends the canonical task owner without creating a parallel task/session/action system', () => {
    for (const column of [
      'ai_assignment_mode',
      'ai_routing_keys',
      'ai_assignment_source',
      'ai_assignment_version',
    ]) {
      expect(draft).toContain(`ADD COLUMN IF NOT EXISTS ${column}`)
    }
    expect(draft).not.toMatch(/CREATE TABLE/iu)
    expect(draft).not.toMatch(/CREATE (?:OR REPLACE )?FUNCTION[^;]*(?:assign|claim)_employee/iu)
  })

  it('keeps routing and assignment vocabularies canonical, bounded, and closed', () => {
    expect(draft).toContain('cardinality(value) <= 32')
    expect(draft).toContain('length(routing_key) > 128')
    expect(draft).toContain('routing_key <> btrim(routing_key)')
    expect(draft).toContain('count(DISTINCT routing_key)')
    for (const value of ['explicit', 'team_queue', 'delegated', 'self_claim']) {
      expect(draft).toContain(`'${value}'`)
    }
    expect(draft).not.toContain('system_recovery')
    expect(draft).toContain(
      "ai_assignment_source <> 'self_claim' OR ai_assignment_mode = 'team_queue'"
    )
  })

  it('makes the assignment OCC version trigger-owned for every routing/assignment change', () => {
    expect(draft).toContain('CREATE FUNCTION public.bump_task_ai_assignment_version_v1()')
    expect(draft).toContain('NEW.ai_assignment_version := OLD.ai_assignment_version + 1')
    expect(draft).toContain("RAISE EXCEPTION 'task.ai_assignment_version is trigger-owned'")
    expect(draft).toContain(
      'BEFORE UPDATE OF assigned_agent_id, ai_assignment_mode, ai_routing_keys,'
    )
    expect(draft).toContain('NEW.updated_at := transaction_timestamp()')
  })

  it('adds one active team-queue discovery index without choosing an employee', () => {
    expect(draft).toContain('CREATE INDEX task_team_queue_discovery_idx')
    expect(draft).toContain("WHERE ai_assignment_mode = 'team_queue'")
    expect(draft).toContain('assigned_agent_id IS NULL')
    expect(draft).toContain('deleted_at IS NULL')
    expect(draft).not.toMatch(/ORDER BY|LIMIT\s+1|assigned_agent_id\s*=\s*[^=]/iu)
  })

  it('preserves the existing task RLS owner and exposes helpers only to the runtime role', () => {
    expect(draft).not.toMatch(/(?:DISABLE|NO FORCE) ROW LEVEL SECURITY/iu)
    for (const signature of [
      'task_ai_routing_keys_valid_v1(text[])',
      'bump_task_ai_assignment_version_v1()',
    ]) {
      expect(draft).toContain(`ALTER FUNCTION public.${signature}`)
      expect(draft).toContain(`REVOKE ALL ON FUNCTION public.${signature}`)
      expect(draft).toContain(`GRANT EXECUTE ON FUNCTION public.${signature}`)
    }
  })

  it('preserves the exact reviewed SQL artifact outside canonical migration directories', () => {
    expect(draftPath).toContain('/DRAFT_agent_shared_work_claim_v1.sql')
    expect(createHash('sha256').update(draft).digest('hex')).toBe(
      '3502752911e40030d2a6f9427920f9b603e7acc3388149491b2645dbdb8f9576'
    )
    expect(existsSync(canonicalForwardPath)).toBe(false)
    expect(existsSync(canonicalSupabasePath)).toBe(false)
  })

  it('is absent from both Database-v0 continuation registries', () => {
    expect(readFileSync(join(repoRoot, 'database/forward/manifest.json'), 'utf8')).not.toContain(
      'agent_shared_work_claim'
    )
    expect(
      readFileSync(join(repoRoot, 'scripts/db-forward-shared/reviewed-migrations.mjs'), 'utf8')
    ).not.toContain('agent_shared_work_claim')
  })
})
