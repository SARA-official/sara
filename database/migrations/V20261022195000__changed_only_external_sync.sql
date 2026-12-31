-- Changed-only provider sync. No data repair is executed by this migration.
-- Existing relation/function owners, grants, FORCE RLS and deferred invalidation remain intact.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.email_message ADD COLUMN last_synced_at timestamptz;
ALTER TABLE public.calendar_event ADD COLUMN last_synced_at timestamptz;

-- Timestamp-only ingestion repair must not masquerade as newly changed mail for discovery.
-- The shared set_updated_at() function retains its behavior for every other relation.
DROP TRIGGER email_message_set_updated_at ON public.email_message;
CREATE TRIGGER email_message_set_updated_at
BEFORE UPDATE ON public.email_message FOR EACH ROW
WHEN ((to_jsonb(OLD) - 'ingested_at') IS DISTINCT FROM (to_jsonb(NEW) - 'ingested_at'))
EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER contact_overview_projection_email_change ON public.email_message;
CREATE CONSTRAINT TRIGGER contact_overview_projection_email_change
AFTER INSERT OR DELETE ON public.email_message DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_email_change_v1();
CREATE CONSTRAINT TRIGGER contact_overview_projection_email_change_update
AFTER UPDATE OF tenant_id, user_id, thread_id, source_account_id, sent_at, received_at, direction, deleted_at, internet_message_id, from_addr, to_addrs, cc_addrs, bcc_addrs, from_email_norm, to_emails_norm, cc_emails_norm, bcc_emails_norm, is_auto_generated ON public.email_message DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN ((OLD.tenant_id, OLD.user_id, OLD.thread_id, OLD.source_account_id, OLD.sent_at, OLD.received_at, OLD.direction, OLD.deleted_at, OLD.internet_message_id, OLD.from_addr, OLD.to_addrs, OLD.cc_addrs, OLD.bcc_addrs, OLD.from_email_norm, OLD.to_emails_norm, OLD.cc_emails_norm, OLD.bcc_emails_norm, OLD.is_auto_generated) IS DISTINCT FROM (NEW.tenant_id, NEW.user_id, NEW.thread_id, NEW.source_account_id, NEW.sent_at, NEW.received_at, NEW.direction, NEW.deleted_at, NEW.internet_message_id, NEW.from_addr, NEW.to_addrs, NEW.cc_addrs, NEW.bcc_addrs, NEW.from_email_norm, NEW.to_emails_norm, NEW.cc_emails_norm, NEW.bcc_emails_norm, NEW.is_auto_generated))
EXECUTE FUNCTION public.contact_overview_projection_email_change_v1();

DROP TRIGGER contact_overview_projection_calendar_change ON public.calendar_event;
CREATE CONSTRAINT TRIGGER contact_overview_projection_calendar_change
AFTER INSERT OR DELETE ON public.calendar_event DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();
CREATE CONSTRAINT TRIGGER contact_overview_projection_calendar_change_update
AFTER UPDATE ON public.calendar_event DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN ((to_jsonb(OLD) - ARRAY['updated_at', 'last_synced_at', 'source_etag', 'source_last_modified_at', 'raw']) IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['updated_at', 'last_synced_at', 'source_etag', 'source_last_modified_at', 'raw']))
EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();

DROP TRIGGER object_wiki_email_message_admission_change ON public.email_message;
CREATE TRIGGER object_wiki_email_message_admission_change
AFTER INSERT OR DELETE ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('email_message', 'one');
CREATE TRIGGER object_wiki_email_message_admission_change_update
AFTER UPDATE OF source_account_id, thread_id, from_email_norm, to_emails_norm, cc_emails_norm, bcc_emails_norm, direction, sent_at, received_at, ingested_at, deleted_at, sync_state ON public.email_message
FOR EACH ROW WHEN ((OLD.source_account_id, OLD.thread_id, OLD.from_email_norm, OLD.to_emails_norm, OLD.cc_emails_norm, OLD.bcc_emails_norm, OLD.direction, OLD.sent_at, OLD.received_at, OLD.ingested_at, OLD.deleted_at, OLD.sync_state) IS DISTINCT FROM (NEW.source_account_id, NEW.thread_id, NEW.from_email_norm, NEW.to_emails_norm, NEW.cc_emails_norm, NEW.bcc_emails_norm, NEW.direction, NEW.sent_at, NEW.received_at, NEW.ingested_at, NEW.deleted_at, NEW.sync_state))
EXECUTE FUNCTION public.object_wiki_invalidate_row_v1('email_message', 'one');

