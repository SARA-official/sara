-- Projection is populated transactionally; historical ticks remain readable via JSON.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.heartbeat_tick_health ADD COLUMN lanes_projected boolean;
CREATE TABLE public.heartbeat_tick_lane_v1 (
  tick_id uuid NOT NULL REFERENCES public.heartbeat_tick_health(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  lane text, status text, claimed text, errors text, skip_reason text
);
CREATE INDEX idx_heartbeat_tick_lane_v1_created ON public.heartbeat_tick_lane_v1 (created_at);
CREATE INDEX idx_heartbeat_tick_lane_v1_tick ON public.heartbeat_tick_lane_v1 (tick_id);
ALTER TABLE public.heartbeat_tick_lane_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.heartbeat_tick_lane_v1 FORCE ROW LEVEL SECURITY;
CREATE POLICY privileged_only ON public.heartbeat_tick_lane_v1
  USING (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]))
  WITH CHECK (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));
CREATE POLICY sara_app_runtime_global_access ON public.heartbeat_tick_lane_v1 TO sara_app USING (true) WITH CHECK (true);
GRANT ALL ON public.heartbeat_tick_lane_v1 TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_tick_lane_v1 TO sara_app;
CREATE FUNCTION public.project_heartbeat_tick_lanes_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.heartbeat_tick_lane_v1 WHERE tick_id = NEW.id;
  INSERT INTO public.heartbeat_tick_lane_v1 (tick_id, created_at, lane, status, claimed, errors, skip_reason)
  SELECT NEW.id, NEW.created_at, l->>'lane', l->>'status', l->>'claimed', l->>'errors', l->>'skip_reason'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.lanes) = 'array' THEN NEW.lanes ELSE '[]'::jsonb END) l;
  UPDATE public.heartbeat_tick_health SET lanes_projected = true WHERE id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER project_heartbeat_tick_lanes_v1 AFTER INSERT OR UPDATE OF lanes ON public.heartbeat_tick_health
FOR EACH ROW EXECUTE FUNCTION public.project_heartbeat_tick_lanes_v1();
