-- Create person_relation table
-- This table stores person-to-person relationships for the social graph
CREATE TABLE IF NOT EXISTS person_relation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    person_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
    related_person_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('introduced_by', 'dislikes', 'collaborator', 'referred_by', 'gatekeeper_for')),
    weight FLOAT DEFAULT 0.5 CHECK (weight >= 0 AND weight <= 1),
    source_interaction_id UUID REFERENCES interaction(id) ON DELETE SET NULL,
    notes TEXT,
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT person_relation_no_self_reference CHECK (person_id != related_person_id)
);

-- Create indexes for efficient queries
CREATE INDEX idx_person_relation_person_id ON person_relation(person_id);
CREATE INDEX idx_person_relation_related_person_id ON person_relation(related_person_id);
CREATE INDEX idx_person_relation_type ON person_relation(type);
CREATE INDEX idx_person_relation_tenant_id ON person_relation(tenant_id);

-- Create unique constraint to prevent duplicate relationships of same type
CREATE UNIQUE INDEX idx_person_relation_unique
    ON person_relation(person_id, related_person_id, type);

-- Add RLS (Row Level Security)
ALTER TABLE person_relation ENABLE ROW LEVEL SECURITY;

CREATE POLICY person_relation_tenant_isolation
    ON person_relation
    FOR ALL
    USING (tenant_id = current_setting('app.tenant_id')::UUID);

-- Add trigger for updated_at
CREATE TRIGGER update_person_relation_updated_at
    BEFORE UPDATE ON person_relation
    FOR EACH ROW
    EXECUTE FUNCTION update_updated_at_column();

-- Add comment for documentation
COMMENT ON TABLE person_relation IS 'Stores person-to-person relationships for the social graph (referrals, dislikes, collaborations, etc.)';
COMMENT ON COLUMN person_relation.type IS 'Relationship type: introduced_by, dislikes, collaborator, referred_by, gatekeeper_for';
COMMENT ON COLUMN person_relation.weight IS 'Confidence or strength score from 0 to 1';
COMMENT ON COLUMN person_relation.source_interaction_id IS 'Evidence for this relationship (interaction where it was discovered)';
