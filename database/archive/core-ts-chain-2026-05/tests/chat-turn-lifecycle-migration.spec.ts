import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260709_chat_turn_lifecycle_v1'

describe('chat turn lifecycle migration', () => {
  it('creates a tenant-scoped, idempotent turn ledger with a single assistant reply slot', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.chat_turn/i)
    expect(migrationSql).toMatch(/tenant_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/user_message_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, user_message_id\)/i)
    expect(migrationSql).toMatch(/'queued'/i)
    expect(migrationSql).toMatch(/'dispatching'/i)
    expect(migrationSql).toMatch(/'running'/i)
    expect(migrationSql).toMatch(/'completed'/i)
    expect(migrationSql).toMatch(/'failed'/i)
    expect(migrationSql).toMatch(/'cancelled'/i)
    expect(migrationSql).toMatch(/idx_chat_messages_one_assistant_reply_per_turn/i)
    expect(migrationSql).toMatch(/WHERE chat_turn_id IS NOT NULL AND role = 'assistant'/i)
  })

  it('binds runs and messages to a turn without weakening tenant isolation', () => {
    expect(migrationSql).toMatch(/ALTER TABLE public\.chat_messages[\s\S]*chat_turn_id/i)
    expect(migrationSql).toMatch(/ALTER TABLE public\.agent_session_run[\s\S]*chat_turn_id/i)
    expect(migrationSql).toMatch(/ALTER TABLE public\.chat_turn FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.chat_turn/i)
  })
})
