/**
 * Migration: telegram verified contacts
 */

export const up = `
CREATE TABLE IF NOT EXISTS integration_telegram_verified_contact (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  integration_account_id UUID NOT NULL,
  telegram_user_id BIGINT NOT NULL,
  telegram_username TEXT NULL,
  phone_number TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_verified_contact_account_user
  ON integration_telegram_verified_contact (integration_account_id, telegram_user_id);
`

export const down = `
DROP TABLE IF EXISTS integration_telegram_verified_contact;
`
