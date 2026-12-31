import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const candidateIdentity = readFileSync(
  resolve(
    process.cwd(),
    '../../database/forward/migrations/20260724030000_evidence_research_candidate_identity_v1.sql'
  ),
  'utf8'
)
const queueOutbox = readFileSync(
  resolve(
    process.cwd(),
    '../../database/forward/migrations/20260724040000_workplanner_queue_outbox_v1.sql'
  ),
  'utf8'
)

describe('Evidence Research runtime hardening forward migrations', () => {
  it('fences every finding candidate reference to the same tenant and run', () => {
    expect(candidateIdentity).toMatch(/UNIQUE\s*\(tenant_id,\s*run_id,\s*id\)/i)
    expect(candidateIdentity).toMatch(
      /FOREIGN KEY\s*\(tenant_id,\s*run_id,\s*candidate_id\)[\s\S]*REFERENCES public\.evidence_research_candidate\s*\(tenant_id,\s*run_id,\s*id\)/i
    )
  })

  it('adds a tenant-scoped durable queue outbox with monotonic identity and recovery index', () => {
    expect(queueOutbox).toMatch(/id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY/i)
    expect(queueOutbox).toMatch(/UNIQUE\s*\(tenant_id,\s*run_id,\s*intent_key\)/i)
    expect(queueOutbox).toMatch(
      /CREATE INDEX idx_workplanner_queue_intent_recovery[\s\S]*\(queue_name,\s*status,\s*delivery_attempts,\s*id\)[\s\S]*WHERE status IN \('pending_dependency', 'pending'\)/i
    )
    expect(queueOutbox).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(queueOutbox).toMatch(/USING\s*\(tenant_id = public\.app_current_tenant_id\(\)\)/i)
    expect(queueOutbox).not.toMatch(/sara_current_tenant_id/i)
  })
})
