-- Keep the legacy attribution fields. The existing keys protect writes until
-- the personal indexes are ready and the backfill and key change commit together.
ALTER TABLE public.email_sender_policy ADD COLUMN user_id uuid;
ALTER TABLE public.email_sender_domain_policy ADD COLUMN user_id uuid;
ALTER TABLE public.email_sender_policy_suggestion ADD COLUMN user_id uuid;
ALTER TABLE public.hat_filter_profile ADD COLUMN user_id uuid;
ALTER TABLE public.contact_candidate_suppression ADD COLUMN user_id uuid;

-- Legacy contact cards may have email addresses that have no channel link yet.
-- Keep extraction identical for the index and exact workspace matches.
CREATE FUNCTION public.contact_email_addresses_v1(card jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $fn$
  SELECT ARRAY(
    SELECT DISTINCT lower(btrim(address))
    FROM (
      SELECT card->>'email' AS address
      UNION ALL
      SELECT coalesce(item->>'value',item->>'email',item->>'address',item->>'raw',item#>>'{}')
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(card->'emails')='array'
        THEN card->'emails' ELSE '[]'::jsonb END) AS entries(item)
    ) addresses
    WHERE nullif(btrim(address),'') IS NOT NULL
  )
$fn$;
REVOKE ALL ON FUNCTION public.contact_email_addresses_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.contact_email_addresses_v1(jsonb) TO sara_app, service_role;
