import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database, type UserPreferencesTable } from '../config/database'

type WritablePreferences = Record<string, unknown> & { additional_preferences: Record<string, unknown> }
type PreferencesDatabase = { user_preferences: UserPreferencesTable & Record<string, unknown> }

/** Generic preference creation must never accept the Core-owned onboarding subtree. */
export function userWritableAdditionalPreferences(preferences: Record<string, unknown>) {
  const { onboarding: _protected, ...writable } = preferences
  return writable
}

/** Merge only caller-owned preferences into the current row, including when another writer changed it. */
export function mergeUserWritableAdditionalPreferences(preferences: Record<string, unknown>) {
  const writable = userWritableAdditionalPreferences(preferences)
  return sql<Record<string, unknown>>`coalesce(nullif(additional_preferences, 'null'::jsonb), '{}'::jsonb)
    || ${JSON.stringify(writable)}::jsonb`
}

export async function saveUserWritablePreferences(
  userId: string, payload: WritablePreferences, defaults: Record<string, unknown>,
) {
  const db = getDatabase() as unknown as Kysely<PreferencesDatabase>
  const { additional_preferences, ...columns } = payload
  const update = () => db.updateTable('user_preferences').set({
    ...columns, additional_preferences: mergeUserWritableAdditionalPreferences(additional_preferences),
  }).where('user_id', '=', userId).returningAll().executeTakeFirst()
  return await update() ?? await db.insertInto('user_preferences').values({
    ...defaults, ...columns, user_id: userId,
    ui_locale: typeof columns.ui_locale === 'string' ? columns.ui_locale : 'en',
    additional_preferences: userWritableAdditionalPreferences(additional_preferences),
  }).onConflict(conflict => conflict.column('user_id').doNothing()).returningAll().executeTakeFirst()
    ?? await update()
}

/** A JSONB sibling writer must process the current value while holding the row lock. */
export async function writePreferenceSibling<T>(
  db: Kysely<Database>, userId: string, name: string,
  derive: (current: unknown) => { changed: boolean; value: T | null },
): Promise<T | null> {
  return db.transaction().execute(async trx => {
    const row = await trx.selectFrom('user_preferences').select('additional_preferences')
      .where('user_id', '=', userId).forUpdate().executeTakeFirstOrThrow()
    const { changed, value } = derive(row.additional_preferences?.[name])
    if (changed) {
      const current = sql`coalesce(nullif(additional_preferences, 'null'::jsonb), '{}'::jsonb)`
      const next = value === null
        ? sql<Record<string, unknown>>`${current} - ${name}::text`
        : sql<Record<string, unknown>>`${current} || jsonb_build_object(${name}::text, ${JSON.stringify(value)}::jsonb)`
      await trx.updateTable('user_preferences').set({ additional_preferences: next, updated_at: new Date() })
        .where('user_id', '=', userId).executeTakeFirstOrThrow()
    }
    return value
  })
}
