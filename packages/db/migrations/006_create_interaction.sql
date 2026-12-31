-- Interaction table for tracking conversations and communications
CREATE TABLE IF NOT EXISTS interaction (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  person_id UUID REFERENCES person(id) ON DELETE SET NULL,
  project_id UUID REFERENCES project(id) ON DELETE SET NULL,
  external_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'chat', 'phone', 'video', 'sms', 'whatsapp', 'other')),
  channel_thread_key TEXT,
  timestamp_start TIMESTAMPTZ NOT NULL,
  timestamp_end TIMESTAMPTZ,
  subject TEXT,
  direction TEXT CHECK (direction IN ('inbound', 'outbound')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, external_id, channel)
);

CREATE INDEX idx_interaction_tenant ON interaction(tenant_id);
CREATE INDEX idx_interaction_person ON interaction(person_id);
CREATE INDEX idx_interaction_project ON interaction(project_id);
CREATE INDEX idx_interaction_timestamp_start ON interaction(timestamp_start DESC);
CREATE INDEX idx_interaction_channel_thread ON interaction(channel_thread_key);
CREATE INDEX idx_interaction_channel ON interaction(channel);
CREATE INDEX idx_interaction_status ON interaction(status);

CREATE TRIGGER update_interaction_updated_at BEFORE UPDATE ON interaction
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
