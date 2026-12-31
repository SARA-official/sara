SET LOCAL lock_timeout = '2s';

-- Additive metadata only. Existing rows are not attributed or approved retroactively.
ALTER TABLE public.outbound_send ADD COLUMN initiated_by text;
ALTER TABLE public.outbound_send ADD COLUMN approval_hash text;
ALTER TABLE public.outbound_send ADD CONSTRAINT outbound_send_initiator
  CHECK (initiated_by IS NULL OR initiated_by IN ('human_click', 'ai_or_system'));
ALTER TABLE public.outbound_send ADD CONSTRAINT outbound_send_approval_hash_format
  CHECK (approval_hash IS NULL OR approval_hash ~ '^[0-9a-f]{64}$');

-- JSONB serialization is canonical in Postgres. All click/dispatch/check hashes use this
-- single implementation; no second JavaScript JSON serialization can diverge from it.
CREATE FUNCTION public.outbound_send_approval_hash(message public.outbound_send)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, public AS $function$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    'sara.outbound-click.v1', message.tenant_id, message.user_id, message.request_id,
    message.source_account_id, message.provider, message.from_addr,
    message.to_addrs, message.cc_addrs, message.bcc_addrs, message.subject,
    message.body_text, message.body_html, message.attachments,
    message.reply_message_id, message.thread_id, message.draft_id, message.draft_version
  )::text, 'UTF8')), 'hex')
$function$;
ALTER FUNCTION public.outbound_send_approval_hash(public.outbound_send) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.outbound_send_approval_hash(public.outbound_send) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.outbound_send_approval_hash(public.outbound_send) TO sara_app;

-- NOT VALID skips the initial scan only. Historical rows must also remain exempt on UPDATE.
-- E3 PLACEHOLDER: replace 2026-11-11 21:29:09+00 below with the fixed UTC apply-time literal
-- (for example YYYY-MM-DD HH:MM:SS.ffffff+00), then hash and approve the resolved file.
-- Do not execute this placeholder file. Never replace the literal with now()/current_timestamp.
-- Pre-cutover queued jobs remain fail-closed in the application dispatcher without approval.
ALTER TABLE public.outbound_send ADD CONSTRAINT outbound_send_sent_approval
  CHECK (send_status <> 'sent' OR created_at < '2026-11-11 21:29:09+00'::timestamptz OR COALESCE(
    initiated_by IN ('human_click', 'ai_or_system') AND approval_hash IS NOT NULL
    AND approval_hash = public.outbound_send_approval_hash(outbound_send), false)) NOT VALID;

-- Once bound in the click transaction, attribution, hash, and the frozen content cannot
-- change. A draft may change; dispatch independently detects that and blocks the send.
CREATE FUNCTION public.outbound_send_preserve_approval()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $function$
BEGIN
  IF OLD.approval_hash IS NOT NULL AND (
    NEW.initiated_by IS DISTINCT FROM OLD.initiated_by OR
    NEW.approval_hash IS DISTINCT FROM OLD.approval_hash OR
    public.outbound_send_approval_hash(NEW) IS DISTINCT FROM public.outbound_send_approval_hash(OLD)
  ) THEN
    RAISE EXCEPTION 'OUTBOUND_APPROVAL_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$function$;
ALTER FUNCTION public.outbound_send_preserve_approval() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.outbound_send_preserve_approval() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.outbound_send_preserve_approval() TO sara_app;
CREATE TRIGGER outbound_send_preserve_approval BEFORE UPDATE ON public.outbound_send
FOR EACH ROW EXECUTE FUNCTION public.outbound_send_preserve_approval();

-- Extend allowed values only. No tenant setting is inserted or changed.
ALTER TABLE public.outbound_hard_gate_setting DROP CONSTRAINT outbound_hard_gate_setting_mode_check;
ALTER TABLE public.outbound_hard_gate_setting ADD CONSTRAINT outbound_hard_gate_setting_mode_check
  CHECK (mode IN ('off', 'own_addresses_only', 'normal', 'human_external'));
ALTER TABLE public.outbound_hard_gate_setting_audit DROP CONSTRAINT outbound_hard_gate_setting_audit_old_mode_check;
ALTER TABLE public.outbound_hard_gate_setting_audit ADD CONSTRAINT outbound_hard_gate_setting_audit_old_mode_check
  CHECK (old_mode IN ('off', 'own_addresses_only', 'normal', 'human_external'));
ALTER TABLE public.outbound_hard_gate_setting_audit DROP CONSTRAINT outbound_hard_gate_setting_audit_new_mode_check;
ALTER TABLE public.outbound_hard_gate_setting_audit ADD CONSTRAINT outbound_hard_gate_setting_audit_new_mode_check
  CHECK (new_mode IN ('off', 'own_addresses_only', 'normal', 'human_external'));
