import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS participant_graph_edge (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
      node_a_type TEXT NOT NULL,
      node_a_id TEXT NOT NULL,
      node_b_type TEXT NOT NULL,
      node_b_id TEXT NOT NULL,
      first_interaction_at TIMESTAMPTZ NOT NULL,
      last_interaction_at TIMESTAMPTZ NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      thread_count INTEGER NOT NULL DEFAULT 0,
      directionality_ratio NUMERIC(8,4) NULL,
      avg_response_time NUMERIC(12,2) NULL,
      relationship_strength_score NUMERIC(8,2) NULL,
      last_topic_vector_ref TEXT NULL,
      dominant_hat UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, node_a_type, node_a_id, node_b_type, node_b_id)
    );
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_participant_graph_edge_tenant_last_interaction
      ON participant_graph_edge (tenant_id, last_interaction_at DESC);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_participant_graph_edge_tenant_node_a
      ON participant_graph_edge (tenant_id, node_a_type, node_a_id);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_participant_graph_edge_tenant_node_b
      ON participant_graph_edge (tenant_id, node_b_type, node_b_id);
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_participant_graph_edge_tenant_node_b;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_participant_graph_edge_tenant_node_a;`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_participant_graph_edge_tenant_last_interaction;`.execute(db)
  await sql`DROP TABLE IF EXISTS participant_graph_edge;`.execute(db)
}
