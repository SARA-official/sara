import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await sql`drop index if exists idx_ai_knowledge_embedding_ivfflat`.execute(db)

  await sql`
    alter table ai_knowledge_embedding
    alter column embedding type vector
    using embedding::vector
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    alter table ai_knowledge_embedding
    alter column embedding type vector(1536)
    using embedding::vector(1536)
  `.execute(db)

  await sql`
    create index if not exists idx_ai_knowledge_embedding_ivfflat
    on ai_knowledge_embedding
    using ivfflat (embedding vector_cosine_ops)
  `.execute(db)
}
