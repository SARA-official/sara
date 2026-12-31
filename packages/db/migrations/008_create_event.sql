-- Event table for calendar events and meetings
CREATE TABLE IF NOT EXISTS event (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  name TEXT NOT NULL,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ,
  interaction_id UUID REFERENCES interaction(id) ON DELETE SET NULL,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for common queries
CREATE INDEX idx_event_start_at ON event(start_at);
CREATE INDEX idx_event_tenant_start ON event(tenant_id, start_at DESC);
CREATE INDEX idx_event_interaction ON event(interaction_id) WHERE interaction_id IS NOT NULL;

-- Add comments
COMMENT ON TABLE event IS 'Calendar events and meetings, optionally linked to interactions that document outcomes';
COMMENT ON COLUMN event.name IS 'Event name or title';
COMMENT ON COLUMN event.start_at IS 'Event start time';
COMMENT ON COLUMN event.end_at IS 'Event end time (nullable for all-day events)';
COMMENT ON COLUMN event.interaction_id IS 'Optional link to interaction documenting event outcome';
COMMENT ON COLUMN event.tenant_id IS 'Tenant for multi-tenancy isolation';
