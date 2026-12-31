import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS } from './schemaReadiness'

/**
 * The canonical runtime may only write columns that actually exist.
 *
 * This suite exists because of a specific outage. Wiring that landed on 2026-08-14 made the loop's
 * **unconditional** path write and read P06/P07/P08 durable columns that were applied nowhere, so
 * `createRunRecord` threw `column "lease_owner" of relation "agent_session_run" does not exist` on
 * every invocation and no `agent_session_run` row was created on `dev` for three days (TD-034).
 * `1730b9601` withdrew those writes; E08 Phase B restored them behind the durability readiness gate.
 *
 * ## What changed on 2026-09-15, and what did not
 *
 * The Schema-V1 cutover applied 67 of the 74 durable-runtime requirements. Three of the sets below
 * are therefore **wider** than the version of this file written during the withdrawal: the three
 * `agent_session_run.lease_*` columns and all seven `agent_session_step` durability columns are
 * applied and no longer forbidden. The doc comment that used to say the durable schema "is not
 * applied anywhere" was true when it was written and is false now.
 *
 * What did NOT change is `agent_session_event`: its five envelope columns
 * (`event_id`, `sequence`, `step_id`, `expected_next_within_ms`, `occurred_at`) are still missing,
 * pending the E08 Phase A migration. So the emitter's durable branch still names columns the
 * database does not have, and the second half of this suite — that no such write is reachable
 * without the readiness gate — is the half doing real work today.
 *
 * ## Provenance of the three sets
 *
 * Read from the live database on 2026-09-18, not copied from a migration — pinning the database is
 * the point, and a migration file is a claim about the database, not the database:
 *
 * ```sql
 * select table_name, column_name from information_schema.columns
 *  where table_schema = 'public'
 *    and table_name in ('agent_session_run', 'agent_session_event', 'agent_session_step')
 *  order by table_name, ordinal_position;
 * ```
 *
 * If a migration genuinely adds a column, add it here in the same change — that is the point of the
 * pin.
 */

const RUNTIME_DIR = __dirname

/** `agent_session_run`, as applied. The three `lease_*` columns are applied since 2026-09-15. */
const APPLIED_AGENT_SESSION_RUN_COLUMNS = new Set([
  'id',
  'session_id',
  'tenant_id',
  'run_type',
  'execution_mode',
  'decision_state_before',
  'decision_state_after',
  'stop_reason',
  'prompt_hash',
  'policy_id',
  'model_id',
  'tool_scope_hash',
  'action_log_id',
  'cumulative_prompt_tokens',
  'cumulative_completion_tokens',
  'executed_action_count',
  'error_json',
  'started_at',
  'finished_at',
  'created_at',
  'updated_at',
  'agent_loop_version',
  'tool_scope_snapshot_json',
  'chat_turn_id',
  'ingress_environment',
  'ingress_release_sha',
  'last_worker_environment',
  'last_worker_release_sha',
  'lease_owner',
  'lease_expires_at',
  'lease_generation',
])

/**
 * `agent_session_event`, as applied — still the legacy seven. The envelope columns below are the
 * outstanding seven of the 74 requirements and are the subject of E08 Phase A.
 */
const APPLIED_AGENT_SESSION_EVENT_COLUMNS = new Set([
  'id',
  'session_id',
  'tenant_id',
  'run_id',
  'event_type',
  'event_payload',
  'created_at',
])

const PENDING_AGENT_SESSION_EVENT_ENVELOPE_COLUMNS = [
  'event_id',
  'sequence',
  'step_id',
  'expected_next_within_ms',
  'occurred_at',
]

/** `agent_session_step`, as applied. The seven durability columns are applied since 2026-09-15. */
const APPLIED_AGENT_SESSION_STEP_COLUMNS = new Set([
  'id',
  'session_id',
  'run_id',
  'tenant_id',
  'step_index',
  'tool_call_id',
  'tool_key',
  'handler_kind',
  'input_json',
  'normalized_input_json',
  'result_json',
  'result_status',
  'latency_ms',
  'action_log_id',
  'error_json',
  'created_at',
  'token_usage_input',
  'token_usage_output',
  'attempt',
  'input_hash',
  'status',
  'checkpoint_json',
  'started_at',
  'completed_at',
  'core_engine_idempotency_key',
])

const LEASE_COLUMNS = ['lease_owner', 'lease_expires_at', 'lease_generation'] as const

function readRuntimeSource(file: string): string {
  return readFileSync(join(RUNTIME_DIR, file), 'utf8')
}

/**
 * Strips comments so an explanatory note naming a withdrawn column cannot satisfy or break a pin.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** Body of the brace-balanced object literal that starts at `openIndex`. */
function objectLiteralBody(source: string, openIndex: number): string {
  let depth = 0
  let index = openIndex
  const bodyStart = index + 1
  for (; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  return source.slice(bodyStart, index)
}

/** Top-level keys of an object literal body. Nested object values are payloads, not columns. */
function literalKeys(body: string): string[] {
  const columns: string[] = []
  let nested = 0
  for (const line of body.split('\n')) {
    const match = /^\s*([a-z_][a-z0-9_]*)\s*:/i.exec(line)
    if (nested === 0 && match) columns.push(match[1]!)
    nested += (line.match(/[{[]/g) ?? []).length - (line.match(/[}\]]/g) ?? []).length
    if (nested < 0) nested = 0
  }
  return columns
}

/**
 * Every `.values({ ... })` literal that follows an `insertInto(table)`, in source order.
 *
 * Plural on purpose. The restored producers have a gated branch and a legacy branch, and a helper
 * that reads only the first insert would pin one of them and leave the other unwatched — the shape
 * of a negative assertion that goes vacuously green.
 */
function insertValueLiteralsFor(
  source: string,
  table: string
): Array<{ at: number; columns: string[]; body: string }> {
  const literals: Array<{ at: number; columns: string[]; body: string }> = []
  const anchorText = `.insertInto('${table}')`
  let anchor = source.indexOf(anchorText)
  while (anchor > -1) {
    const valuesStart = source.indexOf('.values({', anchor)
    expect(valuesStart, `no .values({ after insertInto('${table}')`).toBeGreaterThan(-1)
    const body = objectLiteralBody(source, source.indexOf('{', valuesStart))
    literals.push({ at: valuesStart, columns: literalKeys(body), body })
    anchor = source.indexOf(anchorText, anchor + anchorText.length)
  }
  expect(literals.length, `no insertInto('${table}') found`).toBeGreaterThan(0)
  return literals
}

/** Column lists of every raw `insert into <table> ( ... )` statement, in source order. */
function rawInsertColumnListsFor(
  source: string,
  table: string
): Array<{ at: number; columns: string[] }> {
  const statements: Array<{ at: number; columns: string[] }> = []
  const anchorText = `insert into ${table} (`
  let anchor = source.indexOf(anchorText)
  while (anchor > -1) {
    const open = source.indexOf('(', anchor)
    const close = source.indexOf(')', open)
    statements.push({
      at: anchor,
      columns: source
        .slice(open + 1, close)
        .split(',')
        .map((column) => column.trim())
        .filter(Boolean),
    })
    anchor = source.indexOf(anchorText, anchor + anchorText.length)
  }
  expect(statements.length, `no raw insert into ${table} found`).toBeGreaterThan(0)
  return statements
}

/** The slice of `source` belonging to one function declaration, up to the next top-level one. */
function functionBody(source: string, declaration: string): string {
  const start = source.indexOf(declaration)
  expect(start, `no declaration "${declaration}"`).toBeGreaterThan(-1)
  const next = source.indexOf('\nexport ', start + declaration.length)
  const alsoNext = source.indexOf('\nasync function ', start + declaration.length)
  const end = [next, alsoNext].filter((index) => index > -1).sort((a, b) => a - b)[0]
  return source.slice(start, end === undefined ? source.length : end)
}

describe('the canonical runtime writes only columns the applied schema has', () => {
  it('creates the run record with applied columns only', () => {
    const literals = insertValueLiteralsFor(
      stripComments(readRuntimeSource('loopLifecycle.ts')),
      'agent_session_run'
    )

    expect(literals).toHaveLength(1)
    for (const column of literals[0]!.columns) {
      expect(
        APPLIED_AGENT_SESSION_RUN_COLUMNS.has(column),
        `createRunRecord inserts "${column}", which is not an applied agent_session_run column`
      ).toBe(true)
    }
  })

  it('writes step rows with applied columns only, on both branches', () => {
    const statements = rawInsertColumnListsFor(
      stripComments(readRuntimeSource('stepRecovery.ts')),
      'agent_session_step'
    )

    // The gated durable statement and the legacy one. Both are read; neither may name a column the
    // database does not have.
    expect(statements).toHaveLength(2)
    for (const statement of statements) {
      expect(statement.columns.length).toBeGreaterThan(0)
      for (const column of statement.columns) {
        expect(
          APPLIED_AGENT_SESSION_STEP_COLUMNS.has(column),
          `the step writer inserts "${column}", which is not an applied agent_session_step column`
        ).toBe(true)
      }
    }
    // Non-vacuity: one of the two must actually be the durable shape, or this file is pinning two
    // copies of the legacy statement and would not notice the durable one disappearing.
    expect(statements.some((statement) => statement.columns.includes('checkpoint_json'))).toBe(true)
  })

  it('keeps the duplicate-dispatch guard on both branches, whose unique index IS applied', () => {
    // `idx_agent_session_step_run_tool_call` comes from
    // supabase/migrations/20260404120000_create_agent_runtime_runs_steps.sql, so this protection
    // never depends on the durability gate and must be on the durable statement too.
    const source = stripComments(readRuntimeSource('stepRecovery.ts'))
    const guards = source.split('on conflict (run_id, tool_call_id) do nothing').length - 1
    expect(guards).toBe(2)
  })
})

describe('a write that needs an unapplied column is reachable only through the gate', () => {
  it('writes the event envelope only on the durability branch', () => {
    // The five envelope columns are the outstanding half of the 74 requirements. Until the Phase A
    // migration lands, naming them on the unconditional path is the 2026-08-17 outage verbatim.
    const source = stripComments(readRuntimeSource('emitRuntimeEvent.ts'))
    const literals = insertValueLiteralsFor(source, 'agent_session_event')
    expect(literals).toHaveLength(2)

    const legacyBranch = source.indexOf('if (!durabilityReady) {')
    expect(legacyBranch).toBeGreaterThan(-1)
    const gateVerdict = source.indexOf('isAgentRuntimeDurabilityReady')
    expect(gateVerdict).toBeGreaterThan(-1)
    expect(gateVerdict).toBeLessThan(legacyBranch)

    const legacy = literals.find((literal) =>
      literal.columns.every((column) => APPLIED_AGENT_SESSION_EVENT_COLUMNS.has(column))
    )
    const durable = literals.find((literal) => literal !== legacy)
    expect(legacy, 'no insert restricted to the applied seven-column shape').toBeDefined()
    expect(durable, 'no envelope insert at all — the restore is gone, not gated').toBeDefined()

    // The legacy insert sits inside the `!durabilityReady` branch; the envelope insert after it.
    expect(legacy!.at).toBeGreaterThan(legacyBranch)
    expect(durable!.at).toBeGreaterThan(legacy!.at)

    for (const column of PENDING_AGENT_SESSION_EVENT_ENVELOPE_COLUMNS) {
      expect(legacy!.columns).not.toContain(column)
      expect(durable!.columns).toContain(column)
    }
  })

  it('declares every envelope column it writes as a gate requirement', () => {
    // A branch gated on a census that does not check the columns the branch writes would open on an
    // incomplete schema and then throw 42703 anyway. This joins the two lists so neither can drift.
    const required = Object.keys(AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS.agent_session_event)
    for (const column of PENDING_AGENT_SESSION_EVENT_ENVELOPE_COLUMNS) {
      expect(required, `the readiness census does not require "${column}"`).toContain(column)
    }
  })

  it('persists the run lease only through a readiness-gated extension', () => {
    // `createRunRecord`'s `.values({ ... })` is pinned above against the applied column set, which
    // a spread can bypass. So the spread itself is pinned: there may be exactly one, it must be the
    // lease extension, and that extension must be the false branch of the readiness verdict.
    const source = stripComments(readRuntimeSource('loopLifecycle.ts'))
    const literal = insertValueLiteralsFor(source, 'agent_session_run')[0]!

    const spreads = literal.body.match(/\.\.\.[A-Za-z_$][\w$]*/g) ?? []
    expect(spreads).toEqual(['...durableLeaseColumns'])

    const declaration = source.indexOf('const durableLeaseColumns')
    expect(declaration).toBeGreaterThan(-1)
    const extension = source.slice(declaration, literal.at)
    expect(extension).toContain('isAgentRuntimeDurabilityReady')
    expect(extension).toMatch(/\?\s*\{/)
    expect(extension).toMatch(/:\s*\{\}/)
    for (const column of LEASE_COLUMNS) {
      expect(extension).toContain(`${column}:`)
    }
  })

  it('gates the step writer and its row lock on the same verdict', () => {
    const source = stripComments(readRuntimeSource('stepRecovery.ts'))

    // The row lock's lease predicate, the durable INSERT and the durable settle all branch on one
    // resolved verdict rather than each asking separately — two verdicts inside one transaction
    // could disagree and write half a durable row.
    expect(source).toContain('isAgentRuntimeDurabilityReady')
    const lock = functionBody(source, 'async function lockForegroundRunLease')
    expect(lock).toContain('if (durabilityReady) {')
    expect(lock.indexOf('if (durabilityReady) {')).toBeLessThan(lock.indexOf("'lease_owner'"))
    expect(source).toMatch(/const durabilityReady = await isAgentRuntimeDurabilityReady/)
  })
})

describe('no producer on the turn path fences unconditionally on a lease column', () => {
  /**
   * Widened by the L1 reply-finalization cut, and this is the interesting half of that change.
   *
   * The terminal update this rule was written about -- `updateRunStopState` -- moved to
   * `runtime/run/sessionRunState.ts`. Read against `loop.ts` alone the rule did not break; it went
   * **vacuously green**, because a "must not contain" assertion is satisfied for free the moment
   * its subject leaves the file it reads. Nothing turns red when a negative pin is disarmed, which
   * is why this has to enumerate the consumer population rather than watch for failures.
   *
   * The rule survives E08 Phase B unchanged, and that is deliberate: the restored lease predicates
   * live in `runTerminalGuards.ts` behind an explicit `leaseFence` parameter, so these five files
   * still name no lease column at all. A predicate written back inline here would be unreachable
   * for the gate and would be the outage again.
   */
  it('keeps every lease column out of the five files that carry a run or session query', () => {
    const source = [
      stripComments(readRuntimeSource('loop.ts')),
      stripComments(readRuntimeSource('loopLifecycle.ts')),
      stripComments(readRuntimeSource('run/sessionRunState.ts')),
      stripComments(readRuntimeSource('run/terminalEvents.ts')),
      stripComments(
        readFileSync(join(RUNTIME_DIR, '../sources/chat/replyFinalization.ts'), 'utf8')
      ),
    ].join('\n')

    expect(source).not.toMatch(/\.where\(\s*'lease_(owner|generation|expires_at)'/)
    expect(source).not.toMatch(/'lease_(owner|generation|expires_at)'\s*,\s*\n?\s*'/)
    expect(source).not.toContain("'lease_expires_at',")
  })

  it('reaches the guard module lease predicates only through a non-null fence', () => {
    // `runTerminalGuards.ts` is where the predicate is allowed to live, so here the pin is
    // positional rather than absolute: in both guards the fence must be resolved before any lease
    // column is named, and the caller must derive that fence from the readiness verdict.
    const guards = stripComments(readRuntimeSource('runTerminalGuards.ts'))
    for (const declaration of [
      'export async function writeRunTerminalState',
      'export async function readRunCancellationState',
    ]) {
      const body = functionBody(guards, declaration)
      const firstLeaseColumn = body.search(/'lease_(owner|generation|expires_at)'/)
      expect(firstLeaseColumn, `${declaration} names no lease column at all`).toBeGreaterThan(-1)
      const fenceResolved = body.indexOf('params.leaseFence ?? null')
      expect(fenceResolved).toBeGreaterThan(-1)
      expect(fenceResolved).toBeLessThan(firstLeaseColumn)
    }

    for (const [file, declaration] of [
      ['run/sessionRunState.ts', 'export async function updateRunStopState'],
      ['loopLifecycle.ts', 'async function throwIfRunCancelled'],
    ] as const) {
      const body = functionBody(stripComments(readRuntimeSource(file)), declaration)
      expect(body).toContain('isAgentRuntimeDurabilityReady')
      expect(body).toMatch(/leaseFence: durabilityReady\s*\n?\s*\?/)
      expect(body).toContain(': null')
    }
  })

  it('starts the lease renewal timer only when the gate is open', () => {
    // A renewal timer against unapplied columns throws on every tick and marks the run as having
    // lost a lease it never held, which is why the withdrawal deleted it rather than fixing it.
    const source = stripComments(readRuntimeSource('loop.ts'))
    const gate = source.indexOf('if (await isAgentRuntimeDurabilityReady({ db })) {')
    const timer = source.indexOf('runLeaseTimer = setInterval(')
    expect(gate).toBeGreaterThan(-1)
    expect(timer).toBeGreaterThan(gate)
  })

  it('never reads agent_session_wait while emitting an event', () => {
    // Open question 6.2 of the E08 design: the withdrawn `expectedNextWithinMsForSession` ran this
    // read inside every single emit — including the `run.started` every turn produces — and only
    // the pure, database-free derivation was restored. The relation is applied now, so this pin is
    // no longer about a missing table; it is about not putting a per-event scan back on the hot
    // path without a consumer that needs it.
    expect(stripComments(readRuntimeSource('emitRuntimeEvent.ts'))).not.toContain(
      'agent_session_wait'
    )
  })
})
