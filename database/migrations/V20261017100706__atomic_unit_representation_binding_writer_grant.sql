SET LOCAL lock_timeout = '2s';

-- Z113 restored the representation producer (AtomicUnitRepresentationStore inserts and updates
-- bindings from the worker as sara_app). Forced tenant RLS (sara_app_tenant_isolation) remains.
GRANT INSERT, UPDATE ON TABLE public.atomic_unit_representation_binding TO sara_app;
