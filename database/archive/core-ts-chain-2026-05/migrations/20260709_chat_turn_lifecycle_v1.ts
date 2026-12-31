/**
 * Migration: canonical chat turn lifecycle v1
 *
 * Adds a durable, tenant-scoped lifecycle record for every user chat message
 * processed by the agent runtime. The record is the authoritative owner of
 * queue dispatch, active run attribution, terminal state, and the single
 * visible assistant reply for that user turn.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.chat_turn (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  thread_id UUID NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  user_message_id UUID NOT NULL REFERENCES public.chat_messages(id) ON DELETE CASCADE,
  requested_by_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  agent_id UUID NOT NULL REFERENCES public.agent(id) ON DELETE RESTRICT,
  agent_loop_version TEXT NOT NULL,
  agent_session_id UUID NULL REFERENCES public.agent_session(id) ON DELETE SET NULL,
  active_run_id UUID NULL REFERENCES public.agent_session_run(id) ON DELETE SET NULL,
  queue_job_id TEXT NULL,
  final_message_id UUID NULL REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  terminal_reason TEXT NULL,
  cancel_requested_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_turn_status_check CHECK (
    status IN ('queued', 'dispatching', 'running', 'background', 'completed', 'failed', 'cancelled')
  ),
  CONSTRAINT chat_turn_user_message_unique UNIQUE (tenant_id, user_message_id)
);

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS chat_turn_id UUID NULL REFERENCES public.chat_turn(id) ON DELETE SET NULL;

ALTER TABLE public.agent_session_run
  ADD COLUMN IF NOT EXISTS chat_turn_id UUID NULL REFERENCES public.chat_turn(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_one_assistant_reply_per_turn
  ON public.chat_messages (chat_turn_id)
  WHERE chat_turn_id IS NOT NULL AND role = 'assistant';

CREATE INDEX IF NOT EXISTS idx_chat_turn_tenant_thread_dispatch
  ON public.chat_turn (tenant_id, thread_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_chat_turn_tenant_session_active
  ON public.chat_turn (tenant_id, agent_session_id, status, updated_at DESC)
  WHERE agent_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_session_run_chat_turn
  ON public.agent_session_run (tenant_id, chat_turn_id, started_at ASC)
  WHERE chat_turn_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.chat_turn_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chat_turn_set_updated_at ON public.chat_turn;
CREATE TRIGGER chat_turn_set_updated_at
BEFORE UPDATE ON public.chat_turn
FOR EACH ROW
EXECUTE FUNCTION public.chat_turn_touch_updated_at();

ALTER TABLE public.chat_turn ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_turn FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_turn TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.chat_turn;
CREATE POLICY sara_app_tenant_isolation ON public.chat_turn
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.chat_turn;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.chat_turn FROM sara_app;

DROP TRIGGER IF EXISTS chat_turn_set_updated_at ON public.chat_turn;
DROP FUNCTION IF EXISTS public.chat_turn_touch_updated_at();

DROP INDEX IF EXISTS public.idx_agent_session_run_chat_turn;
DROP INDEX IF EXISTS public.idx_chat_turn_tenant_session_active;
DROP INDEX IF EXISTS public.idx_chat_turn_tenant_thread_dispatch;
DROP INDEX IF EXISTS public.idx_chat_messages_one_assistant_reply_per_turn;

ALTER TABLE public.agent_session_run
  DROP COLUMN IF EXISTS chat_turn_id;

ALTER TABLE public.chat_messages
  DROP COLUMN IF EXISTS chat_turn_id;

DROP TABLE IF EXISTS public.chat_turn;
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
