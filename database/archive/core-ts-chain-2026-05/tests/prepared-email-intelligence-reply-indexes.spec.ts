import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260709_prepared_email_intelligence_reply_indexes_v1'

describe('prepared email-intelligence reply lookup indexes', () => {
  it('uses concurrent, partial indexes for thread and normalized-recipient probes', () => {
    expect(migrationSql).toMatch(
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_outbound_thread_reply_lookup/i
    )
    expect(migrationSql).toMatch(/idx_email_message_outbound_account_time_lookup/i)
    expect(migrationSql).toMatch(/to_emails_norm jsonb_path_ops/i)
    expect(migrationSql).toMatch(/cc_emails_norm jsonb_path_ops/i)
    expect(migrationSql).toMatch(/bcc_emails_norm jsonb_path_ops/i)
    expect(migrationSql).toMatch(/WHERE direction = 'outbound'/i)
    expect(rollbackSql).toMatch(/DROP INDEX CONCURRENTLY IF EXISTS/i)
  })
})
