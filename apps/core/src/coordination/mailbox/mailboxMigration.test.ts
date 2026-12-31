import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../../..')
const draftPath = join(repoRoot, 'docs/agent0826/draft-sql/DRAFT_agent_employee_mailbox.sql')
const draft = readFileSync(draftPath, 'utf8')

describe('P16 deferred employee mailbox SQL design artifact', () => {
  it('defines exact tenant-contained participant, conversation, action-log, and idempotency keys', () => {
    expect(draft).toContain('CREATE TABLE public.agent_coordination_message')
    expect(draft).toContain('FOREIGN KEY (tenant_id, sender_employee_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, recipient_employee_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, conversation_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, reply_to_message_id)')
    expect(draft).toContain('FOREIGN KEY (tenant_id, action_log_id)')
    expect(draft).toContain('(tenant_id, sender_employee_id, idempotency_key)')
    expect(draft).toContain('CHECK (sender_employee_id <> recipient_employee_id)')
  })

  it('stores bounded refs and delivery mechanics while guarding durable business fields', () => {
    for (const column of [
      'related_object_type',
      'related_object_id',
      'evidence_refs_json',
      'artifact_refs_json',
      'delivery_state',
      'interaction_state',
      'attempt',
      'next_attempt_at',
      'lease_owner',
      'lease_until',
      'lease_generation',
      'blocked_reason',
    ]) {
      expect(draft).toContain(column)
    }
    expect(draft).toContain('guard_agent_coordination_message_business_fields_v1')
    expect(draft).toContain('NEW.body')
    expect(draft).toContain('NEW.action_log_id')
    expect(draft).toContain("WHERE delivery_state = 'pending'")
    expect(draft).toContain('agent_coordination_message_expired_delivery_lease_idx')
    expect(draft).not.toContain("WHERE delivery_state IN ('pending', 'delivery_blocked')")
  })

  it('closes enum and structural state shapes without scalar-array equality sets', () => {
    for (const constraint of [
      'agent_coordination_message_related_object_type_ck',
      'agent_coordination_message_kind_ck',
      'agent_coordination_message_reply_shape_ck',
      'agent_coordination_message_priority_ck',
      'agent_coordination_message_delivery_state_ck',
      'agent_coordination_message_interaction_state_ck',
      'agent_coordination_message_delivery_shape_ck',
      'agent_coordination_message_interaction_shape_ck',
    ]) {
      expect(draft).toContain(constraint)
    }
    expect(draft).not.toMatch(/\bIN\s*\(/i)
    expect(draft).not.toMatch(/=\s*ANY\s*\(/i)
  })

  it('forces tenant RLS and grants no browser or delete access', () => {
    expect(draft).toContain('ENABLE ROW LEVEL SECURITY')
    expect(draft).toContain('FORCE ROW LEVEL SECURITY')
    expect(draft).toContain('tenant_id = public.app_current_tenant_id()')
    expect(draft).toContain(
      'REVOKE ALL ON TABLE public.agent_coordination_message FROM PUBLIC, anon, authenticated, sara_app'
    )
    expect(draft).toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_coordination_message TO sara_app'
    )
    expect(draft).not.toMatch(/GRANT[^;]*DELETE[^;]*agent_coordination_message/i)
  })

  it('is outside the migration directory and absent from both continuation registries', () => {
    expect(draftPath).toContain('/docs/agent0826/draft-sql/DRAFT_agent_employee_mailbox.sql')
    expect(readdirSync(join(repoRoot, 'database/forward/migrations'))).not.toContain(
      'DRAFT_agent_employee_mailbox.sql'
    )
    expect(readFileSync(join(repoRoot, 'database/forward/manifest.json'), 'utf8')).not.toContain(
      'agent_employee_mailbox'
    )
    expect(
      readFileSync(join(repoRoot, 'scripts/db-forward-shared/reviewed-migrations.mjs'), 'utf8')
    ).not.toContain('agent_employee_mailbox')
  })
})
