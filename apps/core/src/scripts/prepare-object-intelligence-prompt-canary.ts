import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { env } from '../config/env'

const PROMPT_RECIPE_KEYS = ['light_llm.object_prepare_v1', 'agentic.deep_object_review_v1'] as const

const OBJECT_TYPES = [
  'task',
  'note',
  'calendar_event',
  'email_message',
  'email_thread',
  'asset',
] as const

interface Args {
  tenantId: string | null
  objectType: string | null
  sampleLimit: number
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

function readNumber(map: Map<string, string>, names: string[], fallback: number): number {
  for (const name of names) {
    const raw = map.get(name)
    if (!raw) continue
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function parseArgs(argv: string[]): Args {
  const map = parseFlagMap(argv)

  if (map.has('execute') || map.has('run') || map.has('enable')) {
    throw new Error(
      'This script is preparation-only. It refuses --execute/--run/--enable and never calls models, enqueues jobs, or mutates DB state.'
    )
  }

  const objectType = map.get('object-type') || map.get('objectType') || null
  if (objectType && !OBJECT_TYPES.includes(objectType as (typeof OBJECT_TYPES)[number])) {
    throw new Error(`Unsupported object type for canary prep: ${objectType}`)
  }

  return {
    tenantId: map.get('tenant') || map.get('tenant-id') || map.get('tenantId') || null,
    objectType,
    sampleLimit: Math.max(1, Math.min(Math.trunc(readNumber(map, ['sample-limit'], 10)), 50)),
  }
}

async function readRecipes(db: Kysely<Database>) {
  const result = await sql<{
    recipe_key: string
    prompt_layer: string
    default_enabled: boolean
    feature_flag: string | null
    model_profile_key: string | null
    version: number
    is_active: boolean
    config: Record<string, unknown>
  }>`
    SELECT
      recipe_key,
      prompt_layer,
      default_enabled,
      feature_flag,
      model_profile_key,
      version,
      is_active,
      config
    FROM object_enrichment_recipe
    WHERE recipe_key IN ('light_llm.object_prepare_v1', 'agentic.deep_object_review_v1')
    ORDER BY recipe_key ASC
  `.execute(db)

  return result.rows
}

async function readRuntimeRevisionSummary(db: Kysely<Database>, tenantId: string | null) {
  if (!tenantId) {
    return {
      tenant_required_for_prompt_revision_detail: true,
      rows: [],
    }
  }

  const result = await sql<{
    runtime_key: string
    status: string
    revisions: string
    latest_version: number
  }>`
    SELECT
      runtime_key,
      status,
      count(*)::text AS revisions,
      max(version)::int AS latest_version
    FROM prepared_metadata_prompt_revision
    WHERE tenant_id = ${tenantId}::uuid
    GROUP BY runtime_key, status
    ORDER BY runtime_key ASC, status ASC
  `.execute(db)

  return {
    tenant_required_for_prompt_revision_detail: false,
    rows: result.rows.map((row) => ({
      ...row,
      revisions: Number(row.revisions),
    })),
  }
}

async function readJobStatusSummary(db: Kysely<Database>, args: Args) {
  // Without --tenant, the report covers all tenants visible on the maintenance connection.
  const tenantClause = args.tenantId ? sql`AND ref.tenant_id = ${args.tenantId}::uuid` : sql``
  const objectTypeClause = args.objectType ? sql`AND ref.object_type = ${args.objectType}` : sql``

  const result = await sql<{
    recipe_key: string
    prompt_layer: string
    object_type: string
    status: string
    skip_reason: string | null
    count: string
  }>`
    SELECT
      recipe.recipe_key,
      recipe.prompt_layer,
      ref.object_type,
      job.status,
      job.skip_reason,
      count(*)::text AS count
    FROM object_enrichment_job job
    JOIN object_enrichment_recipe recipe ON recipe.id = job.recipe_id
    JOIN object_ref ref ON ref.id = job.object_ref_id
    WHERE recipe.recipe_key IN ('light_llm.object_prepare_v1', 'agentic.deep_object_review_v1')
      AND ref.deleted_at IS NULL
      ${tenantClause}
      ${objectTypeClause}
    GROUP BY recipe.recipe_key, recipe.prompt_layer, ref.object_type, job.status, job.skip_reason
    ORDER BY recipe.recipe_key ASC, ref.object_type ASC, job.status ASC, job.skip_reason ASC
  `.execute(db)

  return result.rows.map((row) => ({ ...row, count: Number(row.count) }))
}

async function readCandidateSummary(db: Kysely<Database>, args: Args) {
  // Without --tenant, the report covers all tenants visible on the maintenance connection.
  const tenantClause = args.tenantId ? sql`AND ref.tenant_id = ${args.tenantId}::uuid` : sql``
  const objectTypeClause = args.objectType ? sql`AND ref.object_type = ${args.objectType}` : sql``

  const result = await sql<{
    object_type: string
    refs: string
    metadata_rows: string
    full_enrichment_eligible: string
    detail_required: string
    unsafe_from_overview: string
    skipped_agentic_jobs: string
    pending_agentic_jobs: string
  }>`
    SELECT
      ref.object_type,
      count(DISTINCT ref.id)::text AS refs,
      count(DISTINCT meta.id)::text AS metadata_rows,
      count(DISTINCT ref.id) FILTER (WHERE meta.full_enrichment_eligible IS TRUE)::text AS full_enrichment_eligible,
      count(DISTINCT ref.id) FILTER (WHERE meta.detail_required IS TRUE)::text AS detail_required,
      count(DISTINCT ref.id) FILTER (WHERE meta.safe_to_answer_from_overview IS FALSE)::text AS unsafe_from_overview,
      count(DISTINCT ref.id) FILTER (WHERE agentic_job.status = 'skipped')::text AS skipped_agentic_jobs,
      count(DISTINCT ref.id) FILTER (WHERE agentic_job.status = 'pending')::text AS pending_agentic_jobs
    FROM object_ref ref
    LEFT JOIN prepared_object_metadata meta ON meta.object_ref_id = ref.id
    LEFT JOIN LATERAL (
      SELECT job.status
      FROM object_enrichment_job job
      JOIN object_enrichment_recipe recipe ON recipe.id = job.recipe_id
      WHERE job.object_ref_id = ref.id
        AND recipe.recipe_key = 'agentic.deep_object_review_v1'
      ORDER BY job.created_at DESC
      LIMIT 1
    ) agentic_job ON true
    WHERE ref.deleted_at IS NULL
      AND ref.object_type IN ('task','note','calendar_event','email_message','email_thread','asset')
      ${tenantClause}
      ${objectTypeClause}
    GROUP BY ref.object_type
    ORDER BY ref.object_type ASC
  `.execute(db)

  return result.rows.map((row) => ({
    object_type: row.object_type,
    refs: Number(row.refs),
    metadata_rows: Number(row.metadata_rows),
    full_enrichment_eligible: Number(row.full_enrichment_eligible),
    detail_required: Number(row.detail_required),
    unsafe_from_overview: Number(row.unsafe_from_overview),
    skipped_agentic_jobs: Number(row.skipped_agentic_jobs),
    pending_agentic_jobs: Number(row.pending_agentic_jobs),
  }))
}

async function readCandidateSamples(db: Kysely<Database>, args: Args) {
  const tenantClause = args.tenantId ? sql`AND ref.tenant_id = ${args.tenantId}::uuid` : sql``
  const objectTypeClause = args.objectType ? sql`AND ref.object_type = ${args.objectType}` : sql``

  const result = await sql<{
    tenant_id: string
    object_ref_id: string
    object_type: string
    object_id: string
    title: string | null
    enrichment_level: string | null
    processing_status: string | null
    full_enrichment_eligible: boolean | null
    detail_required: boolean | null
    safe_to_answer_from_overview: boolean | null
    latest_agentic_status: string | null
    latest_agentic_skip_reason: string | null
  }>`
    SELECT
      ref.tenant_id::text AS tenant_id,
      ref.id::text AS object_ref_id,
      ref.object_type,
      ref.object_id::text AS object_id,
      meta.title,
      meta.enrichment_level,
      meta.processing_status,
      meta.full_enrichment_eligible,
      meta.detail_required,
      meta.safe_to_answer_from_overview,
      agentic_job.status AS latest_agentic_status,
      agentic_job.skip_reason AS latest_agentic_skip_reason
    FROM object_ref ref
    LEFT JOIN prepared_object_metadata meta ON meta.object_ref_id = ref.id
    LEFT JOIN LATERAL (
      SELECT job.status, job.skip_reason, job.created_at
      FROM object_enrichment_job job
      JOIN object_enrichment_recipe recipe ON recipe.id = job.recipe_id
      WHERE job.object_ref_id = ref.id
        AND recipe.recipe_key = 'agentic.deep_object_review_v1'
      ORDER BY job.created_at DESC
      LIMIT 1
    ) agentic_job ON true
    WHERE ref.deleted_at IS NULL
      AND ref.object_type IN ('task','note','calendar_event','email_message','email_thread','asset')
      AND (
        meta.full_enrichment_eligible IS TRUE
        OR meta.detail_required IS TRUE
        OR meta.safe_to_answer_from_overview IS FALSE
        OR agentic_job.status = 'skipped'
      )
      ${tenantClause}
      ${objectTypeClause}
    ORDER BY
      CASE WHEN agentic_job.status = 'skipped' THEN 0 ELSE 1 END,
      ref.object_type ASC,
      ref.updated_at DESC
    LIMIT ${args.sampleLimit}
  `.execute(db)

  return result.rows
}

function buildPreparedCommands(args: Args) {
  const tenant = args.tenantId ? `TENANT_ID=${args.tenantId}` : 'TENANT_ID=<tenant_uuid>'
  return [
    {
      name: 'seed_prompt_defaults_from_authenticated_admin',
      command:
        'Open Object AI Workbench / Prompt Runtimes once as tenant admin, or call the existing admin prompt-defaults endpoint.',
      note: 'Creates draft Prompt 1 and Prompt 2 revisions plus fixtures. This is a DB write and should be done only when approved.',
    },
    {
      name: 'prompt_1_real_fixture_eval',
      command: `RUN_REAL_FIXTURE_EVAL=true ${tenant} USER_ID=<admin_user_uuid> pnpm -C apps/core prepared-metadata:eval-prompt1-real-fixtures`,
      note: 'Fixture-only LLM eval. It does not enrich production objects, but it does call the model and write eval rows.',
    },
    {
      name: 'future_live_canary_preflight',
      command: `pnpm -C apps/core object-intelligence:prompt-canary-plan --tenant-id ${args.tenantId ?? '<tenant_uuid>'} --sample-limit 25`,
      note: 'Preparation-only DB read. Safe to run before requesting explicit approval for live Prompt 1/2 execution.',
    },
  ]
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const db = getDatabase()

  try {
    const [recipes, runtimeRevisions, jobStatuses, candidateSummary, candidateSamples] =
      await Promise.all([
        readRecipes(db),
        readRuntimeRevisionSummary(db, args.tenantId),
        readJobStatusSummary(db, args),
        readCandidateSummary(db, args),
        readCandidateSamples(db, args),
      ])

    const plan = {
      generated_at: new Date().toISOString(),
      mode: 'prepare_only',
      scope: {
        tenant_id: args.tenantId,
        object_type: args.objectType,
        sample_limit: args.sampleLimit,
        object_types_considered: args.objectType ? [args.objectType] : OBJECT_TYPES,
        prompt_recipes_considered: PROMPT_RECIPE_KEYS,
      },
      execution_guards: {
        db_writes: false,
        model_calls: false,
        jobs_enqueued: false,
        jobs_executed: false,
        feature_flags_changed: false,
        refused_flags: ['--execute', '--run', '--enable'],
      },
      current_flags: {
        PREPARED_OBJECTS_LIGHT_LLM_ENABLED: env.PREPARED_OBJECTS_LIGHT_LLM_ENABLED,
        PREPARED_OBJECTS_AGENTIC_ENABLED: env.PREPARED_OBJECTS_AGENTIC_ENABLED,
        AI_MODEL_GATEWAY_ENABLED: env.AI_MODEL_GATEWAY_ENABLED,
        AI_TOOL_ADAPTER_CANONICAL_AGENT_ENABLED: env.AI_TOOL_ADAPTER_CANONICAL_AGENT_ENABLED,
      },
      live_execution_blockers: [
        'PreparedObjectMetadataService.executeJob still marks light_llm and agentic jobs skipped with *_not_implemented_v1.',
        'Prompt 2 live canary must be explicitly approved before enabling PREPARED_OBJECTS_AGENTIC_ENABLED or processing pending agentic jobs.',
        'Prompt 1 real fixture eval is available, but it is fixture-only and requires RUN_REAL_FIXTURE_EVAL=true.',
      ],
      recipes,
      runtime_revisions: runtimeRevisions,
      prompt_job_statuses: jobStatuses,
      canary_candidate_summary: candidateSummary,
      canary_candidate_samples: candidateSamples,
      prepared_commands: buildPreparedCommands(args),
      next_approval_needed:
        'Approve fixture-only Prompt 1 real eval first; approve a separate guarded live Prompt 2 executor/canary before any production object enrichment.',
    }

    console.log(JSON.stringify(plan, null, 2))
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
