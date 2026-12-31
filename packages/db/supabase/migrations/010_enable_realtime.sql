-- Enable Realtime for core tables
-- This enables Supabase Realtime for WebSocket subscriptions

-- Set replica identity for tenant table
ALTER TABLE tenant REPLICA IDENTITY FULL;

-- Set replica identity for person table
ALTER TABLE person REPLICA IDENTITY FULL;

-- Set replica identity for company table
ALTER TABLE company REPLICA IDENTITY FULL;

-- Set replica identity for project table
ALTER TABLE project REPLICA IDENTITY FULL;

-- Set replica identity for interaction table
ALTER TABLE interaction REPLICA IDENTITY FULL;

-- Set replica identity for event table
ALTER TABLE event REPLICA IDENTITY FULL;

-- Set replica identity for interaction_participant table
ALTER TABLE interaction_participant REPLICA IDENTITY FULL;

-- Drop publication if exists (for idempotency)
DROP PUBLICATION IF EXISTS supabase_realtime;

-- Create publication for Supabase Realtime
CREATE PUBLICATION supabase_realtime;

-- Add tables to the publication
ALTER PUBLICATION supabase_realtime ADD TABLE tenant;
ALTER PUBLICATION supabase_realtime ADD TABLE person;
ALTER PUBLICATION supabase_realtime ADD TABLE company;
ALTER PUBLICATION supabase_realtime ADD TABLE project;
ALTER PUBLICATION supabase_realtime ADD TABLE interaction;
ALTER PUBLICATION supabase_realtime ADD TABLE event;
ALTER PUBLICATION supabase_realtime ADD TABLE interaction_participant;
