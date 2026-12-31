import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_tool_broker_eval_foundation_v1'

const evalTables = [
  'tool_broker_eval_fixture',
  'tool_broker_eval_run',
  'tool_broker_eval_case_result',
  'tool_broker_shadow_diff',
  'tool_broker_capability_scorecard',
  'tool_broker_capability_rollout_decision',
] as const

function tableDefinition(table: (typeof evalTables)[number]): string {
  const match = migrationSql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\(([\\s\\S]*?)\\n\\);`, 'i')
  )
  expect(match, `missing table definition for ${table}`).not.toBeNull()
  return match?.[1] ?? ''
}

describe('Tool Broker eval foundation migration', () => {
  it('creates every eval artifact with a non-null tenant and composite row identity', () => {
    for (const table of evalTables) {
      const definition = tableDefinition(table)
      expect(definition).toMatch(/tenant_id UUID NOT NULL/i)
      expect(definition).toMatch(/UNIQUE \(tenant_id, id\)/i)
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `REVOKE ALL ON TABLE public\\.${table}[\\s\\S]*?FROM PUBLIC, anon, authenticated, sara_app;`,
          'i'
        )
      )
    }
  })

  it('hardens existing Broker children and all eval parents with tenant-composite FKs', () => {
    expect(migrationSql).toMatch(
      /ALTER TABLE public\.tool_broker_progress_event[\s\S]*?FOREIGN KEY \(tenant_id, broker_run_id\)[\s\S]*?REFERENCES public\.tool_broker_run \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /ALTER TABLE public\.workplanner_run[\s\S]*?FOREIGN KEY \(tenant_id, parent_broker_run_id\)[\s\S]*?REFERENCES public\.tool_broker_run \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, fixture_id\)[\s\S]*?REFERENCES public\.tool_broker_eval_fixture \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, eval_run_id, fixture_id\)[\s\S]*?REFERENCES public\.tool_broker_eval_run \(tenant_id, id, fixture_id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, case_result_id, eval_run_id\)[\s\S]*?REFERENCES public\.tool_broker_eval_case_result \(tenant_id, id, eval_run_id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, scorecard_id\)[\s\S]*?REFERENCES public\.tool_broker_capability_scorecard \(tenant_id, id\)/i
    )
  })

  it('locks fixture and artifact versions while carrying explicit retention and invalidation', () => {
    const fixture = tableDefinition('tool_broker_eval_fixture')
    expect(fixture).toMatch(/fixture_version TEXT NOT NULL/i)
    expect(fixture).toMatch(/fixture_hash TEXT NOT NULL/i)
    expect(fixture).toMatch(/pack_version TEXT NOT NULL/i)
    expect(fixture).toMatch(/pack_hash TEXT NOT NULL/i)
    expect(fixture).toMatch(/fixture_schema_version TEXT NOT NULL/i)
    expect(fixture).toMatch(/lock_schema_version TEXT NOT NULL/i)
    expect(fixture).toMatch(/retention_class TEXT NOT NULL/i)
    expect(fixture).toMatch(/retain_until TIMESTAMPTZ NULL/i)
    expect(fixture).toMatch(/invalidated_at TIMESTAMPTZ NULL/i)
    expect(fixture).toMatch(/invalidation_reason TEXT NULL/i)
    expect(fixture).toMatch(/fixture_hash ~ '\^\[a-f0-9\]\{64\}\$'/i)
    expect(fixture).toMatch(/pack_hash ~ '\^\[a-f0-9\]\{64\}\$'/i)
    expect(migrationSql).toMatch(
      /GRANT UPDATE \(retention_class, retain_until, invalidated_at, invalidation_reason\)[\s\S]*?ON public\.tool_broker_eval_fixture TO sara_app/i
    )
  })

  it('stores one hash-locked case result and shadow diff per case', () => {
    const caseResult = tableDefinition('tool_broker_eval_case_result')
    const shadowDiff = tableDefinition('tool_broker_shadow_diff')
    expect(caseResult).toMatch(/result_hash TEXT NOT NULL/i)
    expect(caseResult).toMatch(/artifact_schema_version TEXT NOT NULL/i)
    expect(caseResult).toMatch(/UNIQUE \(tenant_id, eval_run_id, case_key, case_version\)/i)
    expect(shadowDiff).toMatch(/case_result_id UUID NOT NULL/i)
    expect(shadowDiff).toMatch(/baseline_hash TEXT NOT NULL/i)
    expect(shadowDiff).toMatch(/candidate_hash TEXT NOT NULL/i)
    expect(shadowDiff).toMatch(/diff_hash TEXT NOT NULL/i)
    expect(shadowDiff).toMatch(/UNIQUE \(tenant_id, case_result_id\)/i)
  })

  it('makes scorecards immutable and rollout decisions append-only for sara_app', () => {
    const normalized = migrationSql.replace(/\s+/g, ' ')
    expect(migrationSql).toMatch(/decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY/i)
    expect(migrationSql).toMatch(/idx_tool_broker_rollout_tenant_sequence_unique/i)
    expect(normalized).toContain(
      'GRANT SELECT, INSERT ON public.tool_broker_capability_scorecard TO sara_app;'
    )
    expect(normalized).toContain(
      'GRANT SELECT, INSERT ON public.tool_broker_capability_rollout_decision TO sara_app;'
    )
    expect(normalized).not.toMatch(
      /GRANT [^;]*(?:UPDATE|DELETE)[^;]*public\.tool_broker_capability_scorecard TO sara_app/i
    )
    expect(normalized).not.toMatch(
      /GRANT [^;]*(?:UPDATE|DELETE)[^;]*public\.tool_broker_capability_rollout_decision TO sara_app/i
    )
    expect(migrationSql).toMatch(/scorecard_hash TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/decision_hash TEXT NOT NULL/i)
    expect(migrationSql).toMatch(
      /tool_broker_capability_scorecard_idempotency_unique[\s\S]*?UNIQUE \(tenant_id, idempotency_key\)/i
    )
    expect(migrationSql).toMatch(
      /tool_broker_capability_rollout_idempotency_unique[\s\S]*?UNIQUE \(tenant_id, idempotency_key\)/i
    )
  })

  it('does not define storage columns for source content, provider payloads, or secrets', () => {
    expect(migrationSql).not.toMatch(
      /\b(?:raw_prompt|prompt_text|prompt_body|message_body|provider_payload|provider_response|credentials?|api_key|access_token|refresh_token)\b\s+(?:TEXT|JSONB|BYTEA)/i
    )
  })

  it('restores the pre-existing parent links on rollback', () => {
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.tool_broker_eval_case_result/i)
    expect(rollbackSql).toMatch(
      /FOREIGN KEY \(broker_run_id\)[\s\S]*?REFERENCES public\.tool_broker_run \(id\)/i
    )
    expect(rollbackSql).toMatch(
      /FOREIGN KEY \(parent_broker_run_id\)[\s\S]*?REFERENCES public\.tool_broker_run \(id\)/i
    )
  })
})
