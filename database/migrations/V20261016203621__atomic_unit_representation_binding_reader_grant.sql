SET LOCAL lock_timeout = '2s';

-- The canonical representation reader requires SELECT; existing forced tenant RLS remains.
-- No producer is wired in this source base, so dormant persistence methods grant no write rights.
GRANT SELECT ON TABLE public.atomic_unit_representation_binding TO sara_app;
