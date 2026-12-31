import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { PreparedDeterministicProjectionRefreshService } from '../services/prepared-metadata'

interface Args {
  dryRun: boolean
  tenantId: string | null
  objectType: string | null
  limit: number | null
  forceRefresh: boolean
  refreshKey: string | null
  execute: boolean
  missingOnly: boolean
  sampleLimit: number
  verboseSql: boolean
}

function parseFlagMap(argv: string[]): Map<string, string> {
  const map = new Map<string, string>()

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue

    const raw = token.slice(2)
    const [key, inlineValue] = raw.split('=', 2)
    if (inlineValue !== undefined) {
      map.set(key, inlineValue)
      continue
    }

    const next = argv[index + 1]
    if (next && !next.startsWith('--')) {
      map.set(key, next)
      index += 1
    } else {
      map.set(key, 'true')
    }
  }

  return map
}

function readBoolean(map: Map<string, string>, names: string[], fallback: boolean): boolean {
  for (const name of names) {
    if (!map.has(name)) continue
    const value = String(map.get(name) || '')
      .trim()
      .toLowerCase()
    return value === 'true' || value === '1' || value === 'yes'
  }
  return fallback
}

function readNumber(
  map: Map<string, string>,
  names: string[],
  fallback: number | null
): number | null {
  for (const name of names) {
    const raw = map.get(name)
    if (!raw) continue
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function parseArgs(argv: string[]): Args {
  const map = parseFlagMap(argv)

  return {
    dryRun: readBoolean(map, ['dry-run', 'dryRun'], true),
    tenantId: map.get('tenant') || map.get('tenant-id') || map.get('tenantId') || null,
    objectType: map.get('object-type') || map.get('objectType') || null,
    limit: readNumber(map, ['limit'], null),
    forceRefresh: readBoolean(map, ['force-refresh', 'forceRefresh'], true),
    refreshKey: map.get('refresh-key') || map.get('refreshKey') || null,
    execute: readBoolean(map, ['execute'], false),
    missingOnly: readBoolean(map, ['missing-only', 'missingOnly'], true),
    sampleLimit: readNumber(map, ['sample-limit', 'sampleLimit'], 10) ?? 10,
    verboseSql: readBoolean(map, ['verbose-sql', 'verboseSql'], false),
  }
}

async function sampleProjections(db: ReturnType<typeof getDatabase>, args: Args) {
  const tenantClause = args.tenantId ? sql`AND ref.tenant_id = ${args.tenantId}::uuid` : sql``
  const objectClause = args.objectType ? sql`AND ref.object_type = ${args.objectType}` : sql``
  const sampleLimit = Math.max(1, Math.min(Math.trunc(args.sampleLimit), 25))
  const result = await sql<any>`
    SELECT
      ref.object_type,
      ref.object_id,
      projection.projection_payload->'deterministic_result' AS deterministic_result,
      projection.projection_payload->'answerability' AS answerability,
      projection.projection_payload->'source_policy' AS source_policy,
      projection.projection_payload->'blocking_unknowns' AS blocking_unknowns,
      projection.projection_payload->'recommended_next_tool_calls' AS recommended_next_tool_calls,
      meta.title,
      meta.urgency_level,
      meta.importance_level,
      meta.detail_required,
      meta.safe_to_answer_from_overview
    FROM object_ref ref
    JOIN prepared_object_projection projection
      ON projection.object_ref_id = ref.id
     AND projection.tenant_id = ref.tenant_id
     AND projection.projection_key = 'agent_context_v1'
     AND projection.status = 'active'
    LEFT JOIN prepared_object_metadata meta
      ON meta.object_ref_id = ref.id
     AND meta.tenant_id = ref.tenant_id
    WHERE ref.deleted_at IS NULL
      AND ref.object_type IN (
        'task',
        'note',
        'contact',
        'company',
        'initiative',
        'initiative_goal',
        'initiative_deliverable',
        'ai_proposal',
        'agent_todo',
        'calendar_event',
        'email_message',
        'email_thread',
        'asset'
      )
      ${tenantClause}
      ${objectClause}
    ORDER BY ref.object_type ASC, projection.updated_at DESC
    LIMIT ${sampleLimit}
  `.execute(db)

  return result.rows
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const originalLog = console.log
  if (!args.verboseSql) {
    console.log = () => {}
  }
  const db = getDatabase()
  const service = new PreparedDeterministicProjectionRefreshService(db)

  try {
    const result = await service.refresh({
      dryRun: args.dryRun,
      tenantId: args.tenantId,
      objectType: args.objectType,
      limit: args.limit,
      forceRefresh: args.forceRefresh,
      refreshKey: args.refreshKey,
      execute: args.execute,
      missingOnly: args.missingOnly,
      allowAllTenants: true,
    })
    const samples = args.dryRun ? [] : await sampleProjections(db, args)

    originalLog(
      JSON.stringify(
        {
          ...result,
          samples,
        },
        null,
        2
      )
    )
  } finally {
    await db.destroy()
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify(
      {
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      },
      null,
      2
    )
  )
  process.exitCode = 1
})
