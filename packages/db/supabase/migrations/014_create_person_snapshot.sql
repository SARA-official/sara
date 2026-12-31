-- Create person_snapshot table for version tracking
-- Per spec Chapter 3.1.2 - Memory & State (Snapshots & RAG)

CREATE TABLE person_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES person(id) ON DELETE CASCADE,
  project_id uuid REFERENCES project(id) ON DELETE SET NULL,
  source_event_id uuid REFERENCES event(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1,
  summary text,
  next_action text,
  confidence numeric CHECK (confidence >= 0 AND confidence <= 1),
  diff jsonb DEFAULT '{}',
  last_interaction_id uuid REFERENCES interaction(id) ON DELETE SET NULL,
  tenant_id uuid NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Create indexes for snapshot queries
CREATE INDEX idx_person_snapshot_person_id ON person_snapshot(person_id);
CREATE INDEX idx_person_snapshot_project_id ON person_snapshot(project_id);
CREATE INDEX idx_person_snapshot_version ON person_snapshot(version);
CREATE INDEX idx_person_snapshot_created_at ON person_snapshot(created_at DESC);
CREATE INDEX idx_person_snapshot_tenant_id ON person_snapshot(tenant_id);

-- Add comments for documentation
COMMENT ON TABLE person_snapshot IS 'Version tracking for person records, storing AI-generated summaries and state changes over time';
COMMENT ON COLUMN person_snapshot.person_id IS 'Reference to the person being snapshotted';
COMMENT ON COLUMN person_snapshot.project_id IS 'Optional project context for the snapshot';
COMMENT ON COLUMN person_snapshot.source_event_id IS 'Event that triggered this snapshot creation';
COMMENT ON COLUMN person_snapshot.version IS 'Version number for this person snapshot';
COMMENT ON COLUMN person_snapshot.summary IS 'AI-generated summary of person state at this point';
COMMENT ON COLUMN person_snapshot.next_action IS 'Primary AI recommendation for next interaction';
COMMENT ON COLUMN person_snapshot.confidence IS 'AI confidence score (0-1) for the summary and recommendation';
COMMENT ON COLUMN person_snapshot.diff IS 'JSONB storing changes from previous snapshot';
COMMENT ON COLUMN person_snapshot.last_interaction_id IS 'Most recent interaction that informed this snapshot';
