-- ProjectMem 1214 and its class: seven tables carry exactly one RLS policy, `privileged_only`, which
-- admits only postgres/service_role/supabase_admin/supabase_auth_admin. The runtime role `sara_app`
-- (the role Core connects as, rolbypassrls = false) is not in that list, so every Core read of these
-- tables returns zero rows and every write is rejected, although the tables already GRANT sara_app
-- SELECT, INSERT, UPDATE, DELETE. Measured 2026-09-19 (owner tenant, as sara_app): 7 initiatives
-- visible, 0 initiative_stakeholder rows visible; the dev orchestrator's audit found the same shape
-- on the other six (every initiative goal shows "Progress: 0%", every Google/Microsoft contact sync
-- reports an error per contact, initiative tag chips and filters are always empty, 11 company_hats
-- rows are invisible, the agent model override is silently ignored).
--
-- Cause: apps/core/src/migrations/20260515_derived_tenant_scope_hardening_v1.ts:120-186 dropped the
-- app policy per table and created `privileged_only` without a replacement.
--
-- Fix, additive only, mirroring V20260919074008 (#1201): `privileged_only` stays exactly as it is;
-- permissive policies OR per role, so this adds a sara_app path without widening the privileged
-- roles. Tenant scope is derived through the parents' foreign keys and the baseline helper
-- `app_can_access_tenant(tenant_id)`, as in `sara_app_indirect_tenant_isolation` elsewhere.
--
-- Link tables (two parents) require BOTH parents in the SAME accessible tenant (AND, not OR): with
-- OR, a link whose other end lies in a foreign tenant could become visible or be created. A row
-- whose parents disagree on the tenant therefore stays invisible to sara_app — fail-closed, nothing
-- is deleted. Whether such rows exist cannot be counted by sara_app or by the migration role (both
-- are subject to the forced RLS); the count query is shipped separately
-- (scratchpad/rls/cross-tenant-count.sql, to run with an approved RLS-bypassing read role).
--
-- Ownership: all seven tables are owned by sara_migration_admin (checked 2026-09-19 via pg_class),
-- so Flyway can create the policies directly. `chat_source_space_registry` is deliberately absent:
-- no runtime reference, no tenant_id, no foreign key — there is no tenant path to build.

-- 1. initiative_stakeholder (ProjectMem 1214): the initiative decides the tenant; a person or agent
--    stakeholder must belong to that same tenant (the table's XOR check keeps exactly one of them).
CREATE POLICY sara_app_indirect_tenant_isolation ON public.initiative_stakeholder
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.initiative parent
      WHERE parent.id = initiative_stakeholder.initiative_id
        AND public.app_can_access_tenant(parent.tenant_id)
        AND (
          initiative_stakeholder.person_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.person member
            WHERE member.id = initiative_stakeholder.person_id
              AND member.tenant_id = parent.tenant_id
          )
        )
        AND (
          initiative_stakeholder.agent_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.agent member
            WHERE member.id = initiative_stakeholder.agent_id
              AND member.tenant_id = parent.tenant_id
          )
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.initiative parent
      WHERE parent.id = initiative_stakeholder.initiative_id
        AND public.app_can_access_tenant(parent.tenant_id)
        AND (
          initiative_stakeholder.person_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.person member
            WHERE member.id = initiative_stakeholder.person_id
              AND member.tenant_id = parent.tenant_id
          )
        )
        AND (
          initiative_stakeholder.agent_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.agent member
            WHERE member.id = initiative_stakeholder.agent_id
              AND member.tenant_id = parent.tenant_id
          )
        )
    )
  );

-- 2. initiative_goal_current: one parent, the goal, which carries its own tenant_id.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.initiative_goal_current
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1 FROM public.initiative_goal parent
      WHERE parent.id = initiative_goal_current.goal_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.initiative_goal parent
      WHERE parent.id = initiative_goal_current.goal_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- 3. external_contact_point_link: both the external contact and the contact point in one tenant.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.external_contact_point_link
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.external_contact parent
      JOIN public.contact_point other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = external_contact_point_link.external_contact_id
        AND other.id = external_contact_point_link.contact_point_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.external_contact parent
      JOIN public.contact_point other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = external_contact_point_link.external_contact_id
        AND other.id = external_contact_point_link.contact_point_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- 4. initiative_tag: the initiative and the tag in one tenant.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.initiative_tag
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.initiative parent
      JOIN public.tag other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = initiative_tag.initiative_id
        AND other.id = initiative_tag.tag_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.initiative parent
      JOIN public.tag other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = initiative_tag.initiative_id
        AND other.id = initiative_tag.tag_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- 5. company_hats: the company and the hat in one tenant.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.company_hats
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.company parent
      JOIN public.hats other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = company_hats.company_id
        AND other.id = company_hats.hat_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.company parent
      JOIN public.hats other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = company_hats.company_id
        AND other.id = company_hats.hat_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- 6. agent_model_config: one parent, the agent.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.agent_model_config
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1 FROM public.agent parent
      WHERE parent.id = agent_model_config.agent_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.agent parent
      WHERE parent.id = agent_model_config.agent_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );

-- 7. interaction_participant: the interaction and the person in one tenant. The table has never held
--    a row; covered now so it is not born broken.
CREATE POLICY sara_app_indirect_tenant_isolation ON public.interaction_participant
  FOR ALL TO sara_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.interaction parent
      JOIN public.person other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = interaction_participant.interaction_id
        AND other.id = interaction_participant.person_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.interaction parent
      JOIN public.person other ON other.tenant_id = parent.tenant_id
      WHERE parent.id = interaction_participant.interaction_id
        AND other.id = interaction_participant.person_id
        AND public.app_can_access_tenant(parent.tenant_id)
    )
  );
