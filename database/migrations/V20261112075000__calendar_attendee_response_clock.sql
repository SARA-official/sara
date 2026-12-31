SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- Persists across sync's DELETE/reinsert of attendee rows. An initial observation
-- has no known response date. Only a subsequent actual response transition is dated.
CREATE TABLE public.calendar_attendee_response_clock (
  calendar_event_id uuid NOT NULL REFERENCES public.calendar_event(id) ON DELETE CASCADE,
  email_norm text NOT NULL,
  response_status text,
  response_changed_at timestamptz,
  PRIMARY KEY (calendar_event_id, email_norm)
);
ALTER TABLE public.calendar_attendee_response_clock OWNER TO sara_migration_admin;
ALTER TABLE public.calendar_attendee_response_clock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.calendar_attendee_response_clock FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_indirect_tenant_isolation ON public.calendar_attendee_response_clock
  TO sara_app
  USING (EXISTS (SELECT 1 FROM public.calendar_event e
    WHERE e.id=calendar_event_id AND public.app_can_access_tenant(e.tenant_id)))
  WITH CHECK (EXISTS (SELECT 1 FROM public.calendar_event e
    WHERE e.id=calendar_event_id AND public.app_can_access_tenant(e.tenant_id)));
GRANT SELECT, INSERT, UPDATE ON public.calendar_attendee_response_clock TO sara_app;

CREATE FUNCTION public.capture_calendar_attendee_response_clock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $function$
DECLARE address text;
BEGIN
  IF TG_OP='DELETE' THEN
    address := lower(trim(OLD.email));
    IF address IS NOT NULL AND address<>'' AND EXISTS (
      SELECT 1 FROM public.calendar_event WHERE id=OLD.calendar_event_id
    ) THEN
      INSERT INTO public.calendar_attendee_response_clock
        (calendar_event_id,email_norm,response_status)
      VALUES (OLD.calendar_event_id,address,OLD.response_status)
      ON CONFLICT (calendar_event_id,email_norm) DO NOTHING;
    END IF;
    RETURN OLD;
  END IF;
  address := lower(trim(NEW.email));
  IF address IS NULL OR address='' THEN RETURN NEW; END IF;
  -- UPDATE has an authoritative OLD status even on the first post-cutover write.
  INSERT INTO public.calendar_attendee_response_clock AS clock
    (calendar_event_id,email_norm,response_status,response_changed_at)
  VALUES (NEW.calendar_event_id,address,NEW.response_status,
    CASE WHEN TG_OP='UPDATE' THEN
      CASE WHEN OLD.response_status IS DISTINCT FROM NEW.response_status THEN statement_timestamp() END
    END)
  ON CONFLICT (calendar_event_id,email_norm) DO UPDATE SET
    response_changed_at=CASE
      WHEN clock.response_status IS DISTINCT FROM EXCLUDED.response_status THEN statement_timestamp()
      ELSE clock.response_changed_at END,
    response_status=EXCLUDED.response_status;
  RETURN NEW;
END
$function$;
ALTER FUNCTION public.capture_calendar_attendee_response_clock() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.capture_calendar_attendee_response_clock() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.capture_calendar_attendee_response_clock() TO sara_app;
CREATE TRIGGER calendar_attendee_response_clock_preserve
  BEFORE DELETE ON public.calendar_attendee
  FOR EACH ROW EXECUTE FUNCTION public.capture_calendar_attendee_response_clock();
CREATE TRIGGER calendar_attendee_response_clock_capture
  AFTER INSERT OR UPDATE OF response_status,email ON public.calendar_attendee
  FOR EACH ROW EXECUTE FUNCTION public.capture_calendar_attendee_response_clock();

-- No old rows are stamped as recent; no backfill, source/provider edit or sealed-file change.
-- Unknown initial declines stay out of Today; the calendar page retains them.
