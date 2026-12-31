-- 1.78: activity is independent of lifecycle (trash and merge redirects).
-- Existing records stay active; ignoring this additive column restores previous reads.
ALTER TABLE public.contact ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.company ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS contact_inactive_tenant_idx ON public.contact (tenant_id, id)
  WHERE is_active = false AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS company_inactive_tenant_idx ON public.company (tenant_id, id)
  WHERE is_active = false AND deleted_at IS NULL;
