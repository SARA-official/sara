-- Project management, step 2 of 2: Themen, milestones, orders and external sessions.
-- Binding model: DATENMODELL.md (2026-12-23). Additive only: no existing row, column, constraint,
-- policy or grant is changed. One transaction. New tables and functions come first; the existing
-- tables follow at the end, the busiest ones (agent_session_run, task) last, so that their
-- exclusive lock is short. lock_timeout makes the migration give up instead of queueing in front
-- of live traffic; it can simply be run again.
--
-- An "order" is a task with an order number. Only a task created in (or moved into) an initiative
-- with order_rules gets one. Every rule below asks for that number, so all other tasks behave
-- exactly as before.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------------------------
-- 1. Thema: tree, versions of the Stand, tags
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.work_topic (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '[^[:space:]]'),
  label text,
  description text,
  goal text,
  responsible_user_profile_id uuid,
  responsible_agent_id uuid,
  acceptor_agent_id uuid,
  state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'broken')),
  sort_order integer NOT NULL DEFAULT 0,
  released_at timestamptz,
  released_by_user_profile_id uuid,
  archived_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_topic_id_tenant_uq UNIQUE (id, tenant_id),
  CONSTRAINT work_topic_one_responsible_check
    CHECK (num_nonnulls(responsible_user_profile_id, responsible_agent_id) <= 1),
  CONSTRAINT work_topic_responsible_user_fk FOREIGN KEY (tenant_id, responsible_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (responsible_user_profile_id),
  CONSTRAINT work_topic_responsible_agent_fk FOREIGN KEY (tenant_id, responsible_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (responsible_agent_id),
  CONSTRAINT work_topic_acceptor_agent_fk FOREIGN KEY (tenant_id, acceptor_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (acceptor_agent_id),
  CONSTRAINT work_topic_released_user_fk FOREIGN KEY (tenant_id, released_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (released_by_user_profile_id)
);
CREATE INDEX work_topic_tenant_order_idx ON public.work_topic (tenant_id, sort_order, id);
COMMENT ON TABLE public.work_topic IS
  'Thema of any level (Hauptkategorie, Thema, Welle ...). Loose object: no board, no initiative. Archived, never deleted.';
COMMENT ON COLUMN public.work_topic.label IS 'What the user calls this kind of Thema. Free text without meaning for Core.';
COMMENT ON COLUMN public.work_topic.acceptor_agent_id IS
  'Employee who accepts orders of this Thema by default. NULL = owner of the initiative of the order.';
COMMENT ON COLUMN public.work_topic.released_at IS
  'Single orders of this Thema, those without a milestone, may start. Orders of a milestone need the release of the milestone.';
COMMENT ON COLUMN public.work_topic.sort_order IS 'Place among the Themen without a parent. Below a parent, work_topic_link.sort_order counts.';
COMMENT ON COLUMN public.work_topic.row_version IS 'Raised by the writing service; a writer names the version it read.';

CREATE TABLE public.work_topic_link (
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  parent_topic_id uuid NOT NULL,
  child_topic_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'part_of' CHECK (kind IN ('part_of')),
  is_main boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, parent_topic_id, child_topic_id),
  CONSTRAINT work_topic_link_no_self_check CHECK (parent_topic_id <> child_topic_id),
  CONSTRAINT work_topic_link_parent_fk FOREIGN KEY (parent_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id),
  CONSTRAINT work_topic_link_child_fk FOREIGN KEY (child_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id),
  -- An exclusion constraint, not a unique index: it is checked at the end of the statement, so
  -- one UPDATE can hand the flag from one parent to another.
  CONSTRAINT work_topic_link_one_main_parent
    EXCLUDE USING btree (child_topic_id WITH =) WHERE (is_main) DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX work_topic_link_child_idx ON public.work_topic_link (tenant_id, child_topic_id);
COMMENT ON TABLE public.work_topic_link IS
  'Nesting of Themen: several parents, any depth, no cycles. Other relations (relates to, depends on ...) belong in object_relationships.';
COMMENT ON COLUMN public.work_topic_link.kind IS 'Kind of nesting. Closed list, because rules follow from nesting.';
COMMENT ON COLUMN public.work_topic_link.is_main IS
  'Main parent: breadcrumb and place in the tree. Exactly one as soon as a Thema has parents.';

CREATE TABLE public.work_topic_stand (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  work_topic_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  body text NOT NULL CHECK (body ~ '[^[:space:]]'),
  written_by_user_profile_id uuid,
  written_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_topic_stand_version_uq UNIQUE (work_topic_id, version),
  CONSTRAINT work_topic_stand_author_check
    CHECK (num_nonnulls(written_by_user_profile_id, written_by_agent_id) = 1),
  CONSTRAINT work_topic_stand_topic_fk FOREIGN KEY (work_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id),
  CONSTRAINT work_topic_stand_user_fk FOREIGN KEY (tenant_id, written_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id),
  CONSTRAINT work_topic_stand_agent_fk FOREIGN KEY (tenant_id, written_by_agent_id)
    REFERENCES public.agent (tenant_id, id)
);
COMMENT ON TABLE public.work_topic_stand IS
  'Where a Thema stands, one row per version; the highest version counts. Append only. A writer inserts "version it read + 1", so a second writer collides instead of overwriting.';

CREATE TABLE public.work_topic_tag (
  tenant_id uuid NOT NULL,
  work_topic_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, work_topic_id, tag_id),
  FOREIGN KEY (work_topic_id, tenant_id) REFERENCES public.work_topic (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, tag_id) REFERENCES public.tag (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX work_topic_tag_tenant_tag_idx ON public.work_topic_tag (tenant_id, tag_id);

CREATE TABLE public.initiative_deliverable_tag (
  tenant_id uuid NOT NULL,
  initiative_deliverable_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, initiative_deliverable_id, tag_id),
  FOREIGN KEY (initiative_deliverable_id, tenant_id)
    REFERENCES public.initiative_deliverable (id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, tag_id) REFERENCES public.tag (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX initiative_deliverable_tag_tenant_tag_idx
  ON public.initiative_deliverable_tag (tenant_id, tag_id);

-- ---------------------------------------------------------------------------------------------
-- 2. Fixed links between orders, external sessions, commands (foreign keys to task: section 7)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.task_link (
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  task_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('after', 'follow_up_of', 'replaced_by')),
  other_task_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, task_id, kind, other_task_id),
  CONSTRAINT task_link_no_self_check CHECK (task_id <> other_task_id)
);
CREATE INDEX task_link_other_idx ON public.task_link (tenant_id, other_task_id, kind);
COMMENT ON TABLE public.task_link IS
  'Fixed links between orders, read as a sentence: task_id <kind> other_task_id. A linked task cannot be deleted from the database.';

CREATE TABLE public.agent_harness_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  harness text NOT NULL CHECK (harness IN ('codex', 'claude', 'qwen', 'dsh')),
  harness_version text,
  external_session_id text NOT NULL CHECK (external_session_id <> ''),
  cwd text,
  model text,
  work_topic_id uuid,
  current_task_id uuid,
  state text NOT NULL DEFAULT 'unknown'
    CHECK (state IN ('running', 'waiting_for_person', 'idle', 'ended', 'unreachable', 'unknown')),
  raw_state text,
  waiting_for text,
  activity_text text,
  activity_at timestamptz,
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  observed_at timestamptz NOT NULL DEFAULT now(),
  last_compaction_at timestamptz,
  controls text[] NOT NULL DEFAULT '{}'
    CHECK (controls <@ ARRAY['message', 'steer', 'continue', 'interrupt', 'stop', 'approve']),
  do_not_continue boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_harness_session_tenant_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT agent_harness_session_external_uq UNIQUE (tenant_id, harness, external_session_id),
  CONSTRAINT agent_harness_session_agent_fk FOREIGN KEY (tenant_id, agent_id)
    REFERENCES public.agent (tenant_id, id),
  CONSTRAINT agent_harness_session_topic_fk FOREIGN KEY (work_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id)
);
CREATE INDEX agent_harness_session_agent_topic_idx
  ON public.agent_harness_session (tenant_id, agent_id, work_topic_id);
CREATE INDEX agent_harness_session_task_idx
  ON public.agent_harness_session (tenant_id, current_task_id) WHERE current_task_id IS NOT NULL;
COMMENT ON TABLE public.agent_harness_session IS
  'One row per session of an external harness: its latest known state. No conversation content beyond the one line in activity_text.';
COMMENT ON COLUMN public.agent_harness_session.observed_at IS
  'When the state was last confirmed. Screens show the age; an old "running" is not shown as running.';
COMMENT ON COLUMN public.agent_harness_session.do_not_continue IS 'Session contradicted the Stand or a decision and must not get another order.';

CREATE TABLE public.agent_harness_command (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  agent_harness_session_id uuid,
  task_id uuid,
  kind text NOT NULL CHECK (kind IN ('start', 'continue', 'message', 'interrupt', 'stop')),
  run_purpose text CHECK (run_purpose IN ('work', 'acceptance')),
  session_reason text,
  body text,
  state text NOT NULL DEFAULT 'stored'
    CHECK (state IN ('stored', 'sending', 'accepted', 'started', 'failed', 'unclear')),
  state_detail text,
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  requested_by_user_profile_id uuid,
  requested_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Only a start has no session yet: the harness names it afterwards.
  CONSTRAINT agent_harness_command_session_check
    CHECK (kind = 'start' OR agent_harness_session_id IS NOT NULL),
  CONSTRAINT agent_harness_command_message_check CHECK (kind <> 'message' OR body ~ '[^[:space:]]'),
  CONSTRAINT agent_harness_command_requester_check
    CHECK (num_nonnulls(requested_by_user_profile_id, requested_by_agent_id) <= 1),
  CONSTRAINT agent_harness_command_agent_fk FOREIGN KEY (tenant_id, agent_id)
    REFERENCES public.agent (tenant_id, id),
  CONSTRAINT agent_harness_command_session_fk FOREIGN KEY (tenant_id, agent_harness_session_id)
    REFERENCES public.agent_harness_session (tenant_id, id),
  CONSTRAINT agent_harness_command_user_fk FOREIGN KEY (tenant_id, requested_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (requested_by_user_profile_id),
  CONSTRAINT agent_harness_command_requesting_agent_fk FOREIGN KEY (tenant_id, requested_by_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (requested_by_agent_id)
);
CREATE INDEX agent_harness_command_open_idx ON public.agent_harness_command (tenant_id, created_at)
  WHERE state IN ('stored', 'sending', 'failed', 'unclear');
CREATE INDEX agent_harness_command_task_idx ON public.agent_harness_command (tenant_id, task_id)
  WHERE task_id IS NOT NULL;
-- An order is never handed out twice: while one start or continue is on its way or unclear,
-- there cannot be a second one.
CREATE UNIQUE INDEX agent_harness_command_one_delivery_uq ON public.agent_harness_command (task_id)
  WHERE kind IN ('start', 'continue') AND state IN ('stored', 'sending', 'accepted', 'unclear') AND settled_at IS NULL;
COMMENT ON COLUMN public.agent_harness_command.settled_at IS
  'A person has dealt with a failed or unclear command. It leaves "needs you".';
COMMENT ON TABLE public.agent_harness_command IS
  'Commands from SARA to external sessions. The id is the delivery key for the harness; the text is frozen here.';

-- ---------------------------------------------------------------------------------------------
-- 3. Rules that look at more than one row (triggers on existing tables: sections 5 to 7)
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION public.work_topic_related_v1(p_tenant_id uuid, p_a uuid, p_b uuid) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog AS $related$
  WITH RECURSIVE up(start_id, id) AS (
    VALUES (p_a, p_a), (p_b, p_b)
    UNION
    SELECT up.start_id, l.parent_topic_id
    FROM up JOIN public.work_topic_link l ON l.tenant_id = p_tenant_id AND l.child_topic_id = up.id
  )
  SELECT EXISTS (SELECT 1 FROM up WHERE (start_id = p_a AND id = p_b) OR (start_id = p_b AND id = p_a))
$related$;
COMMENT ON FUNCTION public.work_topic_related_v1(uuid, uuid, uuid) IS
  'True when one Thema is the other or lies under it, through any parent.';

-- Nesting must stay free of cycles. The lock makes two sessions that nest at the same time wait
-- for each other, otherwise each would miss the link of the other.
CREATE FUNCTION public.work_topic_link_guard_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('work_topic_link:' || OLD.tenant_id::text, 0));
    RETURN OLD;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('work_topic_link:' || NEW.tenant_id::text, 0));
  IF TG_OP = 'INSERT' OR (NEW.parent_topic_id, NEW.child_topic_id)
      IS DISTINCT FROM (OLD.parent_topic_id, OLD.child_topic_id) THEN
    IF EXISTS (
      WITH RECURSIVE up(id) AS (
        VALUES (NEW.parent_topic_id)
        UNION
        SELECT l.parent_topic_id FROM up
          JOIN public.work_topic_link l ON l.tenant_id = NEW.tenant_id AND l.child_topic_id = up.id
      ) SELECT 1 FROM up WHERE id = NEW.child_topic_id
    ) THEN
      RAISE EXCEPTION 'WORK_TOPIC_CYCLE' USING ERRCODE = '23514',
        DETAIL = 'The parent already lies under this Thema.';
    END IF;
  END IF;
  RETURN NEW;
END
$guard$;
CREATE TRIGGER work_topic_link_guard BEFORE INSERT OR UPDATE OR DELETE ON public.work_topic_link
  FOR EACH ROW EXECUTE FUNCTION public.work_topic_link_guard_v1();

-- At least one main parent: the first parent becomes it, and when the main parent goes, the
-- oldest remaining one takes over (a living Thema before an archived one). "At most one" is the
-- exclusion constraint.
CREATE FUNCTION public.work_topic_link_main_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $main$
DECLARE
  v_tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
  v_child uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.child_topic_id ELSE NEW.child_topic_id END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.work_topic_link
                 WHERE tenant_id = v_tenant AND child_topic_id = v_child AND is_main) THEN
    UPDATE public.work_topic_link l SET is_main = true
    WHERE l.tenant_id = v_tenant AND l.child_topic_id = v_child
      AND l.parent_topic_id = (
        SELECT c.parent_topic_id FROM public.work_topic_link c
        JOIN public.work_topic p ON p.id = c.parent_topic_id AND p.tenant_id = c.tenant_id
        WHERE c.tenant_id = v_tenant AND c.child_topic_id = v_child
        ORDER BY (p.archived_at IS NOT NULL), c.created_at, c.parent_topic_id LIMIT 1);
  END IF;
  RETURN NULL;
END
$main$;
CREATE TRIGGER work_topic_link_main AFTER INSERT OR UPDATE OF is_main OR DELETE ON public.work_topic_link
  FOR EACH ROW EXECUTE FUNCTION public.work_topic_link_main_v1();

CREATE FUNCTION public.task_link_guard_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('task_link:' || NEW.tenant_id::text, 0));
  IF EXISTS (
    WITH RECURSIVE ahead(id) AS (
      VALUES (NEW.other_task_id)
      UNION
      SELECT l.other_task_id FROM ahead
        JOIN public.task_link l ON l.tenant_id = NEW.tenant_id AND l.task_id = ahead.id AND l.kind = NEW.kind
    ) SELECT 1 FROM ahead WHERE id = NEW.task_id
  ) THEN
    RAISE EXCEPTION 'TASK_LINK_CYCLE' USING ERRCODE = '23514',
      DETAIL = format('The other order already leads back to this one through "%s".', NEW.kind);
  END IF;
  RETURN NEW;
END
$guard$;
CREATE TRIGGER task_link_guard BEFORE INSERT OR UPDATE ON public.task_link
  FOR EACH ROW EXECUTE FUNCTION public.task_link_guard_v1();

-- Lock order. Every task write ends by updating the one knowledge_delivery_revision row of its
-- tenant (trigger knowledge_delivery_changed). Handing out a number locks the initiative before
-- that. A session that changed one order and then creates the next would lock the two rows the
-- other way round, and two such sessions would deadlock. So take the row that every task write
-- takes anyway first. SECURITY DEFINER because sara_app may read that row but not lock it.
CREATE FUNCTION public.task_order_lock_v1(p_tenant_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $lock$
BEGIN
  IF public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM public.knowledge_delivery_revision r
  WHERE r.tenant_id = p_tenant_id ORDER BY r.workspace_key FOR NO KEY UPDATE;
END
$lock$;

-- Number, main Thema and result of an order.
CREATE FUNCTION public.task_work_order_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $order$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.initiative_id IS DISTINCT FROM OLD.initiative_id THEN
    NEW.order_no := NULL;
    IF NEW.initiative_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.initiative i
      WHERE i.id = NEW.initiative_id AND i.tenant_id = NEW.tenant_id AND i.order_rules
    ) THEN
      -- Same order as every other task write: task rows, then the knowledge row, then the initiative.
      PERFORM 1 FROM public.task p
      WHERE p.id = NEW.parent_task_id AND p.tenant_id = NEW.tenant_id FOR KEY SHARE;
      PERFORM public.task_order_lock_v1(NEW.tenant_id);
      -- The row lock hands out one number at a time; a rolled back order gives its number back.
      UPDATE public.initiative i SET order_counter = i.order_counter + 1
      WHERE i.id = NEW.initiative_id AND i.tenant_id = NEW.tenant_id AND i.order_rules
      RETURNING i.order_counter INTO NEW.order_no;
    END IF;
  ELSE
    NEW.order_no := OLD.order_no;
  END IF;

  IF NEW.order_no IS NULL THEN
    -- Moved out of the order rules: an ordinary task again, without a result.
    IF TG_OP = 'UPDATE' AND OLD.order_no IS NOT NULL THEN
      NEW.outcome := NULL;
      NEW.closed_at := NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.order_no IS NULL AND NEW.outcome IS NULL AND NEW.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'ORDER_FROM_CLOSED_TASK' USING ERRCODE = '23514',
      HINT = 'A finished task cannot become an order. Reopen it first or give it a result in the same step.';
  END IF;

  IF NEW.milestone_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.initiative_deliverable d
    WHERE d.id = NEW.milestone_id AND d.tenant_id = NEW.tenant_id AND d.initiative_id = NEW.initiative_id
  ) THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_OF_OTHER_INITIATIVE' USING ERRCODE = '23514',
      HINT = 'Clear or change the milestone together with the initiative.';
  END IF;

  IF NEW.work_topic_id IS NULL AND NEW.milestone_id IS NOT NULL THEN
    SELECT d.work_topic_id INTO NEW.work_topic_id FROM public.initiative_deliverable d
    WHERE d.id = NEW.milestone_id AND d.tenant_id = NEW.tenant_id;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.order_no IS NOT NULL AND OLD.outcome <> NEW.outcome THEN
    RAISE EXCEPTION 'ORDER_HAS_RESULT' USING ERRCODE = '23514',
      DETAIL = format('The order already ended as "%s".', OLD.outcome),
      HINT = 'Reopen the order first; then it can get another result.';
  END IF;
  RETURN NEW;
END
$order$;

-- A milestone that gets or changes its Thema takes along the orders that had taken it over.
CREATE FUNCTION public.initiative_deliverable_topic_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $topic$
BEGIN
  UPDATE public.task t SET work_topic_id = NEW.work_topic_id
  WHERE t.tenant_id = NEW.tenant_id AND t.milestone_id = NEW.id AND t.order_no IS NOT NULL
    AND (t.work_topic_id IS NULL OR t.work_topic_id = OLD.work_topic_id);
  RETURN NULL;
END
$topic$;

-- Main Thema of an order and Thema of its milestone: equal, or one lies under the other.
-- Checked when the order, the milestone or the nesting changes. The last two look at open orders
-- only, so finished work never blocks a new structure. Deferrable, so that one transaction can
-- move several of them.
CREATE FUNCTION public.work_order_topic_check_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $check$
DECLARE
  v_order bigint;
BEGIN
  IF TG_TABLE_NAME = 'task' THEN
    -- Read the row again: with a deferred check, NEW may be an older version.
    SELECT t.order_no INTO v_order FROM public.task t
      JOIN public.initiative_deliverable d ON d.id = t.milestone_id AND d.tenant_id = t.tenant_id
    WHERE t.id = NEW.id AND t.tenant_id = NEW.tenant_id AND t.order_no IS NOT NULL
      AND t.work_topic_id <> d.work_topic_id
      AND NOT public.work_topic_related_v1(t.tenant_id, t.work_topic_id, d.work_topic_id);
  ELSIF TG_TABLE_NAME = 'initiative_deliverable' THEN
    SELECT t.order_no INTO v_order FROM public.task t
      JOIN public.initiative_deliverable d ON d.id = t.milestone_id AND d.tenant_id = t.tenant_id
    WHERE t.tenant_id = NEW.tenant_id AND t.milestone_id = NEW.id AND t.order_no IS NOT NULL
      AND t.closed_at IS NULL AND t.deleted_at IS NULL AND t.work_topic_id <> d.work_topic_id
      AND NOT public.work_topic_related_v1(t.tenant_id, t.work_topic_id, d.work_topic_id)
    ORDER BY t.order_no LIMIT 1;
  ELSE
    SELECT t.order_no INTO v_order FROM public.task t
      JOIN public.initiative_deliverable d ON d.id = t.milestone_id AND d.tenant_id = t.tenant_id
    WHERE t.tenant_id = OLD.tenant_id AND t.order_no IS NOT NULL
      AND t.closed_at IS NULL AND t.deleted_at IS NULL AND t.work_topic_id <> d.work_topic_id
      AND NOT public.work_topic_related_v1(t.tenant_id, t.work_topic_id, d.work_topic_id)
    ORDER BY t.order_no LIMIT 1;
  END IF;
  IF v_order IS NOT NULL THEN
    RAISE EXCEPTION 'ORDER_TOPIC_CONFLICT' USING ERRCODE = '23514',
      DETAIL = format('Order %s: its main Thema and the Thema of its milestone do not lie under each other.', v_order);
  END IF;
  RETURN NULL;
END
$check$;
CREATE CONSTRAINT TRIGGER work_topic_link_order_topic_check
  AFTER DELETE ON public.work_topic_link
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW
  EXECUTE FUNCTION public.work_order_topic_check_v1();

-- Orders already hold their initiative (fk_task_initiative_tenant). Milestones would go with it
-- (ON DELETE CASCADE), also when the hat of the initiative is deleted. Deleting the whole tenant
-- still works: the tenant row is gone by then.
CREATE FUNCTION public.initiative_keep_milestones_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $keep$
BEGIN
  IF EXISTS (SELECT 1 FROM public.initiative_deliverable d
             WHERE d.initiative_id = OLD.id AND d.tenant_id = OLD.tenant_id)
     AND EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'INITIATIVE_HAS_MILESTONES' USING ERRCODE = '23503',
      DETAIL = 'Deleting this initiative would delete its milestones.',
      HINT = 'Archive the initiative, or move its milestones first.';
  END IF;
  RETURN OLD;
END
$keep$;

-- task.milestone_id is emptied when a milestone is deleted. Open orders of a milestone that was
-- never released would turn into single orders and could start with their Thema.
CREATE FUNCTION public.initiative_deliverable_keep_orders_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $keep$
BEGIN
  IF EXISTS (SELECT 1 FROM public.task t
             WHERE t.tenant_id = OLD.tenant_id AND t.milestone_id = OLD.id
               AND t.order_no IS NOT NULL AND t.closed_at IS NULL AND t.deleted_at IS NULL)
     AND EXISTS (SELECT 1 FROM public.tenant x WHERE x.id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'MILESTONE_HAS_OPEN_ORDERS' USING ERRCODE = '23503',
      HINT = 'Move the open orders to another milestone, make them single orders or close them first.';
  END IF;
  RETURN OLD;
END
$keep$;

-- Code that only knows "met" can still set a failed check to met.
CREATE FUNCTION public.task_acceptance_criterion_met_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $met$
BEGIN
  NEW.unmet_state := NULL;
  RETURN NEW;
END
$met$;

-- object_relationships has no foreign keys. For links with a Thema, and for links between Thema,
-- milestone, order and archived development card, both ends must exist in the tenant of the link.
CREATE FUNCTION public.object_relationships_work_ends_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $ends$
DECLARE
  v_end record;
  v_found boolean;
BEGIN
  FOR v_end IN SELECT * FROM (VALUES
      (NEW.source_object_type, NEW.source_object_id),
      (NEW.target_object_type, NEW.target_object_id)) AS e(object_type, object_id)
  LOOP
    v_found := CASE v_end.object_type
      WHEN 'work_topic' THEN EXISTS (SELECT 1 FROM public.work_topic x
        WHERE x.id = v_end.object_id AND x.tenant_id = NEW.tenant_id)
      WHEN 'milestone' THEN EXISTS (SELECT 1 FROM public.initiative_deliverable x
        WHERE x.id = v_end.object_id AND x.tenant_id = NEW.tenant_id)
      WHEN 'task' THEN EXISTS (SELECT 1 FROM public.task x
        WHERE x.id = v_end.object_id AND x.tenant_id = NEW.tenant_id)
      WHEN 'dev_card' THEN EXISTS (SELECT 1 FROM public.object_ref x
        WHERE x.object_type = 'dev_card' AND x.object_id = v_end.object_id AND x.tenant_id = NEW.tenant_id)
      ELSE true
    END;
    IF NOT v_found THEN
      RAISE EXCEPTION 'LINK_END_NOT_FOUND' USING ERRCODE = '23503',
        DETAIL = format('%s %s does not exist in this tenant.', v_end.object_type, v_end.object_id);
    END IF;
  END LOOP;
  RETURN NEW;
END
$ends$;

-- ---------------------------------------------------------------------------------------------
-- 4. Owner, row level security, grants
-- ---------------------------------------------------------------------------------------------
DO $security$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['work_topic', 'work_topic_link', 'work_topic_stand', 'work_topic_tag',
    'initiative_deliverable_tag', 'task_link', 'agent_harness_session', 'agent_harness_command'] LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO sara_migration_admin', relation);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, sara_app', relation);
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON public.%I TO sara_app
        USING (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin())
          OR tenant_id = (SELECT public.app_current_tenant_id())))
        WITH CHECK (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin())
          OR tenant_id = (SELECT public.app_current_tenant_id())))', relation);
  END LOOP;
END
$security$;

-- Themen, sessions and commands have no DELETE: they are archived, ended or settled.
-- The Stand has no UPDATE either: every version stays as it was written.
GRANT SELECT, INSERT, UPDATE ON public.work_topic, public.agent_harness_session TO sara_app;
GRANT SELECT, INSERT ON public.agent_harness_command TO sara_app;
GRANT UPDATE (state, state_detail, state_changed_at, settled_at, agent_harness_session_id) ON public.agent_harness_command TO sara_app;
GRANT SELECT, INSERT ON public.work_topic_stand TO sara_app;
GRANT SELECT, INSERT, DELETE ON public.work_topic_link, public.work_topic_tag,
  public.initiative_deliverable_tag, public.task_link TO sara_app;
-- Moving a Thema is "new link, delete the old one"; only these two attributes change in place.
GRANT UPDATE (is_main, sort_order) ON public.work_topic_link TO sara_app;

REVOKE ALL ON FUNCTION public.work_topic_related_v1(uuid, uuid, uuid), public.work_topic_link_guard_v1(),
  public.work_topic_link_main_v1(), public.task_link_guard_v1(), public.task_order_lock_v1(uuid),
  public.task_work_order_v1(), public.initiative_deliverable_topic_v1(), public.work_order_topic_check_v1(),
  public.initiative_keep_milestones_v1(), public.initiative_deliverable_keep_orders_v1(),
  public.task_acceptance_criterion_met_v1(), public.object_relationships_work_ends_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.work_topic_related_v1(uuid, uuid, uuid), public.task_order_lock_v1(uuid) TO sara_app;

-- ---------------------------------------------------------------------------------------------
-- 5. Employee, initiative (Vorhaben), milestone, free links
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.agent
  ADD COLUMN harness text NOT NULL DEFAULT 'sara',
  ADD CONSTRAINT agent_harness_check CHECK (harness IN ('sara', 'codex', 'claude', 'qwen', 'dsh'));
COMMENT ON COLUMN public.agent.harness IS
  'Program that runs this employee. Anything but sara is never started by the loop in Core.';

ALTER TABLE public.initiative
  ADD COLUMN order_rules boolean NOT NULL DEFAULT false,
  ADD COLUMN order_prefix text,
  ADD COLUMN order_counter bigint NOT NULL DEFAULT 0,
  ADD COLUMN owner_user_profile_id uuid,
  ADD CONSTRAINT initiative_order_prefix_check CHECK (order_prefix ~ '^[A-Z][A-Z0-9]*$'),
  ADD CONSTRAINT initiative_order_rules_check
    CHECK (NOT order_rules OR (order_prefix IS NOT NULL AND owner_user_profile_id IS NOT NULL)),
  ADD CONSTRAINT initiative_owner_user_fk FOREIGN KEY (tenant_id, owner_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id);
CREATE UNIQUE INDEX initiative_order_prefix_uq ON public.initiative (tenant_id, order_prefix)
  WHERE order_prefix IS NOT NULL;
COMMENT ON COLUMN public.initiative.order_rules IS
  'Tasks created in this initiative are numbered orders and follow the order rules. Tasks that were there before stay ordinary tasks.';
COMMENT ON COLUMN public.initiative.order_counter IS 'Last order number given out. Raised only by the trigger on task.';
COMMENT ON COLUMN public.initiative.owner_user_profile_id IS
  'The person who releases milestones and accepts by default. A login, unlike owner_person_id, which is a contact.';
CREATE TRIGGER initiative_keep_milestones BEFORE DELETE ON public.initiative
  FOR EACH ROW WHEN (OLD.order_rules OR OLD.order_counter > 0)
  EXECUTE FUNCTION public.initiative_keep_milestones_v1();

ALTER TABLE public.initiative_deliverable
  ADD COLUMN work_topic_id uuid,
  ADD COLUMN target_text text,
  ADD COLUMN current_text text,
  ADD COLUMN current_at timestamptz,
  ADD COLUMN current_by_user_profile_id uuid,
  ADD COLUMN current_by_agent_id uuid,
  ADD COLUMN released_at timestamptz,
  ADD COLUMN released_by_user_profile_id uuid,
  ADD CONSTRAINT initiative_deliverable_current_author_check
    CHECK (num_nonnulls(current_by_user_profile_id, current_by_agent_id) <= 1),
  ADD CONSTRAINT initiative_deliverable_topic_fk FOREIGN KEY (work_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id),
  ADD CONSTRAINT initiative_deliverable_current_user_fk FOREIGN KEY (tenant_id, current_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (current_by_user_profile_id),
  ADD CONSTRAINT initiative_deliverable_current_agent_fk FOREIGN KEY (tenant_id, current_by_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (current_by_agent_id),
  ADD CONSTRAINT initiative_deliverable_released_user_fk FOREIGN KEY (tenant_id, released_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (released_by_user_profile_id);
CREATE INDEX initiative_deliverable_topic_idx
  ON public.initiative_deliverable (tenant_id, work_topic_id) WHERE work_topic_id IS NOT NULL;
COMMENT ON COLUMN public.initiative_deliverable.target_text IS 'Target value as text, for example "5 von 5".';
COMMENT ON COLUMN public.initiative_deliverable.released_at IS
  'Goal and scope released by the owner. Orders of a milestone without release are not started.';
CREATE TRIGGER initiative_deliverable_topic AFTER UPDATE OF work_topic_id ON public.initiative_deliverable
  FOR EACH ROW WHEN (NEW.work_topic_id IS NOT NULL AND NEW.work_topic_id IS DISTINCT FROM OLD.work_topic_id)
  EXECUTE FUNCTION public.initiative_deliverable_topic_v1();
-- Fires after initiative_deliverable_topic has taken the orders along (order of the names).
CREATE CONSTRAINT TRIGGER initiative_deliverable_topic_check
  AFTER UPDATE OF work_topic_id ON public.initiative_deliverable
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW
  WHEN (NEW.work_topic_id IS NOT NULL)
  EXECUTE FUNCTION public.work_order_topic_check_v1();

CREATE TRIGGER initiative_deliverable_keep_orders BEFORE DELETE ON public.initiative_deliverable
  FOR EACH ROW EXECUTE FUNCTION public.initiative_deliverable_keep_orders_v1();

CREATE TRIGGER object_relationships_work_ends
  BEFORE INSERT OR UPDATE OF tenant_id, source_object_type, source_object_id, target_object_type, target_object_id
  ON public.object_relationships FOR EACH ROW
  WHEN (NEW.source_object_type = 'work_topic' OR NEW.target_object_type = 'work_topic'
    OR (NEW.source_object_type IN ('milestone', 'task', 'dev_card')
      AND NEW.target_object_type IN ('milestone', 'task', 'dev_card')))
  EXECUTE FUNCTION public.object_relationships_work_ends_v1();

-- ---------------------------------------------------------------------------------------------
-- 6. Attempts and evidence
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.agent_session_run
  ADD COLUMN run_purpose text,
  ADD COLUMN session_decision text,
  ADD COLUMN session_reason text,
  ADD COLUMN agent_harness_session_id uuid,
  ADD COLUMN continued_from_session_id uuid,
  ADD CONSTRAINT agent_session_run_continued_from_fk FOREIGN KEY (tenant_id, continued_from_session_id)
    REFERENCES public.agent_session (tenant_id, id) ON DELETE SET NULL (continued_from_session_id),
  ADD CONSTRAINT agent_session_run_purpose_check CHECK (run_purpose IN ('work', 'acceptance')),
  ADD CONSTRAINT agent_session_run_session_decision_check CHECK (session_decision IN ('continued', 'new')),
  ADD CONSTRAINT agent_session_run_harness_session_fk FOREIGN KEY (tenant_id, agent_harness_session_id)
    REFERENCES public.agent_harness_session (tenant_id, id);
COMMENT ON COLUMN public.agent_session_run.run_purpose IS
  'What an attempt on an order is for. run_type keeps saying how the run was triggered (manual, heartbeat, external ...).';
CREATE INDEX agent_session_run_continued_from_idx
  ON public.agent_session_run (tenant_id, continued_from_session_id) WHERE continued_from_session_id IS NOT NULL;
COMMENT ON COLUMN public.agent_session_run.continued_from_session_id IS
  'Session of an earlier order of the same Thema whose summaries this attempt starts from. Per attempt: a restart on the same order can differ.';
COMMENT ON COLUMN public.agent_session_run.session_reason IS 'Why the session was continued or new, as shown to people.';

ALTER TABLE public.delivery_acceptance_decision
  ADD COLUMN agent_session_run_id uuid,
  ADD CONSTRAINT delivery_acceptance_decision_run_fk FOREIGN KEY (tenant_id, agent_session_run_id)
    REFERENCES public.agent_session_run (tenant_id, id) ON DELETE SET NULL (agent_session_run_id);
CREATE INDEX delivery_acceptance_decision_run_idx
  ON public.delivery_acceptance_decision (tenant_id, agent_session_run_id) WHERE agent_session_run_id IS NOT NULL;
COMMENT ON COLUMN public.delivery_acceptance_decision.agent_session_run_id IS 'Attempt that was judged.';

ALTER TABLE public.task_acceptance_criterion
  ADD COLUMN evidence_by_user_profile_id uuid,
  ADD COLUMN evidence_by_agent_id uuid,
  ADD COLUMN evidence_run_id uuid,
  ADD COLUMN evidence_at timestamptz,
  ADD COLUMN unmet_state text,
  ADD COLUMN verdict_note text,
  ADD CONSTRAINT task_acceptance_criterion_unmet_state_check
    CHECK (unmet_state IS NULL OR (NOT met AND unmet_state IN ('failed', 'not_measurable_yet'))),
  ADD CONSTRAINT task_acceptance_criterion_evidence_author_check
    CHECK (num_nonnulls(evidence_by_user_profile_id, evidence_by_agent_id) <= 1),
  ADD CONSTRAINT task_acceptance_criterion_evidence_user_fk FOREIGN KEY (tenant_id, evidence_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id) ON DELETE SET NULL (evidence_by_user_profile_id),
  ADD CONSTRAINT task_acceptance_criterion_evidence_agent_fk FOREIGN KEY (tenant_id, evidence_by_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (evidence_by_agent_id),
  ADD CONSTRAINT task_acceptance_criterion_evidence_run_fk FOREIGN KEY (tenant_id, evidence_run_id)
    REFERENCES public.agent_session_run (tenant_id, id) ON DELETE SET NULL (evidence_run_id);
CREATE TRIGGER task_acceptance_criterion_met BEFORE UPDATE OF met ON public.task_acceptance_criterion
  FOR EACH ROW WHEN (NEW.met AND NEW.unmet_state IS NOT NULL)
  EXECUTE FUNCTION public.task_acceptance_criterion_met_v1();
CREATE INDEX task_acceptance_criterion_evidence_run_idx
  ON public.task_acceptance_criterion (tenant_id, evidence_run_id) WHERE evidence_run_id IS NOT NULL;
COMMENT ON COLUMN public.task_acceptance_criterion.unmet_state IS
  'Why a checked criterion is not met. NULL with met = false means: not checked yet.';
COMMENT ON COLUMN public.task_acceptance_criterion.verdict_note IS 'What the acceptor found.';
COMMENT ON COLUMN public.task_acceptance_criterion.evidence_run_id IS
  'Attempt that delivered the evidence. Evidence of an earlier attempt does not count for a later acceptance.';

-- ---------------------------------------------------------------------------------------------
-- 7. Order
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.task
  ADD COLUMN work_topic_id uuid,
  ADD COLUMN why text,
  ADD COLUMN how text,
  ADD COLUMN order_no bigint,
  ADD COLUMN order_rank bigint,
  ADD COLUMN is_incident boolean NOT NULL DEFAULT false,
  ADD COLUMN outcome text,
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN fields_locked_at timestamptz,
  ADD COLUMN session_mode text NOT NULL DEFAULT 'automatic',
  ADD COLUMN acceptance_by text NOT NULL DEFAULT 'inherit',
  ADD COLUMN acceptor_agent_id uuid,
  ADD CONSTRAINT task_outcome_check
    CHECK (outcome IN ('accepted', 'faulty', 'cancelled', 'replaced', 'retired')),
  -- An order is closed exactly when it has a result. This also stops every older code path that
  -- would close an order through its status alone.
  ADD CONSTRAINT task_order_outcome_check CHECK (
    order_no IS NULL
    OR CASE
         WHEN status = 'done' THEN outcome IS NOT DISTINCT FROM 'accepted' AND closed_at IS NOT NULL
         WHEN status = 'cancelled' THEN
           outcome IS NOT NULL AND outcome <> 'accepted' AND closed_at IS NOT NULL
         ELSE outcome IS NULL AND closed_at IS NULL
       END
  ),
  ADD CONSTRAINT task_session_mode_check CHECK (session_mode IN ('automatic', 'continue', 'new')),
  ADD CONSTRAINT task_acceptance_by_check CHECK (acceptance_by IN ('inherit', 'owner', 'employee')),
  ADD CONSTRAINT task_acceptor_shape_check CHECK (acceptor_agent_id IS NULL OR acceptance_by = 'employee'),
  ADD CONSTRAINT task_work_topic_fk FOREIGN KEY (work_topic_id, tenant_id)
    REFERENCES public.work_topic (id, tenant_id),
  ADD CONSTRAINT task_acceptor_agent_fk FOREIGN KEY (tenant_id, acceptor_agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (acceptor_agent_id);
CREATE UNIQUE INDEX task_order_no_uq ON public.task (initiative_id, order_no) WHERE order_no IS NOT NULL;
CREATE INDEX idx_task_tenant_work_topic ON public.task (tenant_id, work_topic_id)
  WHERE work_topic_id IS NOT NULL;
COMMENT ON COLUMN public.task.work_topic_id IS
  'Main Thema of an order. Filled from the milestone when empty. Further Themen are free links.';
COMMENT ON COLUMN public.task.order_no IS
  'Number inside the initiative, shown as <order_prefix>-<order_no>. Set by trigger, never reused. A task with a number is an order.';
COMMENT ON COLUMN public.task.order_rank IS 'Order of work inside the milestone or Thema. NULL comes last, then order_no.';
COMMENT ON COLUMN public.task.outcome IS 'The one result of an order. NULL while it is open.';
COMMENT ON COLUMN public.task.closed_at IS 'When the order got its result, whatever the result. completed_at stays for done only.';
COMMENT ON COLUMN public.task.fields_locked_at IS
  'Set at the first attempt. While set, Core refuses changes to title, description, why, how and checks.';
COMMENT ON COLUMN public.task.acceptance_by IS
  'inherit = acceptor of the Thema, else owner of the initiative; owner; employee = acceptor_agent_id.';
CREATE TRIGGER task_work_order
  BEFORE INSERT OR UPDATE OF initiative_id, milestone_id, work_topic_id, order_no, outcome ON public.task
  FOR EACH ROW EXECUTE FUNCTION public.task_work_order_v1();
CREATE CONSTRAINT TRIGGER task_order_topic_check
  AFTER INSERT OR UPDATE OF initiative_id, milestone_id, work_topic_id ON public.task
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW
  WHEN (NEW.order_no IS NOT NULL AND NEW.milestone_id IS NOT NULL AND NEW.work_topic_id IS NOT NULL)
  EXECUTE FUNCTION public.work_order_topic_check_v1();

ALTER TABLE public.task_link
  ADD CONSTRAINT task_link_task_fk FOREIGN KEY (task_id, tenant_id) REFERENCES public.task (id, tenant_id),
  ADD CONSTRAINT task_link_other_fk FOREIGN KEY (other_task_id, tenant_id) REFERENCES public.task (id, tenant_id);
ALTER TABLE public.agent_harness_session
  ADD CONSTRAINT agent_harness_session_task_fk FOREIGN KEY (current_task_id, tenant_id) REFERENCES public.task (id, tenant_id) ON DELETE SET NULL (current_task_id);
ALTER TABLE public.agent_harness_command
  ADD CONSTRAINT agent_harness_command_task_fk FOREIGN KEY (task_id, tenant_id) REFERENCES public.task (id, tenant_id) ON DELETE SET NULL (task_id);
