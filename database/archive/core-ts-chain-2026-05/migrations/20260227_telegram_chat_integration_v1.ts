/**
 * Migration: telegram chat integration (v1)
 */

export const up = `
CREATE TABLE IF NOT EXISTS integration_telegram_chat_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  telegram_chat_id BIGINT NOT NULL,
  telegram_user_id BIGINT NULL,
  thread_id UUID NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_chat_map_tenant_chat
  ON integration_telegram_chat_map (tenant_id, telegram_chat_id);

CREATE TABLE IF NOT EXISTS integration_telegram_updates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  update_id BIGINT NOT NULL,
  telegram_chat_id BIGINT NOT NULL,
  payload JSONB NOT NULL,
  processed_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL,
  error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_updates_tenant_update
  ON integration_telegram_updates (tenant_id, update_id);
`

export const down = `
DROP TABLE IF EXISTS integration_telegram_updates;
DROP TABLE IF EXISTS integration_telegram_chat_map;
`
