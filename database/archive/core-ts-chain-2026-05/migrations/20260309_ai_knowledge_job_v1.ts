import { type Kysely, sql } from 'kysely'
import type { Database } from '../config/database'

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('ai_knowledge_job')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn('tenant_id', 'uuid', (col) => col.notNull())
    .addColumn('user_id', 'uuid')
    .addColumn('job_type', 'text', (col) => col.notNull())
    .addColumn('entity_type', 'text')
    .addColumn('entity_id', 'text')
    .addColumn('status', 'text', (col) => col.notNull().defaultTo('pending'))
    .addColumn('progress_percentage', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('processed_items', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('total_items', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('error_message', 'text')
    .addColumn('metadata_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('started_at', 'timestamptz')
    .addColumn('finished_at', 'timestamptz')
    .execute()

  await db.schema
    .createIndex('idx_ai_knowledge_job_tenant_created')
    .ifNotExists()
    .on('ai_knowledge_job')
    .columns(['tenant_id', 'created_at'])
    .execute()

  await db.schema
    .createIndex('idx_ai_knowledge_job_entity')
    .ifNotExists()
    .on('ai_knowledge_job')
    .columns(['tenant_id', 'entity_type', 'entity_id'])
    .execute()

  await db.schema
    .createIndex('idx_ai_knowledge_job_status')
    .ifNotExists()
    .on('ai_knowledge_job')
    .columns(['tenant_id', 'status'])
    .execute()
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropIndex('idx_ai_knowledge_job_status').ifExists().execute()
  await db.schema.dropIndex('idx_ai_knowledge_job_entity').ifExists().execute()
  await db.schema.dropIndex('idx_ai_knowledge_job_tenant_created').ifExists().execute()
  await db.schema.dropTable('ai_knowledge_job').ifExists().execute()
}
