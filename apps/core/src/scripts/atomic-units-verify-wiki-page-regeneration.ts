import { readKnowledge } from '../db/repositories/knowledgeRead'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import {
  computeObjectWikiHeadKeyHash,
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  OBJECT_WIKI_WORKLOAD_KEY,
  OBJECT_WIKI_WORKSPACE_KEY,
} from '../services/semantic-memory/wiki/ObjectWikiProjectionContracts'

/**
 * Live verification for the object wiki page writer: report mode shows the
 * stored projection state for a subject plus the latest `semantic_memory.wiki_projection`
 * provider attempts (tokens, latency) without any provider call; `--live` calls the REAL
 * projection service with force (`regenerate`), which bypasses the fingerprint hit and the
 * debounce, then asserts the page came back `generation.state === 'current'` (the
 * Assistenz-Formulierung, not the deterministic fallback). Exit code 1 when the assertion fails,
 * so it can gate a deploy. Each `--live` run costs one flash call in the given tenant.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/atomic-units-verify-wiki-page-regeneration.ts \
 *     --tenant-id <uuid> --user-id <uuid> --object-id <uuid> \
 *     [--object-type contact|initiative] [--language de|en] [--live]
 */
dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1]?.trim() ?? null) : null
}

function requiredUuid(name: string): string {
  const value = option(name)
  if (!value || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error(`${name} must be a UUID (got ${JSON.stringify(value)})`)
  }
  return value
}

async function printStoredState(
  db: Kysely<Database>,
  input: { tenantId: string; objectType: string; objectId: string; language: 'de' | 'en' }
): Promise<void> {
  const ref = await sql<{ id: string }>`
    SELECT id::text AS id FROM public.object_ref
    WHERE tenant_id = ${input.tenantId}::uuid
      AND object_type = ${input.objectType}
      AND object_id = ${input.objectId}::uuid
      AND deleted_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `.execute(db)
  const objectRefId = ref.rows[0]?.id
  if (!objectRefId) {
    process.stdout.write('stored: subject has no object_ref row\n')
    return
  }
  const headKeyHash = computeObjectWikiHeadKeyHash({
    tenantId: input.tenantId,
    workspaceKey: OBJECT_WIKI_WORKSPACE_KEY,
    objectRefId,
    language: input.language,
  })
  const stored = await sql<{
    id: string
    created_at: Date
    model_name: string | null
    generation_state: string | null
    fingerprint: string | null
    units: number
    renderer_version: string
    ciphertext_bytes: number
  }>`
    SELECT p.id::text AS id, p.created_at, p.model_name,
           p.staleness_json ->> 'generation_state' AS generation_state,
           p.staleness_json ->> 'fingerprint' AS fingerprint,
           p.renderer_version,
           octet_length(p.content_ciphertext)::int AS ciphertext_bytes,
           (SELECT count(*)::int ${readKnowledge('projection').from} pu
             WHERE pu.tenant_id = p.tenant_id AND pu.projection_id = p.id) AS units
    FROM public.object_projection_head h
    JOIN public.object_projection p
      ON p.tenant_id = h.tenant_id AND p.id = h.current_projection_id
    WHERE h.tenant_id = ${input.tenantId}::uuid AND h.head_key_hash = decode(${headKeyHash}, 'hex')
  `.execute(db)
  const row = stored.rows[0]
  process.stdout.write(
    row
      ? `stored: projection=${row.id} created_at=${row.created_at.toISOString()} ` +
          `model=${row.model_name ?? 'null'} generation_state=${row.generation_state} ` +
          `units=${row.units} renderer_version=${row.renderer_version} ` +
          `ciphertext_bytes=${row.ciphertext_bytes} fingerprint=${row.fingerprint?.slice(0, 16)}...\n`
      : 'stored: no current projection for this subject/language\n'
  )
}

async function printProviderAttempts(db: Kysely<Database>, tenantId: string): Promise<void> {
  const attempts = await sql<{
    id: string
    started_at: Date
    resolved_model: string | null
    terminal_status: string | null
    latency_ms: number | null
    input_tokens: number | null
    output_tokens: number | null
    reasoning_tokens: number | null
  }>`
    SELECT a.id::text AS id, a.started_at, a.resolved_model, o.terminal_status, o.latency_ms,
           o.input_tokens, o.output_tokens, o.reasoning_tokens
    FROM public.ai_provider_attempt a
    LEFT JOIN public.ai_provider_attempt_outcome o ON o.attempt_id = a.id
    WHERE a.tenant_id = ${tenantId}::uuid AND a.workload = ${OBJECT_WIKI_WORKLOAD_KEY}
    ORDER BY a.started_at DESC LIMIT 5
  `.execute(db)
  for (const row of attempts.rows) {
    process.stdout.write(
      `attempt: ${row.id} started=${row.started_at.toISOString()} model=${row.resolved_model} ` +
        `status=${row.terminal_status} latency_ms=${row.latency_ms} in=${row.input_tokens} ` +
        `out=${row.output_tokens} reasoning=${row.reasoning_tokens}\n`
    )
  }
  if (attempts.rows.length === 0) {
    process.stdout.write('attempt: none visible for this tenant/workload\n')
  }
}

/**
 * The narrative and the sectioned statements are the thing the owner judges (
 * the verification run's output is quoted in review), so a --live run prints them instead of
 * only counting them.
 */
function printRenderedPage(page: {
  readonly summary: { readonly statement: string; readonly unit_ids: readonly string[] } | null
  readonly sections: ReadonlyArray<{
    readonly key: string
    readonly items: ReadonlyArray<{
      readonly statement: string
      readonly rendering: string
      readonly observed_at: string | null
    }>
  }>
  readonly coverage: {
    readonly unit_count: number
    readonly source_count: number
    readonly contested_count: number
    readonly complete: boolean
    readonly omitted: ReadonlyArray<{ readonly reason: string; readonly count: number }>
    /** AU6.initiative-wiki: what a virtual-unit provider read, or why it could not. */
    readonly virtual_sources?: ReadonlyArray<{
      readonly provider_key: string
      readonly status: 'read' | 'unavailable'
      readonly unit_count: number
      readonly absent: ReadonlyArray<{ readonly field: string; readonly reason: string }>
      readonly reason?: string
    }>
  }
}): void {
  process.stdout.write('--- rendered page ---\n')
  process.stdout.write(
    page.summary
      ? `summary (${page.summary.unit_ids.length} units): ${page.summary.statement}\n`
      : 'summary: none\n'
  )
  for (const section of page.sections) {
    if (section.items.length === 0) continue
    process.stdout.write(`[${section.key}]\n`)
    for (const item of section.items) {
      const day = item.observed_at ? item.observed_at.slice(0, 10) : 'no-date'
      process.stdout.write(`  - (${item.rendering}, ${day}) ${item.statement}\n`)
    }
  }
  process.stdout.write(
    `coverage: units=${page.coverage.unit_count} sources=${page.coverage.source_count} ` +
      `contested=${page.coverage.contested_count} complete=${page.coverage.complete} ` +
      `omitted=${JSON.stringify(page.coverage.omitted.map((o) => `${o.reason}:${o.count}`))}\n`
  )
  // A page computed from a canonical record discloses that record's read; the web chrome
  // renders the same field as a sentence, so this is the raw material of that line.
  for (const source of page.coverage.virtual_sources ?? []) {
    process.stdout.write(
      `virtual_source: provider=${source.provider_key} status=${source.status} ` +
        `units=${source.unit_count}` +
        (source.reason ? ` reason=${source.reason}` : '') +
        (source.absent.length > 0
          ? ` absent=${source.absent.map((entry) => `${entry.field}:${entry.reason}`).join(',')}`
          : '') +
        '\n'
    )
  }
  process.stdout.write('--- end rendered page ---\n')
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/atomic-units-verify-wiki-page-regeneration.ts \\\n' +
        '  --tenant-id <uuid> --user-id <uuid> --object-id <uuid> \\\n' +
        '  [--object-type contact|initiative] [--language de|en] [--live]\n' +
        '  Report mode prints the stored projection state and recent provider attempts.\n' +
        '  --live forces a regeneration (one flash call) and asserts generation.state=current.\n'
    )
    return
  }
  const live = process.argv.includes('--live')
  const tenantId = requiredUuid('--tenant-id')
  const userId = requiredUuid('--user-id')
  const objectId = requiredUuid('--object-id')
  const objectType = (option('--object-type') ?? 'contact') as 'contact' | 'initiative'
  const language = (option('--language') ?? 'de') as 'de' | 'en'
  if (objectType !== 'contact' && objectType !== 'initiative') {
    throw new Error('--object-type must be contact or initiative')
  }
  if (language !== 'de' && language !== 'en') throw new Error('--language must be de or en')

  const [{ closeDatabase, getDatabase }, { runWithDatabaseTenantContext }] = await Promise.all([
    import('../config/database'),
    import('../services/DatabaseTenantContext'),
  ])

  let failed = false
  try {
    await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'worker', isPlatformAdmin: false },
      async () => {
        const db = getDatabase()
        process.stdout.write(
          `subject: ${objectType}/${objectId} language=${language} ` +
            `budget=${OBJECT_WIKI_MODEL_MAX_TOKENS} tokens\n`
        )
        await printStoredState(db, { tenantId, objectType, objectId, language })
        if (!live) {
          await printProviderAttempts(db, tenantId)
          return
        }
        const { createObjectWikiProjectionService } =
          await import('../services/atomic-units/ObjectWikiProjectionRuntime')
        const service = createObjectWikiProjectionService(db)
        const startedAt = Date.now()
        const page = await service.regenerate({ tenantId, userId, objectType, objectId, language })
        const elapsedMs = Date.now() - startedAt
        const itemCount = page.sections.reduce((sum, section) => sum + section.items.length, 0)
        process.stdout.write(
          `regenerated: state=${page.generation.state} reason=${page.generation.reason ?? 'null'} ` +
            `model=${page.generation.model ? page.generation.model.name : 'null'} ` +
            `items=${itemCount} elapsed_ms=${elapsedMs} ` +
            `llm_accepted=${page.generation.llm_items_accepted} ` +
            `llm_dropped=${JSON.stringify(page.generation.llm_items_dropped)}\n`
        )
        printRenderedPage(page)
        await printStoredState(db, { tenantId, objectType, objectId, language })
        await printProviderAttempts(db, tenantId)
        if (page.generation.state !== 'current') failed = true
      }
    )
  } finally {
    await closeDatabase().catch(() => undefined)
  }
  if (failed) {
    process.stdout.write('FAIL: page did not regenerate into generation.state=current\n')
    process.exitCode = 1
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`)
  process.exit(1)
})
