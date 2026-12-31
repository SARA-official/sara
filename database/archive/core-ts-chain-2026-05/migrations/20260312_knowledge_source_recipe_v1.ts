import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('knowledge_source_recipe')
    .addColumn('id', 'uuid', (col) => col.primaryKey())
    .addColumn('tenant_id', 'uuid', (col) => col.notNull())
    .addColumn('user_id', 'uuid')
    .addColumn('entity_type', 'text', (col) => col.notNull())
    .addColumn('name', 'text', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('is_personal', 'boolean', (col) => col.notNull().defaultTo(true))
    .addColumn('is_active_default', 'boolean', (col) => col.notNull().defaultTo(false))
    .addColumn('source_groups_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('context_caps_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('item_overrides_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('rules_json', 'jsonb', (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .addColumn('notes', 'text')
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('archived_at', 'timestamptz')
    .execute()

  await db.schema
    .createIndex('idx_knowledge_source_recipe_tenant_entity_type')
    .on('knowledge_source_recipe')
    .columns(['tenant_id', 'entity_type'])
    .execute()

  await db.schema
    .createIndex('idx_knowledge_source_recipe_active_default')
    .on('knowledge_source_recipe')
    .columns(['tenant_id', 'entity_type', 'is_active_default'])
    .execute()

  await db.schema
    .createIndex('idx_knowledge_source_recipe_user')
    .on('knowledge_source_recipe')
    .columns(['tenant_id', 'user_id', 'entity_type'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex('idx_knowledge_source_recipe_user').ifExists().execute()
  await db.schema.dropIndex('idx_knowledge_source_recipe_active_default').ifExists().execute()
  await db.schema.dropIndex('idx_knowledge_source_recipe_tenant_entity_type').ifExists().execute()
  await db.schema.dropTable('knowledge_source_recipe').ifExists().execute()
}
