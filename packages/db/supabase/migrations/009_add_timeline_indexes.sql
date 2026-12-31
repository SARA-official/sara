-- Additional timeline indexes for optimized time-range queries
-- These indexes support common patterns like:
-- - "Show me all interactions for this tenant between date X and Y"
-- - "Get events for this tenant in the upcoming week"
-- - "Timeline view of interactions and events for a project"

-- Composite index for tenant-scoped timeline queries on interactions
-- Supports: WHERE tenant_id = ? AND timestamp_start BETWEEN ? AND ?
CREATE INDEX IF NOT EXISTS idx_interaction_tenant_timestamp
  ON interaction(tenant_id, timestamp_start DESC);

-- Composite index for project-scoped timeline queries
-- Supports: WHERE project_id = ? AND timestamp_start BETWEEN ? AND ?
CREATE INDEX IF NOT EXISTS idx_interaction_project_timestamp
  ON interaction(project_id, timestamp_start DESC)
  WHERE project_id IS NOT NULL;

-- Composite index for person-specific timeline queries
-- Supports: WHERE person_id = ? AND timestamp_start BETWEEN ? AND ?
CREATE INDEX IF NOT EXISTS idx_interaction_person_timestamp
  ON interaction(person_id, timestamp_start DESC)
  WHERE person_id IS NOT NULL;

-- Composite index for active tenant interactions in time range
-- Supports: WHERE tenant_id = ? AND status = ? AND timestamp_start BETWEEN ? AND ?
CREATE INDEX IF NOT EXISTS idx_interaction_tenant_status_timestamp
  ON interaction(tenant_id, status, timestamp_start DESC);

-- Partial index for upcoming events (events that haven't ended yet)
-- Note: Removed WHERE clause with NOW() as it's not IMMUTABLE
-- Supports: WHERE tenant_id = ? ORDER BY start_at DESC
CREATE INDEX IF NOT EXISTS idx_event_upcoming
  ON event(tenant_id, start_at DESC);

-- Composite index for event timeline queries with project context
-- Supports: Finding events related to interactions for a project
CREATE INDEX IF NOT EXISTS idx_event_interaction_tenant_time
  ON event(tenant_id, start_at DESC)
  WHERE interaction_id IS NOT NULL;

-- Index for time-range queries covering both start and end times
-- Supports: WHERE start_at <= ? AND end_at >= ? (overlap queries)
CREATE INDEX IF NOT EXISTS idx_event_time_range
  ON event(tenant_id, start_at, end_at);

-- Add comments for documentation
COMMENT ON INDEX idx_interaction_tenant_timestamp IS 'Composite index for tenant timeline queries';
COMMENT ON INDEX idx_interaction_project_timestamp IS 'Composite index for project-specific timeline queries';
COMMENT ON INDEX idx_interaction_person_timestamp IS 'Composite index for person-specific timeline queries';
COMMENT ON INDEX idx_interaction_tenant_status_timestamp IS 'Composite index for filtered tenant timeline queries';
COMMENT ON INDEX idx_event_upcoming IS 'Partial index for upcoming events only';
COMMENT ON INDEX idx_event_interaction_tenant_time IS 'Index for events linked to interactions';
COMMENT ON INDEX idx_event_time_range IS 'Index for time-overlap queries';
