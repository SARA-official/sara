import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from '../migrations/20260716_chat_uploads_v1'

describe('chat uploads v1 migration', () => {
  it('adds durable upload drafts, typed asset attachments, and exact text segments', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.chat_upload_draft/i)
    expect(migrationSql).toMatch(/CHECK \(type IN \('run', 'evidence_research', 'asset'\)\)/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.asset_text_segment/i)
    expect(migrationSql).toMatch(/text_exact TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/extraction_version TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/content_hash TEXT NOT NULL/i)
    expect(migrationSql).toContain("DEFAULT 'legacy.asset_text.v0'")
  })

  it('backfills only validated legacy chat upload asset/version links', () => {
    expect(migrationSql).toMatch(/legacy_source.*chat_messages\.used_snippets\.chat_uploads/is)
    expect(migrationSql).toMatch(
      /WHEN jsonb_typeof\(message\.used_snippets\) = 'array'[\s\S]*THEN message\.used_snippets[\s\S]*ELSE '\[\]'::jsonb/i
    )
    expect(migrationSql).toMatch(
      /JOIN public\.assets AS asset[\s\S]*asset\.tenant_id = thread\.tenant_id/i
    )
    expect(migrationSql).toMatch(
      /JOIN public\.asset_versions AS version[\s\S]*version\.asset_id = asset\.id/i
    )
    expect(migrationSql).toMatch(/ON CONFLICT \(message_id, type, ref_id\) DO NOTHING/i)
  })

  it('enforces one active text extraction job per asset version and job type', () => {
    expect(migrationSql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_processing_jobs_one_active_extract/i
    )
    expect(migrationSql).toMatch(
      /WHERE status IN \('pending', 'running'\) AND job_type IN \('text_extract', 'ocr'\)/i
    )
  })

  it('preserves compatibility metadata before restoring the legacy attachment constraint', () => {
    expect(rollbackSql).toMatch(
      /source', 'chat_uploads_v1_rollback'[\s\S]*DELETE FROM public\.chat_message_attachments WHERE type = 'asset'/i
    )
    expect(rollbackSql).toMatch(
      /DELETE FROM public\.chat_message_attachments WHERE type = 'asset';[\s\S]*CHECK \(type IN \('run', 'evidence_research'\)\)/i
    )
  })
})
