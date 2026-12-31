import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    alter table ai_knowledge_embedding
    add column if not exists embedding_tier text not null default 'primary'
    check (embedding_tier in ('primary', 'detail'))
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_embedding_tier_model
    on ai_knowledge_embedding (tenant_id, embedding_tier, embedding_provider, embedding_model, embedding_dim, is_current)
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`drop index if exists idx_ai_knowledge_embedding_tier_model`.execute(db)
  await sql`alter table ai_knowledge_embedding drop column if exists embedding_tier`.execute(db)
}
