import { sql } from 'kysely'

// The planner used the original namespace before development routing. Match both
// generations by provenance, never by title, assignment or a whole initiative.
export function taskCategoryPredicate(alias: 't' | 'task', category?: 'dev') {
  const origin = sql.ref(alias + '.origin_ref')
  return sql<boolean>`(${sql.ref(alias + '.origin_kind')} = 'other'
    AND ${origin} ~ '^(dev:commitment|zusage):[a-z0-9][a-z0-9-]*:.+') IS ${category === 'dev' ? sql`TRUE` : sql`NOT TRUE`}`
}
