SET LOCAL lock_timeout = '5s';

-- Group committed writer contributions in the same RLS-scoped snapshot as the base.
CREATE OR REPLACE VIEW public.board_query_epoch_current WITH (security_invoker = true) AS
SELECT
  base.tenant_id,
  (base.epoch + COALESCE(totals.writer_epoch, 0))::bigint AS epoch
FROM public.board_query_epoch AS base
LEFT JOIN (
  SELECT writer.tenant_id, sum(writer.epoch) AS writer_epoch
  FROM public.board_query_epoch_writer_counter AS writer
  GROUP BY writer.tenant_id
) AS totals ON totals.tenant_id = base.tenant_id;
