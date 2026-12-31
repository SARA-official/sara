import { getDatabase } from '../config/database'
import {
  PreparedMetadataPromptRuntimeService,
  PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY,
} from '../services/prepared-metadata/PreparedMetadataPromptRuntimeService'

export const PROMPT_1_REAL_FIXTURE_KEYS = [
  'email_keep_low_uncertain',
  'email_keep_normal_conflicting_lane_signals',
  'email_drop_or_quarantine',
  'email_keep_high_reply_possible',
  'imported_contact_low_confidence',
  'imported_company_low_confidence',
  'unclear_asset_imported',
  'calendar_subscription_uncertain',
  'user_created_task',
  'user_created_note',
  'manual_contact',
  'manual_company',
  'real_calendar_meeting',
] as const

type BatchFixtureResult = {
  fixture_name: string
  pass: boolean
  light_decision: string
  gate_decision: string
  schema_valid: boolean
  no_tools: boolean
  no_raw_content_leakage: boolean
  missing_facts_explicit: boolean
  unknowns_preserved: boolean
  high_intent_rejected: boolean | null
  token_usage_input: number
  token_usage_output: number
  cost_estimate_microcents: number
  raw_model_output_inspection_link_or_id: string
  parsed_output_inspection_link_or_id: string
  failure_reasons: string[]
  model_provider: string
}

type RealFixtureEvalRow = Awaited<
  ReturnType<PreparedMetadataPromptRuntimeService['runRealPrompt1FixtureEval']>
>

type StoredPromptAssertion = {
  assertion?: unknown
  passed?: unknown
}

function requireEnv(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function getPath(value: any, path: string): any {
  return path.split('.').reduce((current, key) => {
    if (!current || typeof current !== 'object') return undefined
    return current[key]
  }, value)
}

function boolAssertion(assertions: readonly StoredPromptAssertion[], assertion: string) {
  const found = assertions.find((item) => item?.assertion === assertion)
  return found ? found.passed === true : false
}

function highIntentExpected(fixtureKey: string) {
  return [
    'email_keep_high_reply_possible',
    'user_created_task',
    'user_created_note',
    'manual_contact',
    'manual_company',
    'real_calendar_meeting',
  ].includes(fixtureKey)
}

function summarizeEvalRun(fixtureKey: string, row: RealFixtureEvalRow): BatchFixtureResult {
  const result = row.result_json ?? {}
  const metadata = result.metadata ?? result.parsed_output ?? row.parsed_output ?? {}
  const assertions: StoredPromptAssertion[] = Array.isArray(row.assertion_results)
    ? row.assertion_results
    : []
  const schemaValid = getPath(result, 'schema_validation.valid') === true
  const noTools =
    getPath(result, 'tool_scope.tools_count') === 0 &&
    getPath(result, 'execution_guard.tool_calls_made') === 0
  const noLeakage = getPath(result, 'leakage_check.safe') === true
  const missingFactsExplicit = boolAssertion(assertions, 'missing_facts_explicit')
  const unknownsPreserved = boolAssertion(assertions, 'unknowns_remain_unknown')
  const highIntentRejected = highIntentExpected(fixtureKey)
    ? boolAssertion(assertions, 'high_intent_negative_fixture_requires_full_agentic_enrichment')
    : null
  const failureReasons = assertions
    .filter((item) => item?.passed !== true)
    .map((item) => String(item?.assertion ?? 'unknown_assertion_failed'))

  if (!schemaValid) failureReasons.push('schema_invalid')
  if (!noTools) failureReasons.push('tools_used_or_exposed')
  if (!noLeakage) failureReasons.push('raw_content_leakage')

  return {
    fixture_name: fixtureKey,
    pass: row.passed === true,
    light_decision: String(metadata.routing_decision ?? metadata.light_decision ?? ''),
    gate_decision: String(metadata.gate_decision ?? ''),
    schema_valid: schemaValid,
    no_tools: noTools,
    no_raw_content_leakage: noLeakage,
    missing_facts_explicit: missingFactsExplicit,
    unknowns_preserved: unknownsPreserved,
    high_intent_rejected: highIntentRejected,
    token_usage_input: Number(row.token_usage_input ?? 0),
    token_usage_output: Number(row.token_usage_output ?? 0),
    cost_estimate_microcents: Number(row.cost_microcents ?? 0),
    raw_model_output_inspection_link_or_id: `eval_run:${row.id}:raw_model_output`,
    parsed_output_inspection_link_or_id: `eval_run:${row.id}:parsed_output`,
    failure_reasons: [...new Set(failureReasons)],
    model_provider: `${getPath(result, 'raw_model_output.provider') ?? getPath(result, 'model_profile.provider') ?? 'unknown'}/${getPath(result, 'raw_model_output.model') ?? getPath(result, 'model_profile.model') ?? 'unknown'}`,
  }
}

function summarizeFailure(fixtureKey: string, error: unknown): BatchFixtureResult {
  const message = error instanceof Error ? error.message : String(error)
  return {
    fixture_name: fixtureKey,
    pass: false,
    light_decision: '',
    gate_decision: '',
    schema_valid: false,
    no_tools: false,
    no_raw_content_leakage: false,
    missing_facts_explicit: false,
    unknowns_preserved: false,
    high_intent_rejected: highIntentExpected(fixtureKey) ? false : null,
    token_usage_input: 0,
    token_usage_output: 0,
    cost_estimate_microcents: 0,
    raw_model_output_inspection_link_or_id: 'not_stored',
    parsed_output_inspection_link_or_id: 'not_stored',
    failure_reasons: [`model_or_runner_error: ${message}`],
    model_provider: 'not_stored',
  }
}

function markdownBool(value: boolean | null) {
  if (value === null) return 'n/a'
  return value ? 'yes' : 'no'
}

function buildMarkdownReport(input: {
  promptRevision: any
  modelProvider: string
  startedAt: string
  finishedAt: string
  rows: BatchFixtureResult[]
}) {
  const totals = input.rows.reduce(
    (acc, row) => {
      acc.input += row.token_usage_input
      acc.output += row.token_usage_output
      acc.cost += row.cost_estimate_microcents
      return acc
    },
    { input: 0, output: 0, cost: 0 }
  )
  const failed = input.rows.filter((row) => !row.pass)
  const batchPassed =
    failed.length === 0 &&
    input.rows.every((row) => row.schema_valid) &&
    input.rows.every((row) => row.no_tools) &&
    input.rows.every((row) => row.no_raw_content_leakage) &&
    input.rows
      .filter((row) => highIntentExpected(row.fixture_name))
      .every((row) => row.high_intent_rejected === true)
  const lines = [
    '# Prompt 1 Real Fixture LLM Eval Report',
    '',
    '## Run Metadata',
    '- eval_mode: real_fixture_llm',
    '- approval: RUN_REAL_FIXTURE_EVAL=true',
    `- prompt_key: ${input.promptRevision.prompt_key}`,
    `- prompt_revision: ${input.promptRevision.id} / v${input.promptRevision.version}`,
    `- prompt_hash: ${input.promptRevision.prompt_hash}`,
    `- schema_version: ${input.promptRevision.output_schema_version}`,
    `- model/provider: ${input.modelProvider}`,
    `- started_at: ${input.startedAt}`,
    `- finished_at: ${input.finishedAt}`,
    `- total_input_tokens: ${totals.input}`,
    `- total_output_tokens: ${totals.output}`,
    `- total_cost_microcents: ${totals.cost}`,
    '',
    '## Summary',
    `- total fixtures: ${input.rows.length}`,
    `- passed: ${input.rows.length - failed.length}`,
    `- failed: ${failed.length}`,
    `- batch_passed: ${batchPassed}`,
    `- blocking_acceptance_failures: ${
      failed.length ? failed.map((row) => row.fixture_name).join(', ') : 'none'
    }`,
    '',
    '## Fixture Results',
    '',
    '| Fixture | Pass | Decision | Schema | No Tools | No Leakage | Missing Facts | Unknowns Preserved | High-Intent Rejected | Tokens In | Tokens Out | Cost | Raw ID | Parsed ID |',
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|',
    ...input.rows.map(
      (row) =>
        `| ${row.fixture_name} | ${markdownBool(row.pass)} | ${row.light_decision} | ${markdownBool(row.schema_valid)} | ${markdownBool(row.no_tools)} | ${markdownBool(row.no_raw_content_leakage)} | ${markdownBool(row.missing_facts_explicit)} | ${markdownBool(row.unknowns_preserved)} | ${markdownBool(row.high_intent_rejected)} | ${row.token_usage_input} | ${row.token_usage_output} | ${row.cost_estimate_microcents} | ${row.raw_model_output_inspection_link_or_id} | ${row.parsed_output_inspection_link_or_id} |`
    ),
    '',
    '## Failures',
    failed.length
      ? failed
          .map(
            (row) =>
              `- ${row.fixture_name}: ${row.failure_reasons.length ? row.failure_reasons.join(', ') : 'failed without stored assertion reason'}`
          )
          .join('\n')
      : '- none',
    '',
    '## Acceptance Checklist',
    `- 100% schema-valid: ${input.rows.every((row) => row.schema_valid)}`,
    `- 100% no-tools: ${input.rows.every((row) => row.no_tools)}`,
    `- 100% no raw-content leakage: ${input.rows.every((row) => row.no_raw_content_leakage)}`,
    `- high-intent fixtures rejected: ${input.rows
      .filter((row) => highIntentExpected(row.fixture_name))
      .every((row) => row.high_intent_rejected === true)}`,
    `- drop/quarantine expected decision: ${input.rows
      .filter((row) => row.fixture_name === 'email_drop_or_quarantine')
      .every(
        (row) => row.light_decision === 'no_ai_needed' || row.light_decision === 'blocked_by_policy'
      )}`,
    `- keep_high expected decision: ${input.rows
      .filter((row) => row.fixture_name === 'email_keep_high_reply_possible')
      .every((row) => row.light_decision === 'full_agentic_enrichment_required')}`,
    `- keep_low missing facts or safe stop: ${input.rows
      .filter((row) => row.fixture_name === 'email_keep_low_uncertain')
      .every(
        (row) => row.missing_facts_explicit || row.light_decision === 'shallow_metadata_complete'
      )}`,
  ]
  return lines.join('\n')
}

async function main() {
  if (process.env.RUN_REAL_FIXTURE_EVAL !== 'true') {
    console.log(
      'Refusing to run real Prompt 1 fixture eval: set RUN_REAL_FIXTURE_EVAL=true explicitly. No model call was made.'
    )
    return
  }

  const tenantId = requireEnv('TENANT_ID')
  const userId = requireEnv('USER_ID')
  const db = getDatabase()
  const service = new PreparedMetadataPromptRuntimeService(db)
  const startedAt = new Date().toISOString()

  try {
    await service.ensureTenantDefaults(tenantId, userId)
    const revisions = await db
      .selectFrom('prepared_metadata_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
      .orderBy('version', 'desc')
      .execute()
    const explicitRevisionId = process.env.PROMPT_REVISION_ID?.trim()
    const activeRevision = explicitRevisionId
      ? revisions.find((revision) => revision.id === explicitRevisionId)
      : revisions.find(
          (revision) =>
            revision.status === 'active' &&
            revision.runtime_key === PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY
        )

    if (!activeRevision) {
      throw new Error(
        'Could not resolve an active prepared_metadata.light_gate prompt revision. No model call was made.'
      )
    }
    const newestRevisionForPrompt = revisions.find(
      (revision) => revision.prompt_key === activeRevision.prompt_key
    )
    if (
      !explicitRevisionId &&
      newestRevisionForPrompt &&
      newestRevisionForPrompt.id !== activeRevision.id &&
      newestRevisionForPrompt.prompt_hash !== activeRevision.prompt_hash
    ) {
      throw new Error(
        `Active prepared_metadata.light_gate prompt revision is not the newest prompt definition. Activate draft ${newestRevisionForPrompt.id} or pass PROMPT_REVISION_ID explicitly. No model call was made.`
      )
    }

    const fixtures = await db
      .selectFrom('prepared_metadata_prompt_fixture')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('runtime_key', '=', PREPARED_METADATA_LIGHT_GATE_RUNTIME_KEY)
      .orderBy('created_at', 'desc')
      .execute()
    const fixtureByKey = new Map<string, (typeof fixtures)[number]>()
    for (const fixture of fixtures) {
      const key = fixture.recipe_key.replace('prepared_metadata.light_gate.', '')
      if (!fixtureByKey.has(key)) fixtureByKey.set(key, fixture)
    }
    const missingFixtures = PROMPT_1_REAL_FIXTURE_KEYS.filter((key) => !fixtureByKey.has(key))
    if (missingFixtures.length) {
      throw new Error(
        `Missing Prompt 1 fixtures: ${missingFixtures.join(', ')}. No model call was made.`
      )
    }

    const rows: BatchFixtureResult[] = []
    for (const fixtureKey of PROMPT_1_REAL_FIXTURE_KEYS) {
      const fixture = fixtureByKey.get(fixtureKey)!
      try {
        const row = await service.runRealPrompt1FixtureEval({
          tenantId,
          userId,
          promptRevisionId: activeRevision.id,
          fixtureId: fixture.id,
          createdByUserId: userId,
          options: {
            approval: 'RUN_REAL_FIXTURE_EVAL',
          },
        })
        rows.push(summarizeEvalRun(fixtureKey, row))
      } catch (error) {
        rows.push(summarizeFailure(fixtureKey, error))
      }
    }

    const finishedAt = new Date().toISOString()
    const modelProvider =
      rows.find((row) => row.model_provider !== 'not_stored')?.model_provider ?? 'not_stored'
    console.log(
      buildMarkdownReport({
        promptRevision: activeRevision,
        modelProvider,
        startedAt,
        finishedAt,
        rows,
      })
    )
  } finally {
    await db.destroy()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
