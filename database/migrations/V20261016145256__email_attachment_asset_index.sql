SET LOCAL lock_timeout = '2s';

-- Reverse attachment discovery and mailbox visibility probe by asset currently scan the
-- tenant's attachments. Keep the tenant-leading key and omit rows with no asset link.
CREATE INDEX IF NOT EXISTS idx_email_attachment_tenant_asset
  ON public.email_attachment (tenant_id, asset_id)
  WHERE asset_id IS NOT NULL;
