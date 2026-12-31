-- Create person table
CREATE TABLE IF NOT EXISTS person (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    gender TEXT CHECK (gender IN ('male', 'female', 'non-binary', 'other', 'unknown')),
    formality TEXT DEFAULT 'neutral' CHECK (formality IN ('formal', 'neutral', 'casual')),
    nickname TEXT,
    avatar_url TEXT,
    contacts JSONB DEFAULT '{}'::jsonb,
    notes TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Create indexes
CREATE INDEX idx_person_tenant_id ON person(tenant_id);
CREATE INDEX idx_person_name ON person(first_name, last_name);
CREATE INDEX idx_person_contacts ON person USING GIN (contacts);

-- Add RLS
ALTER TABLE person ENABLE ROW LEVEL SECURITY;

CREATE POLICY person_tenant_isolation ON person
    FOR ALL
    USING (tenant_id IN (SELECT id FROM tenant WHERE id = current_setting('app.tenant_id')::UUID));

-- Add trigger for updated_at
CREATE TRIGGER update_person_updated_at
    BEFORE UPDATE ON person
    FOR EACH ROW
    EXECUTE FUNCTION update_updated_at_column();
