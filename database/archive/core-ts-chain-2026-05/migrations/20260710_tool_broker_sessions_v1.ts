/**
 * Migration: Tool Broker sessions v1
 *
 * Adds tenant-scoped, bounded semantic read sessions for chat follow-ups.
 * Session state stores only normalized intent, compact summaries, and source
 * references. Raw provider payloads, credentials, and external bodies remain
 * outside this ledger.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.tool_broker_session (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  agent_session_id UUID NULL REFERENCES public.agent_session(id) ON DELETE SET NULL,
  chat_thread_id UUID NULL REFERENCES public.chat_threads(id) ON DELETE SET NULL,
  origin_chat_turn_id UUID NULL REFERENCES public.chat_turn(id) ON DELETE SET NULL,
  capability_graph_snapshot_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'active',
  goal TEXT NOT NULL,
  capability_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_broker_run_id UUID NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_session_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_session_status_check CHECK (
    status IN ('active', 'idle', 'compacted', 'closed', 'expired', 'cancelled', 'failed')
  ),
  CONSTRAINT tool_broker_session_goal_check CHECK (char_length(goal) BETWEEN 1 AND 1200),
  CONSTRAINT tool_broker_session_capability_refs_array CHECK (jsonb_typeof(capability_refs_json) = 'array'),
  CONSTRAINT tool_broker_session_state_object CHECK (jsonb_typeof(state_json) = 'object'),
  CONSTRAINT tool_broker_session_summary_object CHECK (jsonb_typeof(summary_json) = 'object'),
  CONSTRAINT tool_broker_session_source_refs_array CHECK (jsonb_typeof(source_refs_json) = 'array'),
  CONSTRAINT tool_broker_session_graph_snapshot_tenant_fkey
    FOREIGN KEY (tenant_id, capability_graph_snapshot_id)
    REFERENCES public.tool_broker_capability_graph_snapshot (tenant_id, id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.tool_broker_session_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES public.tool_broker_session(id) ON DELETE CASCADE,
  broker_run_id UUID NULL REFERENCES public.tool_broker_run(id) ON DELETE SET NULL,
  agent_session_run_id UUID NULL REFERENCES public.agent_session_run(id) ON DELETE SET NULL,
  sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  event_type TEXT NOT NULL,
  safe_payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_broker_session_event_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT tool_broker_session_event_payload_object CHECK (jsonb_typeof(safe_payload_json) = 'object'),
  CONSTRAINT tool_broker_session_event_sequence_unique UNIQUE (session_id, sequence)
);

ALTER TABLE public.tool_broker_run
  ADD COLUMN IF NOT EXISTS tool_broker_session_id UUID NULL;

ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_session_tenant_fkey;
ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_session_tenant_fkey
  FOREIGN KEY (tenant_id, tool_broker_session_id)
  REFERENCES public.tool_broker_session (tenant_id, id)
  ON DELETE SET NULL (tool_broker_session_id);

CREATE INDEX IF NOT EXISTS idx_tool_broker_session_thread_active
  ON public.tool_broker_session (tenant_id, chat_thread_id, updated_at DESC)
  WHERE status IN ('active', 'idle', 'compacted');
CREATE INDEX IF NOT EXISTS idx_tool_broker_session_expiry
  ON public.tool_broker_session (tenant_id, expires_at ASC)
  WHERE status IN ('active', 'idle', 'compacted');
CREATE INDEX IF NOT EXISTS idx_tool_broker_session_event_session
  ON public.tool_broker_session_event (tenant_id, session_id, sequence ASC);
CREATE INDEX IF NOT EXISTS idx_tool_broker_run_session
  ON public.tool_broker_run (tenant_id, tool_broker_session_id, created_at ASC)
  WHERE tool_broker_session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.tool_broker_session_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tool_broker_session_set_updated_at ON public.tool_broker_session;
CREATE TRIGGER tool_broker_session_set_updated_at
BEFORE UPDATE ON public.tool_broker_session
FOR EACH ROW
EXECUTE FUNCTION public.tool_broker_session_touch_updated_at();

ALTER TABLE public.tool_broker_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_session FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_session_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_broker_session_event FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_session TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_session_event TO sara_app;
GRANT USAGE, SELECT ON SEQUENCE public.tool_broker_session_event_sequence_seq TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_session;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_session
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_session_event;
CREATE POLICY sara_app_tenant_isolation ON public.tool_broker_session_event
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_session_event;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tool_broker_session;

REVOKE USAGE, SELECT ON SEQUENCE public.tool_broker_session_event_sequence_seq FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_session_event FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.tool_broker_session FROM sara_app;

DROP TRIGGER IF EXISTS tool_broker_session_set_updated_at ON public.tool_broker_session;
DROP FUNCTION IF EXISTS public.tool_broker_session_touch_updated_at();

DROP INDEX IF EXISTS public.idx_tool_broker_run_session;
DROP INDEX IF EXISTS public.idx_tool_broker_session_event_session;
DROP INDEX IF EXISTS public.idx_tool_broker_session_expiry;
DROP INDEX IF EXISTS public.idx_tool_broker_session_thread_active;

ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT IF EXISTS tool_broker_run_session_tenant_fkey;
ALTER TABLE public.tool_broker_run
  DROP COLUMN IF EXISTS tool_broker_session_id;

DROP TABLE IF EXISTS public.tool_broker_session_event;
DROP TABLE IF EXISTS public.tool_broker_session;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
