import { readKnowledge } from '../db/repositories/knowledgeRead'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { ATOMIC_LABEL_REGISTRY_VERSION } from '../services/atomic-units/AtomicLabelRegistry'
import type { AtomicUnitCompatibilityProjection } from '../services/atomic-units/AtomicUnitCompatibilityProjectionService'
import { compatibilityProjectionSummary } from '../services/atomic-units/AtomicUnitPersistedCompatibilityWriter'
import {
  AtomicUnitProjectionRequestSchema,
  type AtomicUnitProjectionRequest,
  type AtomicUnitProjectionWriterControl,
  type AtomicUnitProjectionWriterStage,
} from '../services/atomic-units/AtomicUnitProjectionContracts'

/**
 * C13 operator path: materialize ONE `knowledge_compatibility` projection for one contact from its
 * currently selected Atomic Units and hand it to the persisted compatibility writer. Until this
 * script existed the whole C13 write path had zero callers (`compatibilityWriter.write` was never
 * reached from product code), so nothing proved it end to end.
 *
 * `--dry-run` (the default) reads only and prints the plan it would submit. It never reaches
 * `materialize`, so the fields the renderer produces (summary lengths, per-section item counts) are
 * reported as NOT MEASURED with their reason instead of being guessed: rendering needs
 * `ATOMIC_UNIT_PROJECTION_HASH_KEY`. `--apply` runs `runtime.projection.materialize` and then
 * `runtime.compatibilityWriter.write`, and fills exactly the same table from the materialized
 * projection.
 *
 * Two head counts, and they are not the same number (issue 0907). The selection function
 * `public.atomic_unit_projection_lock_heads_v1` is SECURITY DEFINER and its owner bypasses RLS, so
 * it locks every head matching the selection predicate. This script connects as `sara_app`, whose
 * policy `sara_app_atomic_unit_select` on `atomic_unit_head` ANDs three further predicates into the
 * same WHERE text — `atomic_unit_object_ref_visible_v1` for the subject object_ref and again for the
 * primary scope object_ref (each demanding `deleted_at IS NULL` and `no_ai_usage = FALSE`), and
 * `atomic_unit_visible_v1` for the current unit — so a plain count can be lower for any of three
 * independent reasons, not one. The report
 * prints both under names that say which is which: `heads_selection_would_lock` (counted by calling
 * the granted selection function, which takes momentary `FOR SHARE` row locks under a 2s
 * `lock_timeout` and is reported as NOT MEASURED with its reason when that call cannot complete)
 * and `heads_visible_to_this_connection` (the RLS-narrowed count, which is what the renderer can
 * actually include).
 *
 * Stage preconditions (`AtomicUnitProjectionService.assertWriterControl`): under `legacy_primary`
 * materialize itself fails with `ATOMIC_UNIT_PROJECTION_DISABLED`; under `shadow` the projection
 * materializes and the RECORD write is refused; only `compatibility_primary` writes a record.
 * Promotion and restore of a stage are privileged SQL: `sara_app` holds SELECT only on the control
 * table, so `--promote-to` opens its own connection from a named admin environment variable.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/atomic-units-compatibility-shadow-write.ts \
 *     --tenant <uuid> --contact-id <uuid> [--user-id <uuid>] [--apply] [--title TEXT]
 *     [--language en] [--record-type contact_rollup]
 *
 * Stage transition mode — the half this script used to hand to a human as raw SQL:
 *   pnpm exec tsx src/scripts/atomic-units-compatibility-shadow-write.ts \
 *     --promote-to <stage> --tenant <uuid> [--object-family contact] --reason TEXT [--apply]
 * It issues the one-row UPDATE on `atomic_unit_projection_writer_control` and reports
 * `control_version` on both sides of it. See `runWriterStageTransition` for why that counter,
 * and not the row's final state, is the evidence a reversible proof excursion leaves behind.
 */
/** The only workspace key `AtomicUnitProjectionRequestSchema` accepts (Contracts.ts:10). */
export const ATOMIC_UNIT_PROJECTION_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
/** `SelectedUnitSchema` array cap in `AtomicUnitProjectionRenderer.ts:61` (`.max(64)`). */
export const ATOMIC_UNIT_PROJECTION_MAX_SELECTED_UNITS = 64
const DEFAULT_PROJECTION_CONTRACT_VERSION = '1.0.0'
const DEFAULT_RENDERER_VERSION = '1.0.0'
const NOT_MEASURED_DRY_RUN =
  'not measured in --dry-run: rendered by AtomicUnitProjectionRenderer during --apply'
/** Prefix of the reason printed when the privileged head count could not be read (issue 0907). */
export const LOCK_HEAD_COUNT_NOT_MEASURED =
  'not measured: public.atomic_unit_projection_lock_heads_v1 could not be counted as sara_app'
/** Why the two head counts can disagree — printed next to each of them. */
export const LOCK_HEAD_COUNT_SOURCE =
  'public.atomic_unit_projection_lock_heads_v1 (SECURITY DEFINER; its owner bypasses RLS, ' +
  'so it counts every head in the selection)'
export const VISIBLE_HEAD_COUNT_SOURCE =
  'atomic_unit_head (SELECT as sara_app; policy sara_app_atomic_unit_select narrows on three ' +
  'predicates — atomic_unit_object_ref_visible_v1 for the subject object_ref and again for the ' +
  'primary scope object_ref, each requiring deleted_at IS NULL and no_ai_usage = FALSE, plus ' +
  'atomic_unit_visible_v1 for the current unit — so this can be lower than the locked count)'

export interface CompatibilityShadowWriteArgs {
  readonly tenantId: string
  readonly contactId: string
  readonly userId: string
  readonly apply: boolean
  readonly language: string
  readonly recordType: string
  readonly objectFamily: string
  readonly title: string | null
  readonly projectionContractVersion: string
  readonly rendererVersion: string
}

/**
 * The count of heads `atomic_unit_projection_lock_heads_v1` would lock, or the reason it could not
 * be read. It is never approximated by the RLS-narrowed count: those are different numbers.
 */
export type LockHeadCountReading =
  | { readonly measured: true; readonly count: number }
  | { readonly measured: false; readonly reason: string }

export interface CompatibilityShadowWriteContext {
  readonly objectRefId: string
  readonly control: AtomicUnitProjectionWriterControl
  /**
   * Heads of this selection that are visible to THIS connection. `sara_app` is subject to
   * `sara_app_atomic_unit_select`, so this is the number the renderer can actually include — not
   * the number the selection function locks.
   */
  readonly visibleUnitHeads: number
  /** Heads the selection function would lock, which RLS does not narrow. */
  readonly lockedUnitHeads: LockHeadCountReading
  readonly wikiHead: { readonly projectionId: string; readonly unitCount: number } | null
}

export interface ReportRow {
  readonly field: string
  readonly value: string
  readonly source: string
}

export interface CompatibilityShadowWriteDeps {
  readContext(args: CompatibilityShadowWriteArgs): Promise<CompatibilityShadowWriteContext>
  runtime(): {
    projection: { materialize(request: AtomicUnitProjectionRequest): Promise<unknown> }
    compatibilityWriter: { write(request: Record<string, unknown>): Promise<unknown> }
  }
  operationId?(): string
  write(line: string): void
}

function option(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name)
  return index >= 0 ? (argv[index + 1]?.trim() ?? null) : null
}

function requiredUuid(argv: readonly string[], name: string): string {
  const value = option(argv, name)
  if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error(`${name} must be a UUID (got ${JSON.stringify(value)})`)
  }
  return value
}

export function parseCompatibilityShadowWriteArgs(
  argv: readonly string[]
): CompatibilityShadowWriteArgs {
  const tenantId = requiredUuid(argv, '--tenant')
  return {
    tenantId,
    contactId: requiredUuid(argv, '--contact-id'),
    userId: option(argv, '--user-id') ?? tenantId,
    apply: argv.includes('--apply'),
    language: option(argv, '--language') ?? 'en',
    recordType: option(argv, '--record-type') ?? 'contact_rollup',
    objectFamily: option(argv, '--object-family') ?? 'contact',
    title: option(argv, '--title'),
    projectionContractVersion:
      option(argv, '--contract-version') ?? DEFAULT_PROJECTION_CONTRACT_VERSION,
    rendererVersion: option(argv, '--renderer-version') ?? DEFAULT_RENDERER_VERSION,
  }
}

function scopeHash(domain: string, value: string): string {
  return createHash('sha256').update(domain).update('\u0000').update(value).digest('hex')
}

/**
 * The request submitted to `AtomicUnitProjectionService.materialize`. It carries no legacy prose:
 * the schema is `.strict()` and has no `summary_short`/`summary_long` field at all, which is the
 * AC2 assertion of `plan-item:AU6.compatibility`.
 */
export function buildCompatibilityProjectionRequest(
  args: CompatibilityShadowWriteArgs,
  context: CompatibilityShadowWriteContext,
  operationId: string
): AtomicUnitProjectionRequest {
  const omitted = Math.max(0, context.visibleUnitHeads - ATOMIC_UNIT_PROJECTION_MAX_SELECTED_UNITS)
  return AtomicUnitProjectionRequestSchema.parse({
    tenantId: args.tenantId,
    workspaceKey: ATOMIC_UNIT_PROJECTION_WORKSPACE_KEY,
    objectRefId: context.objectRefId,
    objectFamily: args.objectFamily,
    recordType: args.recordType,
    primaryEntityIdHash: scopeHash('atomic-unit-compatibility-entity-v1', args.contactId),
    tenantScopeHash: scopeHash('atomic-unit-compatibility-tenant-v1', args.tenantId),
    projectionType: 'knowledge_compatibility',
    projectionContractVersion: args.projectionContractVersion,
    language: args.language,
    labelRegistryVersion: String(ATOMIC_LABEL_REGISTRY_VERSION),
    rendererVersion: args.rendererVersion,
    model: null,
    promptVersion: null,
    title: args.title,
    coverage: {
      status: omitted > 0 ? 'partial' : 'complete',
      limitations:
        omitted > 0
          ? [`Selection capped at ${ATOMIC_UNIT_PROJECTION_MAX_SELECTED_UNITS} units.`]
          : [],
    },
    omissions: {
      count: omitted,
      reasons: omitted > 0 ? ['selection_cap'] : [],
      continuationRef: null,
    },
    legacyFallbackRecordId: null,
    capabilityId: context.control.capabilityId,
    capabilityVersion: context.control.capabilityVersion,
    expectedDecisionId: context.control.decisionId,
    expectedDecisionRevision: context.control.decisionRevision,
    expectedSelectionRevision: null,
    mode: context.control.stage === 'compatibility_primary' ? 'compatibility' : 'shadow',
    operationId,
  })
}

/** What `materialize` under this stage will do, stated before it is attempted. */
export function stagePrecondition(control: AtomicUnitProjectionWriterControl): string {
  if (control.stage === 'legacy_primary') {
    return 'materialize rejects: ATOMIC_UNIT_PROJECTION_DISABLED (legacy generation is primary)'
  }
  if (control.stage === 'writer_freeze') {
    return 'materialize runs; record write rejects: family is frozen'
  }
  if (control.stage === 'shadow') {
    return 'materialize runs; record write rejects: COMPATIBILITY_WRITER_DISABLED (shadow only)'
  }
  return 'materialize runs and the record write is allowed'
}

export function planRows(
  args: CompatibilityShadowWriteArgs,
  context: CompatibilityShadowWriteContext,
  request: AtomicUnitProjectionRequest
): ReportRow[] {
  const summaryKeys = Object.keys(request).filter((key) => key.startsWith('summary'))
  return [
    { field: 'mode', value: args.apply ? 'apply' : 'dry-run', source: 'argv' },
    { field: 'tenant_id', value: args.tenantId, source: 'argv' },
    { field: 'contact_id', value: args.contactId, source: 'argv' },
    { field: 'object_ref_id', value: context.objectRefId, source: 'object_ref (SELECT)' },
    {
      field: 'writer_control.stage',
      value: `${context.control.stage} (control_version=${context.control.controlVersion})`,
      source: 'atomic_unit_projection_writer_control (SELECT)',
    },
    {
      field: 'writer_control.capability',
      value: `${context.control.capabilityId}@${context.control.capabilityVersion}`,
      source: 'atomic_unit_projection_writer_control (SELECT)',
    },
    {
      field: 'writer_control.decision',
      value: `${context.control.decisionId} rev ${context.control.decisionRevision}`,
      source: 'atomic_unit_projection_writer_control (SELECT)',
    },
    { field: 'stage_precondition', value: stagePrecondition(context.control), source: 'derived' },
    {
      field: 'heads_selection_would_lock',
      value: context.lockedUnitHeads.measured
        ? String(context.lockedUnitHeads.count)
        : 'NOT MEASURED',
      source: context.lockedUnitHeads.measured
        ? LOCK_HEAD_COUNT_SOURCE
        : context.lockedUnitHeads.reason,
    },
    {
      field: 'heads_visible_to_this_connection',
      value: String(context.visibleUnitHeads),
      source: VISIBLE_HEAD_COUNT_SOURCE,
    },
    {
      field: 'wiki_head',
      value: context.wikiHead
        ? `${context.wikiHead.projectionId} (${context.wikiHead.unitCount} units)`
        : 'none: contact has no current object_wiki head',
      source: 'object_projection_head (SELECT)',
    },
    {
      field: 'planned_included_unit_ids.length',
      value: String(Math.min(context.visibleUnitHeads, ATOMIC_UNIT_PROJECTION_MAX_SELECTED_UNITS)),
      source:
        'derived: min(heads visible to this connection, renderer cap ' +
        `${ATOMIC_UNIT_PROJECTION_MAX_SELECTED_UNITS}) — the renderer filters by ` +
        'atomic_unit_visible_v1 too, so the locked count is not the included count',
    },
    {
      field: 'planned_omissions.count',
      value: String(request.omissions.count),
      source: 'derived: visible heads above the renderer cap',
    },
    { field: 'request.title', value: request.title ?? 'null', source: 'argv --title' },
    {
      field: 'request.summary_* fields',
      value: `${summaryKeys.length} (${summaryKeys.join(',') || 'none'})`,
      source: 'AtomicUnitProjectionRequestSchema is strict and has no summary field (AC2)',
    },
  ]
}

export function materializedRows(projection: AtomicUnitCompatibilityProjection): ReportRow[] {
  const summary = compatibilityProjectionSummary(projection)
  const sections = projection.sections
  const itemCounts = Object.entries(sections)
    .map(([section, items]) => `${section}=${items.length}`)
    .join(' ')
  return [
    { field: 'record.title', value: projection.title ?? 'null', source: 'materialized projection' },
    {
      field: 'record.summary_short.length',
      value: String(summary.short?.length ?? 0),
      source: 'materialized projection',
    },
    {
      field: 'record.summary_long.length',
      value: String(summary.long?.length ?? 0),
      source: 'materialized projection',
    },
    { field: 'record.item_counts', value: itemCounts, source: 'materialized projection' },
    {
      field: 'record.included_unit_ids.length',
      value: String(projection.lineage.included_unit_ids.length),
      source: 'materialized projection',
    },
    {
      field: 'record.omissions.count',
      value: String(projection.omissions.count),
      source: 'materialized projection',
    },
  ]
}

/** The same rows a materialized projection fills, with their reason instead of a guess. */
export function notMeasuredRows(): ReportRow[] {
  return [
    'record.summary_short.length',
    'record.summary_long.length',
    'record.item_counts',
    'record.included_unit_ids.length',
    'record.omissions.count',
  ].map((field) => ({ field, value: 'NOT MEASURED', source: NOT_MEASURED_DRY_RUN }))
}

export function formatReport(rows: readonly ReportRow[]): string {
  const width = Math.max(...rows.map((row) => row.field.length))
  const valueWidth = Math.max(...rows.map((row) => row.value.length))
  return rows
    .map((row) => `${row.field.padEnd(width)}  ${row.value.padEnd(valueWidth)}  ${row.source}`)
    .join('\n')
}

export async function runCompatibilityShadowWrite(
  deps: CompatibilityShadowWriteDeps,
  args: CompatibilityShadowWriteArgs
): Promise<number> {
  const context = await deps.readContext(args)
  const request = buildCompatibilityProjectionRequest(
    args,
    context,
    (deps.operationId ?? randomUUID)()
  )
  if (!args.apply) {
    deps.write(`${formatReport([...planRows(args, context, request), ...notMeasuredRows()])}\n`)
    deps.write('dry run: no projection materialized, no record written\n')
    return 0
  }

  const runtime = deps.runtime()
  const materialized = (await runtime.projection.materialize(request)) as {
    projectionId: string
    projection: AtomicUnitCompatibilityProjection
    selectionRevision: string
    exactRetry: boolean
  }
  const rows = [
    ...planRows(args, context, request),
    {
      field: 'projection.object_projection_id',
      value: `${materialized.projectionId} (exact_retry=${materialized.exactRetry})`,
      source: 'runtime.projection.materialize',
    },
    ...materializedRows(materialized.projection),
  ]
  try {
    const written = (await runtime.compatibilityWriter.write({
      tenantId: args.tenantId,
      objectFamily: args.objectFamily,
      recordType: args.recordType,
      primaryEntityId: args.contactId,
      capabilityId: context.control.capabilityId,
      capabilityVersion: context.control.capabilityVersion,
      expectedDecisionId: context.control.decisionId,
      expectedDecisionRevision: context.control.decisionRevision,
    })) as { record?: { id?: string } }
    rows.push({
      field: 'record.id',
      value: written.record?.id ?? 'unknown',
      source: 'runtime.compatibilityWriter.write',
    })
    deps.write(`${formatReport(rows)}\n`)
    return 0
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'unknown'
    rows.push({
      field: 'record.id',
      value: `REFUSED ${code}: ${error instanceof Error ? error.message : String(error)}`,
      source: 'runtime.compatibilityWriter.write',
    })
    deps.write(`${formatReport(rows)}\n`)
    return 1
  }
}

/**
 * The count the selection function would lock, or the reason it is unavailable. A failure here is
 * reported as NOT MEASURED with its cause — it is never swallowed, and it is never replaced by the
 * RLS-narrowed count, which is a different number.
 */
export async function readLockedHeadCount(
  countLockedHeads: () => Promise<number>
): Promise<LockHeadCountReading> {
  try {
    return { measured: true, count: await countLockedHeads() }
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'unknown'
    const message = error instanceof Error ? error.message : String(error)
    return { measured: false, reason: `${LOCK_HEAD_COUNT_NOT_MEASURED} (${code}: ${message})` }
  }
}

/**
 * Counts the heads by calling the selection function itself — `sara_app` already holds EXECUTE on
 * it (granted in the fence migration), so no new grant is involved. The call takes `FOR SHARE` row
 * locks for the life of the wrapping transaction, hence the short `lock_timeout`.
 */
async function countLockedHeadsInDatabase(
  db: Kysely<Database>,
  tenantId: string,
  objectRefId: string
): Promise<number> {
  const locked = await db.transaction().execute(async (trx) => {
    await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
    return await sql<{ locked: number }>`
      SELECT count(*)::int AS locked
      FROM public.atomic_unit_projection_lock_heads_v1(
        ${tenantId}::uuid,
        ${ATOMIC_UNIT_PROJECTION_WORKSPACE_KEY}::uuid,
        ${objectRefId}::uuid
      )
    `.execute(trx)
  })
  return locked.rows[0]?.locked ?? 0
}

export async function readContextFromDatabase(
  db: Kysely<Database>,
  args: CompatibilityShadowWriteArgs
): Promise<CompatibilityShadowWriteContext> {
  const { KyselyAtomicUnitProjectionWriterControlReader } =
    await import('../services/atomic-units/AtomicUnitProjectionWriterControl')
  const ref = await sql<{ id: string }>`
    SELECT id::text AS id FROM public.object_ref
    WHERE tenant_id = ${args.tenantId}::uuid AND object_type = ${args.objectFamily}
      AND object_id = ${args.contactId}::uuid AND deleted_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `.execute(db)
  const objectRefId = ref.rows[0]?.id
  if (!objectRefId) {
    throw new Error(`No object_ref row for ${args.objectFamily}/${args.contactId} in this tenant.`)
  }
  const control = await new KyselyAtomicUnitProjectionWriterControlReader(db as never).getControl(
    args.tenantId,
    args.objectFamily
  )
  if (!control) {
    throw new Error('The Atomic Unit writer fence is not installed on this database.')
  }
  const visible = await sql<{ visible: number }>`
    SELECT count(*)::int AS visible ${readKnowledge('head').from} AS head_record
    WHERE head_record.tenant_id = ${args.tenantId}::uuid
      AND head_record.workspace_key = ${ATOMIC_UNIT_PROJECTION_WORKSPACE_KEY}::uuid
      AND (head_record.subject_object_ref_id = ${objectRefId}::uuid
        OR head_record.primary_scope_object_ref_id = ${objectRefId}::uuid)
      AND head_record.exposure_state IN ('active', 'contested')
  `.execute(db)
  const wiki = await sql<{ projection_id: string; unit_count: number }>`
    SELECT head_record.current_projection_id::text AS projection_id,
      (SELECT count(*)::int ${readKnowledge('projection').from} AS unit_record
        WHERE unit_record.tenant_id = head_record.tenant_id
          AND unit_record.projection_id = head_record.current_projection_id) AS unit_count
    FROM public.object_projection_head AS head_record
    WHERE head_record.tenant_id = ${args.tenantId}::uuid
      AND head_record.object_ref_id = ${objectRefId}::uuid
      AND head_record.projection_type = 'object_wiki'
      AND head_record.exposure_state = 'current'
    LIMIT 1
  `.execute(db)
  return {
    objectRefId,
    control,
    visibleUnitHeads: visible.rows[0]?.visible ?? 0,
    lockedUnitHeads: await readLockedHeadCount(() =>
      countLockedHeadsInDatabase(db, args.tenantId, objectRefId)
    ),
    wikiHead: wiki.rows[0]
      ? { projectionId: wiki.rows[0].projection_id, unitCount: wiki.rows[0].unit_count }
      : null,
  }
}

/* ------------------------------------------------------------------------------------------------
 * Stage transition mode
 * --------------------------------------------------------------------------------------------- */

/**
 * The privileged connection string `--promote-to` needs.
 *
 * `sara_app` — the role every other mode of this script runs as — holds SELECT and nothing else on
 * `atomic_unit_projection_writer_control` (grants measured 2026-09-08 on the shared dev database:
 * `sara_app|SELECT`; UPDATE is granted to `service_role`, and the table is owned by
 * `sara_migration_admin` with RLS forced, its only UPDATE policy naming that role). So the stage
 * flip cannot go through the application pool, and the name is deliberately its own variable rather
 * than a reuse of `DATABASE_URL`: an operator who has not consciously supplied a privileged
 * connection gets a refusal, not a silent permission error mid-excursion. Same shape as
 * `SARA_AU7_SEED_ADMIN_DATABASE_URL` in `atomic-units-seed-wiki-item-action-governance.ts`.
 */
export const ATOMIC_UNIT_STAGE_ADMIN_URL_ENV = 'SARA_AU6_STAGE_ADMIN_DATABASE_URL'

export const ATOMIC_UNIT_PROJECTION_WRITER_STAGES = Object.freeze([
  'legacy_primary',
  'shadow',
  'compatibility_primary',
  'writer_freeze',
] as const)

export function isAtomicUnitProjectionWriterStage(
  value: string | null
): value is AtomicUnitProjectionWriterStage {
  return (
    value !== null && (ATOMIC_UNIT_PROJECTION_WRITER_STAGES as readonly string[]).includes(value)
  )
}

/**
 * A copy of the transition edges the database trigger enforces
 * (`atomic_unit_projection_writer_control_transition_v1`, read from `pg_proc` 2026-09-08):
 * `legacy_primary` is reachable from ANY stage — that is the one-step fallback, and it is why a
 * shadow excursion is safe to start — and forward motion is single-step,
 * `legacy_primary -> shadow -> compatibility_primary -> writer_freeze`.
 *
 * This is a pre-flight, not the fence. The trigger is still the authority and still runs; checking
 * here only means an operator learns `shadow -> writer_freeze` is impossible before a privileged
 * connection is opened, instead of from a 23514 mid-excursion.
 */
export function isAllowedWriterStageTransition(
  from: AtomicUnitProjectionWriterStage,
  to: AtomicUnitProjectionWriterStage
): boolean {
  if (from === to) return true
  if (to === 'legacy_primary') return true
  if (from === 'legacy_primary' && to === 'shadow') return true
  if (from === 'shadow' && to === 'compatibility_primary') return true
  if (from === 'compatibility_primary' && to === 'writer_freeze') return true
  return false
}

export interface StageTransitionArgs {
  readonly tenantId: string
  readonly objectFamily: string
  readonly targetStage: AtomicUnitProjectionWriterStage
  /** `reason` is NOT NULL on the control table, so the excursion cannot be anonymous. */
  readonly reason: string
  readonly apply: boolean
}

export function parseStageTransitionArgs(argv: readonly string[]): StageTransitionArgs {
  const targetStage = option(argv, '--promote-to')
  if (!isAtomicUnitProjectionWriterStage(targetStage)) {
    throw new Error(
      `--promote-to must be one of ${ATOMIC_UNIT_PROJECTION_WRITER_STAGES.join(', ')} ` +
        `(got ${JSON.stringify(targetStage)})`
    )
  }
  const reason = option(argv, '--reason')
  if (!reason) {
    throw new Error(
      '--promote-to requires --reason TEXT (the control row reason column is NOT NULL).'
    )
  }
  return {
    tenantId: requiredUuid(argv, '--tenant'),
    objectFamily: option(argv, '--object-family') ?? 'contact',
    targetStage,
    reason,
    apply: argv.includes('--apply'),
  }
}

export interface WriterControlStageRow {
  readonly stage: AtomicUnitProjectionWriterStage
  readonly controlVersion: number
  readonly reason: string
}

export interface StageTransitionDeps {
  /** The row as it stands before anything is attempted. `null` when the family has no control row. */
  readControl(args: StageTransitionArgs): Promise<WriterControlStageRow | null>
  /**
   * The compare-and-swap. It must match on the stage AND `control_version` that `readControl`
   * returned, so a row another operator moved in between is a zero-row no-op rather than a blind
   * overwrite of their excursion.
   */
  applyTransition(
    args: StageTransitionArgs,
    observed: WriterControlStageRow
  ): Promise<WriterControlStageRow | null>
  write(line: string): void
}

/**
 * The one-row UPDATE. `control_version = control_version + 1` is not decoration: the trigger
 * rejects anything else with 40001, so the counter is a gapless per-row sequence of every stage
 * write that has ever succeeded.
 *
 * That matters more than it looks. A proof excursion that promotes to `shadow` and then restores
 * `legacy_primary` puts the row back exactly as it was found, so the row's FINAL STATE is evidence
 * of nothing at all — it is identical to a row nobody touched. `control_version`, having advanced
 * by one per flip, is what remains as proof that the excursion happened, and it is the number this
 * mode reports on both sides of the write.
 */
export const WRITER_CONTROL_STAGE_TRANSITION_SQL = `UPDATE public.atomic_unit_projection_writer_control
SET stage = $1, reason = $2, control_version = control_version + 1
WHERE tenant_id = $3::uuid AND object_family = $4 AND stage = $5 AND control_version = $6
RETURNING stage, control_version, reason`

export function stageTransitionRows(
  args: StageTransitionArgs,
  observed: WriterControlStageRow,
  applied: WriterControlStageRow | null
): ReportRow[] {
  const allowed = isAllowedWriterStageTransition(observed.stage, args.targetStage)
  return [
    { field: 'mode', value: args.apply ? 'promote (apply)' : 'promote (dry-run)', source: 'argv' },
    { field: 'tenant_id', value: args.tenantId, source: 'argv --tenant' },
    { field: 'object_family', value: args.objectFamily, source: 'argv --object-family' },
    {
      field: 'stage_before',
      value: observed.stage,
      source: 'atomic_unit_projection_writer_control (SELECT)',
    },
    { field: 'stage_requested', value: args.targetStage, source: 'argv --promote-to' },
    {
      field: 'transition_allowed',
      value: allowed ? 'yes' : 'no',
      source:
        'pre-flight copy of atomic_unit_projection_writer_control_transition_v1; the trigger ' +
        'remains the authority',
    },
    {
      field: 'control_version_before',
      value: String(observed.controlVersion),
      source: 'atomic_unit_projection_writer_control (SELECT)',
    },
    {
      field: 'control_version_after',
      value: applied
        ? String(applied.controlVersion)
        : args.apply
          ? 'NOT MEASURED: the compare-and-swap matched no row'
          : 'NOT MEASURED: dry run issued no UPDATE',
      source: applied ? 'UPDATE ... RETURNING' : 'derived',
    },
    {
      field: 'stage_after',
      value: applied
        ? applied.stage
        : args.apply
          ? 'unchanged: the compare-and-swap matched no row'
          : `unchanged: dry run (would be ${args.targetStage})`,
      source: applied ? 'UPDATE ... RETURNING' : 'derived',
    },
    {
      field: 'rollback',
      value: `--promote-to legacy_primary --tenant ${args.tenantId} --object-family ${args.objectFamily}`,
      source: 'the trigger admits legacy_primary from every stage, unconditionally',
    },
    { field: 'reason', value: args.reason, source: 'argv --reason' },
  ]
}

/**
 * Reads the control row, refuses an impossible transition before opening anything privileged, and
 * — under `--apply` — issues the compare-and-swap and reports `control_version` on both sides.
 * Dry run is the default here exactly as it is for the write path.
 *
 * Exit codes: 0 when the requested state was reached (or when a dry run printed its plan), 1 when
 * the family has no control row, the transition is not one the trigger admits, or the
 * compare-and-swap matched no row because another operator moved it first.
 */
export async function runWriterStageTransition(
  deps: StageTransitionDeps,
  args: StageTransitionArgs
): Promise<number> {
  const observed = await deps.readControl(args)
  if (!observed) {
    deps.write(
      `No atomic_unit_projection_writer_control row for tenant ${args.tenantId} / object_family ` +
        `${args.objectFamily}. Nothing to promote.\n`
    )
    return 1
  }
  if (!isAllowedWriterStageTransition(observed.stage, args.targetStage)) {
    deps.write(`${formatReport(stageTransitionRows(args, observed, null))}\n`)
    deps.write(
      `refused before contacting the database: ${observed.stage} -> ${args.targetStage} is not a ` +
        'transition atomic_unit_projection_writer_control_transition_v1 admits\n'
    )
    return 1
  }
  if (!args.apply) {
    deps.write(`${formatReport(stageTransitionRows(args, observed, null))}\n`)
    deps.write('dry run: no UPDATE issued, control_version unchanged\n')
    return 0
  }
  const applied = await deps.applyTransition(args, observed)
  deps.write(`${formatReport(stageTransitionRows(args, observed, applied))}\n`)
  if (!applied) {
    deps.write(
      'the compare-and-swap matched no row: stage or control_version moved between the read and ' +
        'the write. Nothing was changed; re-read and decide again.\n'
    )
    return 1
  }
  return 0
}

interface StageTransitionQueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>
  end(): Promise<void>
}

function stageRow(row: unknown): WriterControlStageRow {
  const value = row as { stage?: unknown; control_version?: unknown; reason?: unknown }
  if (!isAtomicUnitProjectionWriterStage(typeof value.stage === 'string' ? value.stage : null)) {
    throw new Error(`Unrecognised writer control stage ${JSON.stringify(value.stage)}`)
  }
  return {
    stage: value.stage as AtomicUnitProjectionWriterStage,
    // bigint arrives as a string from node-postgres; Number is exact far past any plausible count.
    controlVersion: Number(value.control_version),
    reason: typeof value.reason === 'string' ? value.reason : '',
  }
}

async function connectStageAdminClient(): Promise<StageTransitionQueryClient> {
  const url = process.env[ATOMIC_UNIT_STAGE_ADMIN_URL_ENV]?.trim()
  if (!url) {
    throw new Error(
      `--promote-to requires ${ATOMIC_UNIT_STAGE_ADMIN_URL_ENV}: sara_app holds SELECT only on ` +
        'atomic_unit_projection_writer_control, so the application connection cannot flip a stage.'
    )
  }
  const { Client } = await import('pg')
  const client = new Client({ connectionString: url })
  await client.connect()
  return client as unknown as StageTransitionQueryClient
}

export async function mainStageTransition(argv: readonly string[]): Promise<number> {
  const args = parseStageTransitionArgs(argv)
  const client = await connectStageAdminClient()
  try {
    return await runWriterStageTransition(
      {
        readControl: async (input) => {
          const result = await client.query(
            `SELECT stage, control_version, reason
               FROM public.atomic_unit_projection_writer_control
              WHERE tenant_id = $1::uuid AND object_family = $2`,
            [input.tenantId, input.objectFamily]
          )
          return result.rows[0] ? stageRow(result.rows[0]) : null
        },
        applyTransition: async (input, observed) => {
          const result = await client.query(WRITER_CONTROL_STAGE_TRANSITION_SQL, [
            input.targetStage,
            input.reason,
            input.tenantId,
            input.objectFamily,
            observed.stage,
            observed.controlVersion,
          ])
          return result.rows[0] ? stageRow(result.rows[0]) : null
        },
        write: (line) => process.stdout.write(line),
      },
      args
    )
  } finally {
    await client.end().catch(() => undefined)
  }
}

export async function main(): Promise<void> {
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
  dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })
  if (process.argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/atomic-units-compatibility-shadow-write.ts \\\n' +
        '  --tenant <uuid> --contact-id <uuid> [--user-id <uuid>] [--apply] [--title TEXT]\n' +
        '  Default is --dry-run: SELECTs only, prints the plan, writes nothing.\n' +
        '  --apply materializes the projection and calls the compatibility writer.\n' +
        '\n' +
        'Stage transition mode:\n' +
        '  --promote-to <stage> --tenant <uuid> [--object-family contact] --reason TEXT [--apply]\n' +
        `  stages: ${ATOMIC_UNIT_PROJECTION_WRITER_STAGES.join(' | ')}\n` +
        '  legacy_primary is reachable from every stage, so every excursion is one step back.\n' +
        `  --apply requires ${ATOMIC_UNIT_STAGE_ADMIN_URL_ENV}; sara_app cannot write this table.\n`
    )
    return
  }
  if (process.argv.includes('--promote-to')) {
    process.exitCode = await mainStageTransition(process.argv)
    return
  }
  const args = parseCompatibilityShadowWriteArgs(process.argv)
  const [{ closeDatabase, getDatabase }, { runWithDatabaseTenantContext }, runtimeModule] =
    await Promise.all([
      import('../config/database'),
      import('../services/DatabaseTenantContext'),
      import('../services/atomic-units/AtomicUnitProductionRuntime'),
    ])
  let exitCode = 0
  try {
    await runWithDatabaseTenantContext(
      {
        tenantId: args.tenantId,
        userId: args.userId,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      async () => {
        const db = getDatabase()
        exitCode = await runCompatibilityShadowWrite(
          {
            readContext: (input) => readContextFromDatabase(db, input),
            runtime: () => {
              const projection = runtimeModule.getAtomicUnitProductionRuntime(db).projection
              if (!projection) {
                throw new Error('The Atomic Unit projection runtime is not composed on this host.')
              }
              return projection as never
            },
            write: (line) => process.stdout.write(line),
          },
          args
        )
      }
    )
  } finally {
    await closeDatabase().catch(() => undefined)
  }
  process.exitCode = exitCode
}

const isEntrypoint = process.argv[1]
  ?.replaceAll('\\', '/')
  .endsWith('/atomic-units-compatibility-shadow-write.ts')
if (isEntrypoint) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`)
    process.exit(1)
  })
}
