import { readKnowledge } from './knowledgeRead'
import { resolveTenantConnection } from '../connection'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { OBJECT_WIKI_WORKSPACE_KEY } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import type { ObjectWikiStalenessProbe } from '../../services/semantic-memory/wiki/ObjectWikiStalenessProbe'

/**
 * The staleness count over `atomic_unit_head`.
 *
 * `workspace_key` is pinned to `OBJECT_WIKI_WORKSPACE_KEY`, the single supported workspace the
 * projection tables already constrain themselves to, and it is a PREDICATE rather than a comment:
 * every index on `atomic_unit_head` leads on `(tenant_id, workspace_key, ...)`, so without it the
 * planner has no second key column and falls back to a Seq Scan for any caller whose role does not
 * happen to inject one. As `sara_app` the RLS policy `sara_app_atomic_unit_select` injects it and
 * the plan is an Index Scan; as `postgres` -- the operator scripts, a migration probe -- nothing
 * injects anything. Stating it makes the query match its own shape for every caller.
 *
 * The count is bounded by LIMIT through a subquery: the page only ever discloses a count, and
 * counting past the disclosure budget buys nothing while a subject with tens of thousands of moved
 * heads would make the read pay for all of them.
 */
const OBJECT_WIKI_STALENESS_COUNT_BUDGET = 500

export class KyselyObjectWikiStalenessProbe implements ObjectWikiStalenessProbe {
  constructor(private readonly db: Kysely<Database>) {}

  async countUnitsNewerThan(input: {
    readonly tenantId: string
    readonly objectRefIds: readonly string[]
    readonly since: string
  }): Promise<number> {
    if (input.objectRefIds.length === 0) return 0
    const refs = [...new Set(input.objectRefIds)]
    const result = await sql<{ moved: string }>`
      SELECT count(*)::text AS moved
      FROM (
        SELECT 1
        ${readKnowledge('head').from}
        WHERE tenant_id = ${input.tenantId}::uuid
          AND workspace_key = ${OBJECT_WIKI_WORKSPACE_KEY}::uuid
          AND subject_object_ref_id = ANY(${sql`ARRAY[${sql.join(
            refs.map((ref) => sql`${ref}::uuid`)
          )}]`})
          AND updated_at > ${input.since}::timestamptz
        LIMIT ${OBJECT_WIKI_STALENESS_COUNT_BUDGET}
      ) AS moved_heads
    `.execute(this.db.isTransaction ? this.db : resolveTenantConnection(input.tenantId))
    return Number(result.rows[0]?.moved ?? 0)
  }
}
