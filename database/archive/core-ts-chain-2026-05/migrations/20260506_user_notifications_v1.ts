export const up = `
CREATE TABLE IF NOT EXISTS user_notification (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  user_profile_id UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'success', 'warning', 'error')),
  title TEXT NOT NULL,
  body TEXT NULL,
  href TEXT NULL,
  entity_type TEXT NULL,
  entity_id UUID NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key TEXT NOT NULL,
  read_at TIMESTAMPTZ NULL,
  dismissed_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  toast_shown_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS user_notification_dedupe_idx
  ON user_notification (tenant_id, user_id, dedupe_key);

CREATE INDEX IF NOT EXISTS user_notification_list_idx
  ON user_notification (tenant_id, user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS user_notification_active_unread_idx
  ON user_notification (tenant_id, user_id, created_at DESC)
  WHERE read_at IS NULL AND dismissed_at IS NULL AND resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS user_notification_active_issue_idx
  ON user_notification (tenant_id, user_id, created_at DESC)
  WHERE type = 'integration.issue' AND dismissed_at IS NULL AND resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS user_notification_toast_pending_idx
  ON user_notification (tenant_id, user_id, created_at ASC)
  WHERE toast_shown_at IS NULL AND dismissed_at IS NULL AND resolved_at IS NULL;

DROP TRIGGER IF EXISTS user_notification_set_updated_at ON user_notification;
CREATE TRIGGER user_notification_set_updated_at
  BEFORE UPDATE ON user_notification
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
`

export const down = `
DROP TRIGGER IF EXISTS user_notification_set_updated_at ON user_notification;
DROP TABLE IF EXISTS user_notification;
`
