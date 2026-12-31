SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Extend the existing mailbox send record with the minimum durable state needed by the
-- post-commit delivery consumer. The send path already owns content, correlation, idempotency,
-- tenant isolation, and delivery_state. This migration does not create a second mailbox or
-- change any business field.

DO $agent_coordination_message_delivery_owner_preflight$
DECLARE
  relation_oid OID;
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'agent coordination message delivery migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  relation_oid := to_regclass('public.agent_coordination_message');
  IF relation_oid IS NULL THEN
    RAISE EXCEPTION 'public.agent_coordination_message is missing'
      USING ERRCODE = '42P01';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
  INTO actual_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = relation_oid;

  IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'public.agent_coordination_message is owned by %, expected sara_migration_admin',
      actual_owner
      USING ERRCODE = '42501';
  END IF;
END
$agent_coordination_message_delivery_owner_preflight$;

-- PostgreSQL 17 installs both non-volatile defaults as missing-value metadata rather than
-- rewriting existing rows. Existing pending rows become immediately eligible at the migration
-- transaction timestamp; terminal transitions explicitly clear next_attempt_at.
ALTER TABLE public.agent_coordination_message
  ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at TIMESTAMPTZ NULL DEFAULT transaction_timestamp(),
  ADD COLUMN lease_owner TEXT NULL,
  ADD COLUMN lease_until TIMESTAMPTZ NULL,
  ADD COLUMN blocked_reason TEXT NULL,
  ADD CONSTRAINT agent_coordination_message_attempt_nonnegative_ck
    CHECK (attempt >= 0),
  ADD CONSTRAINT agent_coordination_message_lease_pair_ck
    CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  ADD CONSTRAINT agent_coordination_message_lease_owner_bounded_ck
    CHECK (lease_owner IS NULL OR char_length(btrim(lease_owner)) BETWEEN 1 AND 200),
  ADD CONSTRAINT agent_coordination_message_blocked_reason_bounded_ck
    CHECK (blocked_reason IS NULL OR char_length(btrim(blocked_reason)) BETWEEN 1 AND 2000),
  ADD CONSTRAINT agent_coordination_message_delivery_shape_ck
    CHECK (
      (
        delivery_state = 'pending'
        AND next_attempt_at IS NOT NULL
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        delivery_state = 'delivering'
        AND next_attempt_at IS NOT NULL
        AND lease_owner IS NOT NULL
        AND lease_until IS NOT NULL
        AND blocked_reason IS NULL
      )
      OR (
        delivery_state = 'delivered'
        AND next_attempt_at IS NULL
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND blocked_reason IS NULL
      )
      OR (
        delivery_state = 'delivery_blocked'
        AND next_attempt_at IS NULL
        AND lease_owner IS NULL
        AND lease_until IS NULL
        AND blocked_reason IS NOT NULL
      )
    );

-- Partial indexes bound recovery scans to actionable rows. Tenant leads both indexes because
-- sara_app always operates inside one server-owned tenant context.
CREATE INDEX agent_coordination_message_due_delivery_idx
  ON public.agent_coordination_message (tenant_id, next_attempt_at, created_at, id)
  WHERE delivery_state = 'pending' AND next_attempt_at IS NOT NULL;

CREATE INDEX agent_coordination_message_expired_delivery_lease_idx
  ON public.agent_coordination_message (tenant_id, lease_until, created_at, id)
  WHERE delivery_state = 'delivering' AND lease_until IS NOT NULL;
