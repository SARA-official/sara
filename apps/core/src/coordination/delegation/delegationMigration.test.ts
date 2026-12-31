import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../../..')
const proposedName = 'DRAFT_agent_work_delegation_v1.sql'
const draftPath = join(repoRoot, 'docs/agent0826/draft-sql', proposedName)
const canonicalMigrationPath = join(repoRoot, 'database/forward/migrations', proposedName)
const draft = readFileSync(draftPath, 'utf8')

describe('P17 inert employee delegation migration', () => {
  it('defines one immutable accountability record over canonical task and ai_chore refs', () => {
    for (const column of [
      'parent_work_type',
      'parent_work_id',
      'delegated_work_type',
      'delegated_work_id',
      'requester_employee_id',
      'responsible_employee_id',
      'response_owner_employee_id',
      'reviewer_employee_id',
      'definition_of_done_json',
      'expected_output_schema_json',
      'root_delegation_id',
      'parent_delegation_id',
      'delegation_depth',
      'idempotency_key',
      'action_log_id',
      'origin_session_id',
      'origin_run_id',
      'origin_step_id',
      'origin_tool_call_id',
      'policy_evidence_json',
    ]) {
      expect(draft).toContain(column)
    }
    expect(draft).toContain("delegated_work_type = 'task' OR delegated_work_type = 'ai_chore'")
    expect(draft).toContain('UNIQUE (tenant_id, delegated_work_type, delegated_work_id)')
    expect(draft).toContain('UNIQUE (tenant_id, requester_employee_id, idempotency_key)')
    expect(draft).toContain('BEFORE UPDATE OR DELETE')
    expect(draft).not.toMatch(
      /CREATE TABLE public\.(?:delegated_task|team_task|coordination_task)/iu
    )
    const tableBody = draft.match(
      /CREATE TABLE public\.agent_work_delegation \(([\s\S]*?)\n\);/u
    )?.[1]
    expect(tableBody).toBeDefined()
    expect(tableBody).not.toMatch(/^\s*(?:status|result_json|completed_at)\s/imu)
  })

  it('bounds authority arrays and accepts only nonnegative safe-integer budgets', () => {
    for (const column of [
      'definition_of_done_json',
      'mandate_scopes_json',
      'allowed_tools_json',
      'denied_tools_json',
      'data_scopes_json',
      'write_scopes_json',
    ]) {
      expect(draft).toMatch(
        new RegExp(`agent_work_delegation_string_array_valid_v1\\(\\s*${column},`, 'u')
      )
    }
    expect(draft).toContain('pg_column_size(value) <= 65536')
    expect(draft).toContain('length(btrim(item #>>')
    expect(draft).toContain('agent_work_delegation_budget_valid_v1(budget_json)')
    expect(draft).toContain("value ->> 'inputTokens' ~ '^(0|[1-9][0-9]*)$'")
    expect(draft).toContain('::numeric <= 9007199254740991')
  })

  it('validates exact bounded persisted reference objects through one closed helper', () => {
    expect(draft).toContain(
      'CREATE FUNCTION public.agent_work_delegation_ref_array_valid_v1(value jsonb)'
    )
    expect(draft).toContain("item - 'ref_type' - 'ref_id' - 'version_ref' <> '{}'::jsonb")
    for (const key of ['ref_type', 'ref_id', 'version_ref']) {
      expect(draft).toContain(`item ? '${key}'`)
    }
    for (const column of ['context_refs_json', 'evidence_refs_json']) {
      expect(draft).toMatch(
        new RegExp(`agent_work_delegation_ref_array_valid_v1\\(${column}\\)`, 'u')
      )
    }
  })

  it('contains every actor and runtime reference through same-tenant composite foreign keys', () => {
    for (const employeeColumn of [
      'requester_employee_id',
      'responsible_employee_id',
      'response_owner_employee_id',
      'reviewer_employee_id',
    ]) {
      expect(draft).toContain(`FOREIGN KEY (tenant_id, ${employeeColumn})`)
    }
    expect(draft).toContain('FOREIGN KEY (tenant_id, origin_hat_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, origin_session_id, origin_run_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, origin_run_id, origin_step_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, action_log_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, root_delegation_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, parent_delegation_id)')
  })

  it('forces tenant RLS and grants only immutable select/insert access', () => {
    expect(draft).toContain('ENABLE ROW LEVEL SECURITY')
    expect(draft).toContain('FORCE ROW LEVEL SECURITY')
    expect(draft).toContain('USING (tenant_id = public.app_current_tenant_id())')
    expect(draft).toContain('WITH CHECK (tenant_id = public.app_current_tenant_id())')
    expect(draft).toContain(
      'GRANT SELECT, INSERT ON TABLE public.agent_work_delegation TO sara_app'
    )
    expect(draft).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*agent_work_delegation/iu)
  })

  it('is non-timestamped and absent from both Database-v0 continuation registries', () => {
    expect(draftPath).toContain('/DRAFT_agent_work_delegation_v1.sql')
    expect(existsSync(canonicalMigrationPath)).toBe(false)
    expect(readFileSync(join(repoRoot, 'database/forward/manifest.json'), 'utf8')).not.toContain(
      'agent_work_delegation'
    )
    expect(
      readFileSync(join(repoRoot, 'scripts/db-forward-shared/reviewed-migrations.mjs'), 'utf8')
    ).not.toContain('agent_work_delegation')
  })
})
