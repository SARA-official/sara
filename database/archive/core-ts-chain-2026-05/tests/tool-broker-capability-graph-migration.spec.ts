import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_tool_broker_capability_graph_v1'

const graphTables = [
  'tool_broker_capability_graph_snapshot',
  'tool_broker_capability_graph_node',
  'tool_broker_capability_graph_edge',
  'tool_broker_capability_graph_head',
] as const

function tableDefinition(table: (typeof graphTables)[number]): string {
  const match = migrationSql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\(([\\s\\S]*?)\\n\\);`, 'i')
  )
  expect(match, `missing table definition for ${table}`).not.toBeNull()
  return match?.[1] ?? ''
}

describe('Tool Broker capability graph migration', () => {
  it('creates tenant-scoped immutable graph artifacts with forced RLS', () => {
    for (const table of graphTables) {
      const definition = tableDefinition(table)
      expect(definition).toMatch(/tenant_id UUID (?:NOT NULL|PRIMARY KEY)/i)
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `REVOKE ALL ON TABLE public\\.${table}[\\s\\S]*?FROM PUBLIC, anon, authenticated, sara_app;`,
          'i'
        )
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `CREATE POLICY sara_app_tenant_isolation ON public\\.${table}[\\s\\S]*?public\\.app_can_access_tenant\\(tenant_id\\)`,
          'i'
        )
      )
    }
  })

  it('pins every child and head pointer to a same-tenant snapshot', () => {
    expect(tableDefinition('tool_broker_capability_graph_snapshot')).toMatch(
      /UNIQUE \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /tool_broker_capability_graph_node_snapshot_fkey[\s\S]*?FOREIGN KEY \(tenant_id, snapshot_id\)[\s\S]*?REFERENCES public\.tool_broker_capability_graph_snapshot \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /tool_broker_capability_graph_edge_snapshot_fkey[\s\S]*?FOREIGN KEY \(tenant_id, snapshot_id\)[\s\S]*?REFERENCES public\.tool_broker_capability_graph_snapshot \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /tool_broker_capability_graph_head_snapshot_fkey[\s\S]*?FOREIGN KEY \(tenant_id, snapshot_id\)[\s\S]*?REFERENCES public\.tool_broker_capability_graph_snapshot \(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(
      /tool_broker_run_graph_snapshot_tenant_fkey[\s\S]*?FOREIGN KEY \(tenant_id, capability_graph_snapshot_id\)[\s\S]*?REFERENCES public\.tool_broker_capability_graph_snapshot \(tenant_id, id\)/i
    )
  })

  it('keeps snapshots append-only while allowing only the head pointer to advance', () => {
    const normalized = migrationSql.replace(/\s+/g, ' ')
    expect(normalized).toContain(
      'GRANT SELECT, INSERT ON public.tool_broker_capability_graph_snapshot TO sara_app;'
    )
    expect(normalized).toContain(
      'GRANT SELECT, INSERT ON public.tool_broker_capability_graph_node TO sara_app;'
    )
    expect(normalized).toContain(
      'GRANT SELECT, INSERT ON public.tool_broker_capability_graph_edge TO sara_app;'
    )
    expect(normalized).toContain(
      'GRANT SELECT, INSERT, UPDATE ON public.tool_broker_capability_graph_head TO sara_app;'
    )
    for (const table of graphTables.slice(0, 3)) {
      expect(normalized).not.toContain(
        `GRANT SELECT, INSERT, UPDATE ON public.${table} TO sara_app;`
      )
      expect(normalized).not.toContain(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO sara_app;`
      )
    }
  })

  it('adds hash-locked provenance without retaining unsafe payload classes', () => {
    const snapshot = tableDefinition('tool_broker_capability_graph_snapshot')
    expect(snapshot).toMatch(/source_fingerprint TEXT NOT NULL/i)
    expect(snapshot).toMatch(/graph_hash TEXT NOT NULL/i)
    expect(snapshot).toMatch(/manifest_hash TEXT NOT NULL/i)
    expect(snapshot).toMatch(/source_fingerprint ~ '\^\[a-f0-9\]\{64\}\$'/i)
    expect(migrationSql).toMatch(/execution_snapshot_json JSONB NOT NULL DEFAULT '\{\}'::jsonb/i)
    expect(migrationSql).toMatch(/retries_json JSONB NOT NULL DEFAULT '\[\]'::jsonb/i)
    expect(migrationSql).toMatch(/fallbacks_json JSONB NOT NULL DEFAULT '\[\]'::jsonb/i)
    expect(migrationSql).not.toMatch(
      /\b(?:raw_prompt|prompt_text|prompt_body|message_body|provider_payload|provider_response|credentials?|api_key|access_token|refresh_token)\b\s+(?:TEXT|JSONB|BYTEA)/i
    )
  })

  it('removes graph state and Broker provenance columns on rollback', () => {
    for (const table of [...graphTables].reverse()) {
      expect(rollbackSql).toMatch(new RegExp(`DROP TABLE IF EXISTS public\\.${table}`, 'i'))
    }
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS capability_graph_snapshot_id/i)
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS execution_snapshot_json/i)
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS retries_json/i)
    expect(rollbackSql).toMatch(/DROP COLUMN IF EXISTS fallbacks_json/i)
  })
})
