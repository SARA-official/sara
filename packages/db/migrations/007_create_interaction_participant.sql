-- Interaction participant junction table for multi-person interactions
CREATE TABLE IF NOT EXISTS interaction_participant (
  interaction_id UUID NOT NULL REFERENCES interaction(id) ON DELETE CASCADE,
  person_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
  role TEXT DEFAULT 'participant' CHECK (role IN ('organizer', 'moderator', 'participant', 'observer')),
  joined_at TIMESTAMPTZ,
  left_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (interaction_id, person_id)
);

CREATE INDEX idx_interaction_participant_interaction ON interaction_participant(interaction_id);
CREATE INDEX idx_interaction_participant_person ON interaction_participant(person_id);
CREATE INDEX idx_interaction_participant_role ON interaction_participant(role);

-- Add comment
COMMENT ON TABLE interaction_participant IS 'Junction table for many-to-many relationship between interactions and people';
COMMENT ON COLUMN interaction_participant.role IS 'Role of the person in the interaction: organizer, moderator, participant, observer';
