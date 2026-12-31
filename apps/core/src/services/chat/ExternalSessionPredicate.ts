import { sql } from 'kysely'

/** Exclude turns owned by an external session while retaining unbound turns. */
export function excludeExternalAgentSession(turnAlias: string) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM agent_session AS external_session
    WHERE external_session.tenant_id = ${sql.ref(`${turnAlias}.tenant_id`)}
      AND external_session.id = ${sql.ref(`${turnAlias}.agent_session_id`)}
      AND external_session.session_type = 'external'
  )`
}
