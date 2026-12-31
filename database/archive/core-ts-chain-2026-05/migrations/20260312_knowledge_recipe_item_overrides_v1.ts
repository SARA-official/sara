import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('knowledge_recipe')
    .addColumn('item_overrides_json', 'jsonb', (col) => col.defaultTo(sql`'{}'::jsonb`))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('knowledge_recipe').dropColumn('item_overrides_json').execute()
}
