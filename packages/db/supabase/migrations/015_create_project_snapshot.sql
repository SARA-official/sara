-- Create project_snapshot table for version tracking
-- Per spec Chapter 3.1.2 - Memory & State (Snapshots & RAG)

CREATE TABLE project_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES project(id) ON DELETE CASCADE,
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
CREATE INDEX idx_project_snapshot_project_id ON project_snapshot(project_id);
CREATE INDEX idx_project_snapshot_version ON project_snapshot(version);
CREATE INDEX idx_project_snapshot_created_at ON project_snapshot(created_at DESC);
CREATE INDEX idx_project_snapshot_tenant_id ON project_snapshot(tenant_id);

-- Add comments for documentation
COMMENT ON TABLE project_snapshot IS 'Version tracking for project records, storing AI-generated summaries and state changes over time';
COMMENT ON COLUMN project_snapshot.project_id IS 'Reference to the project being snapshotted';
COMMENT ON COLUMN project_snapshot.version IS 'Version number for this project snapshot';
COMMENT ON COLUMN project_snapshot.summary IS 'AI-generated summary of project state at this point';
COMMENT ON COLUMN project_snapshot.next_action IS 'Primary AI recommendation for next project action';
COMMENT ON COLUMN project_snapshot.confidence IS 'AI confidence score (0-1) for the summary and recommendation';
COMMENT ON COLUMN project_snapshot.diff IS 'JSONB storing changes from previous snapshot';
COMMENT ON COLUMN project_snapshot.last_interaction_id IS 'Most recent interaction that informed this snapshot';
