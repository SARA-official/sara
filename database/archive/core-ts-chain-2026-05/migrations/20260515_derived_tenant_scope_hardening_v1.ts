/**
 * Derived tenant-scope hardening v1.
 *
 * Adds per-user ownership to chat threads and closes direct anon/auth table
 * grants for derived tenant data that does not carry its own tenant_id column.
 */

export const up = `
ALTER TABLE IF EXISTS public.chat_threads
  ADD COLUMN IF NOT EXISTS owner_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE IF EXISTS public.chat_threads
  ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'private';

DO $$
BEGIN
  IF to_regclass('public.chat_threads') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_constraint
       WHERE conname = 'chat_threads_visibility_check'
         AND conrelid = 'public.chat_threads'::regclass
     ) THEN
    ALTER TABLE public.chat_threads
      ADD CONSTRAINT chat_threads_visibility_check
      CHECK (visibility IN ('private', 'tenant'));
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'public.chat_threads'::regclass
      AND tgname = 'trigger_update_chat_threads_updated_at'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE public.chat_threads DISABLE TRIGGER trigger_update_chat_threads_updated_at;
  END IF;
END $$;

WITH mapped_telegram_threads AS (
  SELECT DISTINCT ON (thread_id)
    thread_id,
    user_id
  FROM public.integration_telegram_chat_map
  WHERE thread_id IS NOT NULL
    AND user_id IS NOT NULL
  ORDER BY thread_id, updated_at DESC NULLS LAST
)
UPDATE public.chat_threads ct
SET owner_user_id = mapped.user_id
FROM mapped_telegram_threads mapped
WHERE ct.id = mapped.thread_id
  AND ct.owner_user_id IS NULL;

WITH tenant_owner_candidates AS (
  SELECT DISTINCT ON (up.tenant_id)
    up.tenant_id,
    up.user_id
  FROM public.user_profiles up
  LEFT JOIN public.platform_admins pa
    ON pa.user_id = up.user_id
  LEFT JOIN public.user_roles ur
    ON ur.user_id = up.user_id
   AND ur.tenant_id = up.tenant_id
  WHERE up.tenant_id IS NOT NULL
    AND up.user_id IS NOT NULL
  ORDER BY
    up.tenant_id,
    (pa.user_id IS NOT NULL) DESC,
    (ur.role = 'admin') DESC,
    up.created_at ASC NULLS LAST,
    up.user_id ASC
)
UPDATE public.chat_threads ct
SET owner_user_id = owner_candidate.user_id
FROM tenant_owner_candidates owner_candidate
WHERE ct.tenant_id = owner_candidate.tenant_id
  AND ct.owner_user_id IS NULL;

DO $$
BEGIN
  IF to_regclass('public.chat_threads') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.chat_threads WHERE owner_user_id IS NULL) THEN
    RAISE EXCEPTION 'Cannot enforce chat thread ownership: chat_threads.owner_user_id still has NULL rows';
  END IF;
END $$;

ALTER TABLE IF EXISTS public.chat_threads
  ALTER COLUMN owner_user_id SET NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'public.chat_threads'::regclass
      AND tgname = 'trigger_update_chat_threads_updated_at'
      AND NOT tgisinternal
  ) THEN
    ALTER TABLE public.chat_threads ENABLE TRIGGER trigger_update_chat_threads_updated_at;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_chat_threads_tenant_owner_updated
  ON public.chat_threads (tenant_id, owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_threads_tenant_visibility_updated
  ON public.chat_threads (tenant_id, visibility, updated_at DESC);

DO $$
DECLARE
  target_table_name TEXT;
BEGIN
  FOREACH target_table_name IN ARRAY ARRAY[
    'agent_events',
    'agent_model_config',
    'agent_steps',
    'agent_team_membership',
    'agent_todos',
    'ai_knowledge_embedding_batch_segment',
    'asset_derivatives',
    'asset_entity_links',
    'asset_folder_map',
    'asset_sources',
    'asset_tag_map',
    'asset_text',
    'asset_versions',
    'automation_action',
    'automation_aggregation',
    'automation_compiled',
    'automation_dedup',
    'automation_destination',
    'automation_filter',
    'automation_graph',
    'automation_guard',
    'automation_run_item',
    'automation_trigger',
    'calendar_attendee',
    'chat_message_attachments',
    'chat_messages',
    'chat_threads',
    'company_hats',
    'email_message_container',
    'external_contact_point_link',
    'external_container_state',
    'initiative_goal_current',
    'initiative_stakeholder',
    'initiative_tag',
    'integration_secret',
    'interaction_participant',
    'sync_item',
    'team_routing',
    'thread_participant'
  ]
  LOOP
    IF to_regclass('public.' || target_table_name) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', target_table_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', target_table_name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target_table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', target_table_name);

    EXECUTE format('DROP POLICY IF EXISTS privileged_only ON public.%I', target_table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_rls ON public.%I', target_table_name);
    EXECUTE format('DROP POLICY IF EXISTS user_rls ON public.%I', target_table_name);
    EXECUTE format(
      'DROP POLICY IF EXISTS %I_service_role_scope ON public.%I',
      target_table_name,
      target_table_name
    );
    EXECUTE format(
      'DROP POLICY IF EXISTS %I_app_tenant_scope ON public.%I',
      target_table_name,
      target_table_name
    );

    EXECUTE format(
      'CREATE POLICY privileged_only ON public.%I FOR ALL TO public USING (CURRENT_USER = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name])) WITH CHECK (CURRENT_USER = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name]))',
      target_table_name
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS chat_threads_owner_read ON public.chat_threads;
CREATE POLICY chat_threads_owner_read ON public.chat_threads
  FOR SELECT TO authenticated
  USING (
    tenant_id::text = COALESCE(
      auth.jwt() -> 'app_metadata' ->> 'tenant_id',
      auth.jwt() -> 'user_metadata' ->> 'tenant_id'
    )
    AND (owner_user_id = auth.uid() OR visibility = 'tenant')
  );

DROP POLICY IF EXISTS chat_threads_owner_insert ON public.chat_threads;
CREATE POLICY chat_threads_owner_insert ON public.chat_threads
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id::text = COALESCE(
      auth.jwt() -> 'app_metadata' ->> 'tenant_id',
      auth.jwt() -> 'user_metadata' ->> 'tenant_id'
    )
    AND owner_user_id = auth.uid()
  );

DROP POLICY IF EXISTS chat_threads_owner_update ON public.chat_threads;
CREATE POLICY chat_threads_owner_update ON public.chat_threads
  FOR UPDATE TO authenticated
  USING (
    tenant_id::text = COALESCE(
      auth.jwt() -> 'app_metadata' ->> 'tenant_id',
      auth.jwt() -> 'user_metadata' ->> 'tenant_id'
    )
    AND owner_user_id = auth.uid()
  )
  WITH CHECK (
    tenant_id::text = COALESCE(
      auth.jwt() -> 'app_metadata' ->> 'tenant_id',
      auth.jwt() -> 'user_metadata' ->> 'tenant_id'
    )
    AND owner_user_id = auth.uid()
  );

DROP POLICY IF EXISTS chat_threads_owner_delete ON public.chat_threads;
CREATE POLICY chat_threads_owner_delete ON public.chat_threads
  FOR DELETE TO authenticated
  USING (
    tenant_id::text = COALESCE(
      auth.jwt() -> 'app_metadata' ->> 'tenant_id',
      auth.jwt() -> 'user_metadata' ->> 'tenant_id'
    )
    AND owner_user_id = auth.uid()
  );

DROP POLICY IF EXISTS chat_messages_thread_read ON public.chat_messages;
CREATE POLICY chat_messages_thread_read ON public.chat_messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND (ct.owner_user_id = auth.uid() OR ct.visibility = 'tenant')
    )
  );

DROP POLICY IF EXISTS chat_messages_thread_insert ON public.chat_messages;
CREATE POLICY chat_messages_thread_insert ON public.chat_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND (ct.owner_user_id = auth.uid() OR ct.visibility = 'tenant')
    )
  );

DROP POLICY IF EXISTS chat_messages_thread_update ON public.chat_messages;
CREATE POLICY chat_messages_thread_update ON public.chat_messages
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND ct.owner_user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND ct.owner_user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS chat_messages_thread_delete ON public.chat_messages;
CREATE POLICY chat_messages_thread_delete ON public.chat_messages
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND ct.owner_user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS chat_message_attachments_thread_read ON public.chat_message_attachments;
CREATE POLICY chat_message_attachments_thread_read ON public.chat_message_attachments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.chat_messages cm
      JOIN public.chat_threads ct ON ct.id = cm.thread_id
      WHERE cm.id = chat_message_attachments.message_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND (ct.owner_user_id = auth.uid() OR ct.visibility = 'tenant')
    )
  );
`

export const down = `
DROP POLICY IF EXISTS chat_message_attachments_thread_read ON public.chat_message_attachments;
DROP POLICY IF EXISTS chat_messages_thread_delete ON public.chat_messages;
DROP POLICY IF EXISTS chat_messages_thread_update ON public.chat_messages;
DROP POLICY IF EXISTS chat_messages_thread_insert ON public.chat_messages;
DROP POLICY IF EXISTS chat_messages_thread_read ON public.chat_messages;
DROP POLICY IF EXISTS chat_threads_owner_delete ON public.chat_threads;
DROP POLICY IF EXISTS chat_threads_owner_update ON public.chat_threads;
DROP POLICY IF EXISTS chat_threads_owner_insert ON public.chat_threads;
DROP POLICY IF EXISTS chat_threads_owner_read ON public.chat_threads;

DROP INDEX IF EXISTS public.idx_chat_threads_tenant_visibility_updated;
DROP INDEX IF EXISTS public.idx_chat_threads_tenant_owner_updated;

ALTER TABLE IF EXISTS public.chat_threads
  DROP CONSTRAINT IF EXISTS chat_threads_visibility_check;

ALTER TABLE IF EXISTS public.chat_threads
  DROP COLUMN IF EXISTS visibility,
  DROP COLUMN IF EXISTS owner_user_id;
`
