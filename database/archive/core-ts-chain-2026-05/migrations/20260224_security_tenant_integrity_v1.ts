/**
 * Migration: Tenant integrity hardening
 *
 * Enforces tenant-coherent references to block cross-tenant links.
 * Uses NOT VALID constraints so existing legacy data can be backfilled safely.
 */

export const up = `
DO $$
BEGIN
  IF to_regclass('public.person') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_id_tenant ON person (id, tenant_id)';
  END IF;
  IF to_regclass('public.project') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_project_id_tenant ON project (id, tenant_id)';
  END IF;
  IF to_regclass('public.agent') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_id_tenant ON agent (id, tenant_id)';
  END IF;
  IF to_regclass('public.hats') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_hats_id_tenant ON hats (id, tenant_id)';
  END IF;
  IF to_regclass('public.interaction') IS NOT NULL THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_interaction_id_tenant ON interaction (id, tenant_id)';
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.chat_threads') IS NOT NULL
     AND to_regclass('public.hats') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='chat_threads' AND column_name='hat_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='chat_threads' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_chat_threads_hat_tenant') THEN
    EXECUTE 'ALTER TABLE chat_threads ADD CONSTRAINT fk_chat_threads_hat_tenant FOREIGN KEY (hat_id, tenant_id) REFERENCES hats(id, tenant_id) NOT VALID';
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.task') IS NOT NULL
     AND to_regclass('public.person') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='contact_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_task_person_tenant') THEN
    EXECUTE 'ALTER TABLE task ADD CONSTRAINT fk_task_person_tenant FOREIGN KEY (contact_id, tenant_id) REFERENCES person(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.task') IS NOT NULL
     AND to_regclass('public.project') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='project_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_task_project_tenant') THEN
    EXECUTE 'ALTER TABLE task ADD CONSTRAINT fk_task_project_tenant FOREIGN KEY (project_id, tenant_id) REFERENCES project(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.task') IS NOT NULL
     AND to_regclass('public.hats') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='hat_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='task' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_task_hat_tenant') THEN
    EXECUTE 'ALTER TABLE task ADD CONSTRAINT fk_task_hat_tenant FOREIGN KEY (hat_id, tenant_id) REFERENCES hats(id, tenant_id) NOT VALID';
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public.ai_proposal') IS NOT NULL
     AND to_regclass('public.agent') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='agent_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_proposal_agent_tenant') THEN
    EXECUTE 'ALTER TABLE ai_proposal ADD CONSTRAINT fk_ai_proposal_agent_tenant FOREIGN KEY (agent_id, tenant_id) REFERENCES agent(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.ai_proposal') IS NOT NULL
     AND to_regclass('public.interaction') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='interaction_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_proposal_interaction_tenant') THEN
    EXECUTE 'ALTER TABLE ai_proposal ADD CONSTRAINT fk_ai_proposal_interaction_tenant FOREIGN KEY (interaction_id, tenant_id) REFERENCES interaction(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.ai_proposal') IS NOT NULL
     AND to_regclass('public.person') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='contact_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_proposal_person_tenant') THEN
    EXECUTE 'ALTER TABLE ai_proposal ADD CONSTRAINT fk_ai_proposal_person_tenant FOREIGN KEY (contact_id, tenant_id) REFERENCES person(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.ai_proposal') IS NOT NULL
     AND to_regclass('public.project') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='project_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_proposal_project_tenant') THEN
    EXECUTE 'ALTER TABLE ai_proposal ADD CONSTRAINT fk_ai_proposal_project_tenant FOREIGN KEY (project_id, tenant_id) REFERENCES project(id, tenant_id) NOT VALID';
  END IF;

  IF to_regclass('public.ai_proposal') IS NOT NULL
     AND to_regclass('public.hats') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='hat_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_proposal' AND column_name='tenant_id')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ai_proposal_hat_tenant') THEN
    EXECUTE 'ALTER TABLE ai_proposal ADD CONSTRAINT fk_ai_proposal_hat_tenant FOREIGN KEY (hat_id, tenant_id) REFERENCES hats(id, tenant_id) NOT VALID';
  END IF;
END
$$;
`

export const down = `
DO $$
BEGIN
  IF to_regclass('public.chat_threads') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE chat_threads DROP CONSTRAINT IF EXISTS fk_chat_threads_hat_tenant';
  END IF;

  IF to_regclass('public.task') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_person_tenant';
    EXECUTE 'ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_project_tenant';
    EXECUTE 'ALTER TABLE task DROP CONSTRAINT IF EXISTS fk_task_hat_tenant';
  END IF;

  IF to_regclass('public.ai_proposal') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE ai_proposal DROP CONSTRAINT IF EXISTS fk_ai_proposal_agent_tenant';
    EXECUTE 'ALTER TABLE ai_proposal DROP CONSTRAINT IF EXISTS fk_ai_proposal_interaction_tenant';
    EXECUTE 'ALTER TABLE ai_proposal DROP CONSTRAINT IF EXISTS fk_ai_proposal_person_tenant';
    EXECUTE 'ALTER TABLE ai_proposal DROP CONSTRAINT IF EXISTS fk_ai_proposal_project_tenant';
    EXECUTE 'ALTER TABLE ai_proposal DROP CONSTRAINT IF EXISTS fk_ai_proposal_hat_tenant';
  END IF;
END
$$;

DROP INDEX IF EXISTS uq_contact_id_tenant;
DROP INDEX IF EXISTS uq_project_id_tenant;
DROP INDEX IF EXISTS uq_agent_id_tenant;
DROP INDEX IF EXISTS uq_hats_id_tenant;
DROP INDEX IF EXISTS uq_interaction_id_tenant;
`
