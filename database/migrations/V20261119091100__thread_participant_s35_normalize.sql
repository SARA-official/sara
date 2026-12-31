-- Existing participant addresses are already normalized; preserve that invariant for future writes.
CREATE FUNCTION public.thread_participant_normalize_email_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.email_norm := lower(NEW.email_norm);
  RETURN NEW;
END;
$$;

CREATE TRIGGER thread_participant_normalize_email_v1
BEFORE INSERT OR UPDATE OF email_norm ON public.thread_participant
FOR EACH ROW EXECUTE FUNCTION public.thread_participant_normalize_email_v1();
