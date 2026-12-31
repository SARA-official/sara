-- Add the connection lifecycle timestamps to the canonical account owner.
-- Secrets and external technical history remain governed by their existing owners.
ALTER TABLE public.integration_account
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid,
  ADD COLUMN purge_at timestamptz;

CREATE INDEX idx_integration_account_active_scope_lookup
  ON public.integration_account
    (tenant_id, scope_type, user_id, provider, connector_key, account_label)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_integration_account_trash_lookup
  ON public.integration_account (tenant_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;
