-- Every chat start counts the open jobs of its subject. Through idx_prepared_job_object that read walked every
-- job the subject ever had and dropped all of them by status (Demo: 889 read, 889 dropped, 6.5 s on a loaded
-- host). This index holds only the rows the count can return.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_job_object_open
  ON public.prepared_job (tenant_id, object_ref_id)
  WHERE status IN ('pending', 'running', 'retry_scheduled')
     OR (job_version = 'knowledge-door.representation-delivery.v1' AND status = 'permanent_error');
