SET LOCAL lock_timeout = '2s';

-- Dedicated forward provenance; reply_message_id remains reply-only. No backfill/default.
ALTER TABLE public.outbound_draft ADD COLUMN forward_message_id uuid;
ALTER TABLE public.outbound_send ADD COLUMN forward_message_id uuid;
ALTER TABLE public.outbound_draft ADD CONSTRAINT outbound_draft_forward_source_fk
  FOREIGN KEY (forward_message_id) REFERENCES public.email_message(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE public.outbound_send ADD CONSTRAINT outbound_send_forward_source_fk
  FOREIGN KEY (forward_message_id) REFERENCES public.email_message(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE public.outbound_draft ADD CONSTRAINT outbound_draft_forward_not_reply
  CHECK (forward_message_id IS NULL OR (reply_message_id IS NULL AND thread_id IS NULL)) NOT VALID;
ALTER TABLE public.outbound_send ADD CONSTRAINT outbound_send_forward_not_reply
  CHECK (forward_message_id IS NULL OR (reply_message_id IS NULL AND thread_id IS NULL)) NOT VALID;

-- Preserve every existing normal/reply approval hash exactly when forward_message_id is NULL.
-- Existing CHECK and immutability trigger already call this one canonical function.
CREATE OR REPLACE FUNCTION public.outbound_send_approval_hash(message public.outbound_send)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, public AS $function$
  WITH original AS (
    SELECT encode(sha256(convert_to(jsonb_build_array(
      'sara.outbound-click.v1', message.tenant_id, message.user_id, message.request_id,
      message.source_account_id, message.provider, message.from_addr,
      message.to_addrs, message.cc_addrs, message.bcc_addrs, message.subject,
      message.body_text, message.body_html, message.attachments,
      message.reply_message_id, message.thread_id, message.draft_id, message.draft_version
    )::text, 'UTF8')), 'hex') AS hash
  )
  SELECT CASE WHEN message.forward_message_id IS NULL THEN hash
    ELSE encode(sha256(convert_to(jsonb_build_array(
      'sara.outbound-forward.v1', hash, message.forward_message_id
    )::text, 'UTF8')), 'hex') END
  FROM original
$function$;
ALTER FUNCTION public.outbound_send_approval_hash(public.outbound_send) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.outbound_send_approval_hash(public.outbound_send) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.outbound_send_approval_hash(public.outbound_send) TO sara_app;

-- No tenant setting, provider credential, RLS policy or table grant is changed.
-- The existing fixed historical-sent cutover exemption is unchanged.
-- Unapproved pre-cutover queued jobs remain fail-closed in the application dispatcher.
