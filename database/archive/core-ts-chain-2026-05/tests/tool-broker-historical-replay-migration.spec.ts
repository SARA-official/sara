import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260712_tool_broker_historical_replay_v1'

describe('Tool Broker historical replay migration', () => {
  it('creates an append-only, tenant-bound replay capsule without credential columns', () => {
    expect(migrationSql).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.tool_broker_run_replay_artifact/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, broker_run_id, capability_graph_snapshot_id\)/i
    )
    expect(migrationSql).toMatch(
      /REFERENCES public\.tool_broker_run \(tenant_id, id, capability_graph_snapshot_id\)/i
    )
    expect(migrationSql).toMatch(
      /GRANT SELECT, INSERT ON public\.tool_broker_run_replay_artifact TO sara_app/i
    )
    expect(migrationSql).toMatch(/REVOKE DELETE ON TABLE public\.tool_broker_run FROM sara_app/i)
    expect(migrationSql).not.toMatch(
      /GRANT[^;]*(?:UPDATE|DELETE)[^;]*tool_broker_run_replay_artifact/i
    )
    expect(migrationSql).not.toMatch(
      /(?:credential|authorization|api_key|password|secret)\s+(?:TEXT|JSONB|BYTEA)/i
    )
  })

  it('enforces hashes, allowlisted state, and bounded replay payloads', () => {
    for (const column of [
      'adapter_manifest_hash',
      'execution_contract_hash',
      'replay_input_hash',
      'normalization_output_hash',
      'expected_artifact_hash',
      'persisted_result_hash',
      'version_bundle_hash',
    ]) {
      expect(migrationSql).toMatch(new RegExp(`${column} ~ '\\^\\[a-f0-9\\]\\{64\\}\\$'`, 'i'))
    }
    expect(migrationSql).toMatch(/octet_length\(replay_input_json::text\) <= 65536/i)
    expect(migrationSql).toMatch(/octet_length\(expected_artifact_json::text\) <= 65536/i)
    expect(migrationSql).toMatch(/octet_length\(version_bundle_json::text\) <= 32768/i)
    expect(migrationSql).toMatch(/redaction_state = 'adapter_allowlisted_projection'/i)
    expect(migrationSql).toMatch(/ENABLE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/public\.app_can_access_tenant\(tenant_id\)/i)
  })

  it('rolls back the artifact, replay identity index, and run delete restriction', () => {
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.tool_broker_run_replay_artifact/i)
    expect(rollbackSql).toMatch(
      /DROP INDEX IF EXISTS public\.idx_tool_broker_run_replay_identity_unique/i
    )
    expect(rollbackSql).toMatch(/GRANT DELETE ON TABLE public\.tool_broker_run TO sara_app/i)
  })
})
