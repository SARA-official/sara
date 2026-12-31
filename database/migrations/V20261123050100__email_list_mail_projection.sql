-- NULL preserves the existing raw-header read for historical messages.
ALTER TABLE public.email_message ADD COLUMN list_mail boolean;

CREATE FUNCTION public.email_message_list_mail_v1() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.list_mail := COALESCE(
    NEW.raw_headers @? '$[*] ? ((@.name like_regex "^list-id$" flag "i") || (@.name like_regex "^precedence$" flag "i" && @.value like_regex "^ *list *$" flag "i"))'::jsonpath,
    false
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER email_message_list_mail_v1
BEFORE INSERT OR UPDATE OF raw_headers ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.email_message_list_mail_v1();
