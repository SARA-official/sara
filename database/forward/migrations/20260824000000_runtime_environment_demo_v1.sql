-- Forward migration: admit the isolated Demo runtime in durable provenance.
--
-- Each widened constraint is installed and validated under a temporary name
-- while the stricter production/dev constraint remains authoritative. The
-- final DROP/RENAME is therefore only a short catalog swap after validation.

ALTER TABLE public.agent_session_run
  ADD CONSTRAINT agent_session_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_ingress_environment_demo_v1_check;
ALTER TABLE public.agent_session_run
  DROP CONSTRAINT agent_session_run_ingress_environment_check;
ALTER TABLE public.agent_session_run
  RENAME CONSTRAINT agent_session_run_ingress_environment_demo_v1_check
  TO agent_session_run_ingress_environment_check;

ALTER TABLE public.agent_session_run
  ADD CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.agent_session_run
  VALIDATE CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check;
ALTER TABLE public.agent_session_run
  DROP CONSTRAINT agent_session_run_last_worker_environment_check;
ALTER TABLE public.agent_session_run
  RENAME CONSTRAINT agent_session_run_last_worker_environment_demo_v1_check
  TO agent_session_run_last_worker_environment_check;

ALTER TABLE public.chat_turn
  ADD CONSTRAINT chat_turn_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.chat_turn
  VALIDATE CONSTRAINT chat_turn_ingress_environment_demo_v1_check;
ALTER TABLE public.chat_turn
  DROP CONSTRAINT chat_turn_ingress_environment_check;
ALTER TABLE public.chat_turn
  RENAME CONSTRAINT chat_turn_ingress_environment_demo_v1_check
  TO chat_turn_ingress_environment_check;

ALTER TABLE public.chat_turn
  ADD CONSTRAINT chat_turn_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.chat_turn
  VALIDATE CONSTRAINT chat_turn_last_worker_environment_demo_v1_check;
ALTER TABLE public.chat_turn
  DROP CONSTRAINT chat_turn_last_worker_environment_check;
ALTER TABLE public.chat_turn
  RENAME CONSTRAINT chat_turn_last_worker_environment_demo_v1_check
  TO chat_turn_last_worker_environment_check;

ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.tool_broker_run
  VALIDATE CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT tool_broker_run_ingress_environment_check;
ALTER TABLE public.tool_broker_run
  RENAME CONSTRAINT tool_broker_run_ingress_environment_demo_v1_check
  TO tool_broker_run_ingress_environment_check;

ALTER TABLE public.tool_broker_run
  ADD CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.tool_broker_run
  VALIDATE CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check;
ALTER TABLE public.tool_broker_run
  DROP CONSTRAINT tool_broker_run_last_worker_environment_check;
ALTER TABLE public.tool_broker_run
  RENAME CONSTRAINT tool_broker_run_last_worker_environment_demo_v1_check
  TO tool_broker_run_last_worker_environment_check;

ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_ingress_environment_demo_v1_check
  CHECK (
    ingress_environment IS NULL
    OR ingress_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.workplanner_run
  VALIDATE CONSTRAINT workplanner_run_ingress_environment_demo_v1_check;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT workplanner_run_ingress_environment_check;
ALTER TABLE public.workplanner_run
  RENAME CONSTRAINT workplanner_run_ingress_environment_demo_v1_check
  TO workplanner_run_ingress_environment_check;

ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_worker_environment_demo_v1_check
  CHECK (
    last_worker_environment IS NULL
    OR last_worker_environment IN ('production', 'dev', 'demo')
  ) NOT VALID;
ALTER TABLE public.workplanner_run
  VALIDATE CONSTRAINT workplanner_run_worker_environment_demo_v1_check;
ALTER TABLE public.workplanner_run
  DROP CONSTRAINT workplanner_run_worker_environment_check;
ALTER TABLE public.workplanner_run
  RENAME CONSTRAINT workplanner_run_worker_environment_demo_v1_check
  TO workplanner_run_worker_environment_check;
