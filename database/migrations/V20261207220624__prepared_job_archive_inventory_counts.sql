-- Cover the complete Processes inventory for archived prepared jobs.
-- The live statement still scanned the 2.1 GB archive heap and averaged about 293,000 blocks.
-- Match the existing hot-ledger index so both halves can aggregate the same columns from an index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_job_archive_inventory_counts
  ON public.prepared_job_archive (tenant_id, lane, job_version, status)
  INCLUDE (updated_at, created_at, attempt, lease_owner);
