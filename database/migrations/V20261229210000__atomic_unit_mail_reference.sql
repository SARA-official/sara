-- A question about mail first looks for knowledge that points to a mail. Without this index it reads every unit.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_mail_reference
  ON public.atomic_unit (tenant_id, workspace_key)
  WHERE value_json #>> '{fields,target,object_type}' = 'email_message';
