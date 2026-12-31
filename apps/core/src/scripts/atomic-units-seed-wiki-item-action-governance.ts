import { SARA_OWNER_TENANT_ID } from '../config/ownerTenant'
import { CHAT_NOTE_RETIREMENT_SCOPE } from '../services/atomic-units/ChatNoteRetractionPolicy'
import { resolve } from 'node:path'

import dotenv from 'dotenv'

import { tenantContextProof } from '../config/tenant-context-pool'
import { OWN_STATEMENT_WITHDRAWAL_FAMILIES, OWN_STATEMENT_WITHDRAWAL_REVISION,
  OWN_RUN_FACT_WITHDRAWAL_REVISION, OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION,
  OWN_SOURCE_FACT_CORRECTION_REVISION, OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION,
  CHAT_AGREEMENT_CORRECTION_REVISION, CHAT_AGREEMENT_CORRECTION_REVERT_REVISION } from '../services/atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'

import { ATOMIC_LABEL_KEYS } from '../services/atomic-units/AtomicLabelRegistry'
import {
  WIKI_ITEM_ACTION_CONSUMER_ID,
  WIKI_ITEM_ACTION_PROFILE_ID,
  WIKI_ITEM_ACTION_SOURCE_CLASS,
} from '../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
  canonicalJson,
  isObjectWikiExcludedLabel,
  sha256Hex,
} from '../services/semantic-memory/wiki/ObjectWikiProjectionContracts'

/**
 * Report-first seed of the AU7 governance decisions the wiki item actions (confirm / correct /
 * withdraw, design docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md sections E/F) need for
 * one tenant..
 *
 * `AtomicUnitGovernedActionCoordinator` requires, per governed action, an EXACT-match decision in
 * `public.atomic_unit_au7_governance_decision` over the eight scope dimensions
 * (tenant, consumer, object_family, profile, label_key, source_class, capability, version) with
 * stage >= canary, enabled, `governed_update` allowed, and a 64-hex evidence hash
 * (`requireAtomicUnitAu7Decision`). There is no wildcard label: one row per label key.
 *
 * The seeded set is selected from the canonical label registry: every eligible `email.*`
 * and `person.*` label, plus the exact registered chat statement labels below. User-stated
 * chat units remain withdrawable even when the wiki omits ephemeral work state from display.
 * The original two families were measured
 * 2026-09-05 on the shared dev database: 8 email.* + 4 person.* label keys on contact /
 * email_thread subjects, an internal task thread rollup. All use `object_family 'contact'`. Existing
 * email/person wiki exclusions remain; chat display exclusions do not block withdrawal.
 * Initiative pages are deliberately NOT seeded: zero
 * initiative-subject units exist and their actions stay fail-closed until decided.
 *
 * Writer boundary: `sara_app` holds SELECT only on the decision table (RLS forced, owner
 * `postgres` with BYPASSRLS), so REPORT mode reads through the sara_platform_admin login role
 * using PLATFORM_ADMIN_DATABASE_URL while --live requires a privileged
 * connection string in SARA_AU7_SEED_ADMIN_DATABASE_URL and an explicit owner-authorization
 * reference. Never a raw `decision_sequence` or `id`: `decision_sequence` is GENERATED ALWAYS
 * and `id` defaults. Idempotent through the `(scope..., decision_revision)` unique constraint
 * with ON CONFLICT DO NOTHING.
 *
 * Revert is append-only, mirroring the migration's own down path: --revert inserts superseding
 * `disabled/enabled=false` rows under a new decision revision; nothing is ever deleted.
 *
 * The separate `--relation-candidate` mode plans one exact relationship producer scope at shadow
 * only. It takes the four source/target-derived scope axes explicitly, keeps consumer/capability
 * constants server-owned, requires the expected latest decision ID (`none` when absent), and
 * appends only after a locked latest-ID compare-and-set. Report mode is read-only; live mode uses
 * the same privileged connection and real owner-authorization reference as the wiki mode.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/atomic-units-seed-wiki-item-action-governance.ts \
 *     --tenant <uuid> [--live --authorized-by <ledger event id>] [--revert]
 *   pnpm exec tsx src/scripts/atomic-units-seed-wiki-item-action-governance.ts \
 *     --relation-candidate --tenant <uuid> --object-family <value> --profile <value> \
 *     --label <value> --source-class <value> --expected-current-decision-id <none|uuid>
 *
 * --chat-notes selects only sara.chat_note / chat_thread in the selected tenant, with the
 * dedicated SARA-note deletion guard. It never grants owner-statement/content authority.
 * --user-memory retains its five existing memory scopes and adds missing exact registry-label /
 * supported-subject scopes for own-chat-statement withdrawal only. The canonical SemanticAdapter
 * proves source authorship under locks for the added policy; no confirm/correct/promotion grant.
 * Existing scope decisions, including disabled decisions, are preserved. --user-memory --revert
 * disables only the added own-statement policy; it never disables the five pre-existing scopes.
 * Disable those additions before reverting the server guard, never in the opposite order.
 * --thread-memory selects chat.source_fact on chat_thread plus the existing eligible email/person
 * labels on email_thread, for the selected tenant (DM authorization 2026-10-28 03:15Z).
 * --thread-rule selects ONLY chat.stable_constraint on chat_thread for the selected tenant
 * (Planer/DM authorization 2026-10-29 16:52Z). No arbitrary family/label flags.
 * The ordinary report/live/revert implementation, evidence hash, and append-only write path apply.
 * --own-run-facts upgrades ONLY enabled canary/default own-chat-statement-v1 chat.source_fact
 * scopes to the separate own-chat-and-run-fact revision. Missing, disabled and unrelated decisions
 * are preserved. --revert appends the original own-chat-only semantics under a new revision.
 * Activate only after the new server guard is live. The revert alias also requires that guard;
 * disable the wiki-edit rollout before rolling server code back to a version that does not
 * recognize these revisions. An already superseded revision is never reactivated; a new
 * authorization/revision is needed.
 * --own-source-fact-corrections upgrades only the selected tenant's enabled user/chat.source_fact
 * own-run-fact withdrawal decision to bounded owner correction plus withdrawal/restoration.
 * No other family, tenant or label is selected. The new server guard must be live first.
 * --revert appends a separate withdrawal-only revision; it never reactivates an older revision.
 *
 * Zero provider calls in every mode.
 */
// Hosted rollout authorizations name the original workspace. On a self-hosted
// installation the operator targets the local workspace named by --tenant.
function operatorWorkspace(tenantId: string): boolean {
  return process.env.SARA_DEPLOYMENT_MODE === 'foss' || tenantId === SARA_OWNER_TENANT_ID
}

const ADMIN_URL_ENV = 'SARA_AU7_SEED_ADMIN_DATABASE_URL'
const REPORT_URL_ENV = 'PLATFORM_ADMIN_DATABASE_URL'
const SEED_DECISION_REVISION = 'wiki-item-actions-operator-activation-v1'
const REVERT_DECISION_REVISION = 'wiki-item-actions-operator-revert-v1'
const EVIDENCE_SCHEMA = 'sara.wiki-item-action-au7-operator-evidence.v1'
const WIKI_ACTION_LABEL_PREFIXES = ['email.', 'person.'] as const
// AtomicLabelRegistry chat() definitions: explicit user evidence, including contact subjects.
// Exact keys only: future chat labels need a deliberate operator eligibility decision.
const CHAT_STATEMENT_ACTION_LABEL_KEYS = [
  'chat.current_goal',
  'chat.confirmed_decision',
  'chat.user_correction',
  'chat.rejected_option',
  'chat.open_question',
  'chat.active_object',
  'chat.stable_constraint',
  'chat.commitment',
  'chat.pending_action',
  'chat.terminology',
  'chat.source_fact',
] as const
const OBJECT_FAMILY = 'contact'
// Closed authorization scope for the user and SARA memory item-action consumer.
// No wildcard or future registry label is admitted by this mode.
const USER_MEMORY_ACTION_SCOPES = [
  { label_key: 'user.communication_preference', object_family: 'user' },
  { label_key: 'user.terminology_preference', object_family: 'user' },
  { label_key: 'user.scheduling_preference', object_family: 'user' },
  { label_key: 'user.weekly_priority', object_family: 'user' },
  { label_key: 'sara.working_note', object_family: 'tenant' },
] as const
const RELATION_CANDIDATE_CONSUMER_ID = 'atomic-unit-relation-candidate'
const RELATION_CANDIDATE_CAPABILITY_ID = 'atomic-units.relation-candidate'
const RELATION_CANDIDATE_CAPABILITY_VERSION = '1.0.0'

interface PlannedDecision {
  readonly object_family: string
  readonly label_key: string
  readonly stage: 'canary' | 'default' | 'disabled'
  readonly enabled: boolean
  readonly decision_revision: string
  readonly allowed_operations: readonly string[]
  readonly evidence_hash: string | null
  readonly evidence_json: Record<string, unknown> | null
  readonly ownStatementOnly?: boolean
}

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function assertSingleOption(name: string): void {
  if (process.argv.filter((argument) => argument === name).length > 1) {
    throw new Error(`${name} may be supplied only once.`)
  }
}

function isUuid(value: string | null): value is string {
  return (
    value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
  )
}

export function wikiItemActionGovernanceLabelKeys(): readonly string[] {
  return ATOMIC_LABEL_KEYS.filter(
    (key) =>
      CHAT_STATEMENT_ACTION_LABEL_KEYS.some((label) => key === label) ||
      (WIKI_ACTION_LABEL_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
        !isObjectWikiExcludedLabel(key))
  ).sort()
}

function planDecisions(input: {
  readonly tenantId: string
  readonly revert: boolean
  readonly authorizedBy: string
  readonly userMemory: boolean
  readonly threadMemory: boolean
  readonly threadRule: boolean
  readonly chatNotes: boolean
}): readonly PlannedDecision[] {
  // The hosted retract rollout is explicitly limited to the owner tenant. No arbitrary family/label flags.
  if ((input.threadMemory || input.threadRule || input.chatNotes) && !operatorWorkspace(input.tenantId)) {
    throw new Error('Thread memory action modes are authorized only for the owner tenant.')
  }
  const scopes = input.chatNotes
    ? [{ label_key: CHAT_NOTE_RETIREMENT_SCOPE.label_key, object_family: CHAT_NOTE_RETIREMENT_SCOPE.object_family }]
    : input.threadRule
    ? [{ label_key: 'chat.stable_constraint', object_family: 'chat_thread' }]
    : input.threadMemory
    ? [
        {label_key: 'chat.source_fact', object_family: 'chat_thread'},
        ...wikiItemActionGovernanceLabelKeys()
          .filter(key => WIKI_ACTION_LABEL_PREFIXES.some(prefix => key.startsWith(prefix)))
          .map(label_key => ({label_key, object_family: 'email_thread'})),
      ]
    : input.userMemory
    ? [...USER_MEMORY_ACTION_SCOPES, ...OWN_STATEMENT_WITHDRAWAL_FAMILIES.flatMap(object_family =>
        ATOMIC_LABEL_KEYS.filter(label_key => label_key !== 'sara.chat_note' && !USER_MEMORY_ACTION_SCOPES.some(legacy =>
          legacy.object_family === object_family && legacy.label_key === label_key))
          .map(label_key => ({ object_family, label_key }))) ]
    : wikiItemActionGovernanceLabelKeys().map((label_key) => ({
        label_key,
        object_family: OBJECT_FAMILY,
      }))
  for (const scope of scopes) {
    if (!ATOMIC_LABEL_KEYS.some((key) => key === scope.label_key)) {
      throw new Error(`Unregistered wiki action label: ${scope.label_key}`)
    }
  }
  return scopes.map(({ label_key: labelKey, object_family: objectFamily }) => {
    const ownStatementOnly = input.userMemory && !USER_MEMORY_ACTION_SCOPES.some(legacy =>
      legacy.object_family === objectFamily && legacy.label_key === labelKey)
    const revision = input.chatNotes ? CHAT_NOTE_RETIREMENT_SCOPE.decision_revision
      : ownStatementOnly ? OWN_STATEMENT_WITHDRAWAL_REVISION : SEED_DECISION_REVISION
    if (input.revert) {
      return {
        ownStatementOnly,
        label_key: labelKey,
        object_family: objectFamily,
        stage: 'disabled' as const,
        enabled: false,
        decision_revision: ownStatementOnly ? `${revision}-revert` : REVERT_DECISION_REVISION,
        allowed_operations: [],
        evidence_hash: null,
        evidence_json: null,
      }
    }
    const evidence = {
      schema: EVIDENCE_SCHEMA,
      tenant_id: input.tenantId,
      scope: {
        consumer_id: WIKI_ITEM_ACTION_CONSUMER_ID,
        object_family: objectFamily,
        profile_id: WIKI_ITEM_ACTION_PROFILE_ID,
        label_key: labelKey,
        source_class: WIKI_ITEM_ACTION_SOURCE_CLASS,
        capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
        capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
      },
      decision_revision: revision,
      stage: 'default',
      allowed_operations: ['governed_update'],
      decided_by: 'operator',
      authorized_by: input.authorizedBy,
      ...(input.chatNotes ? { server_policy: 'own_session_note_retirement_only' }
        : ownStatementOnly ? { server_policy: 'own_chat_statement_withdrawal_only' } : {}),
    }
    return {
      ownStatementOnly,
      label_key: labelKey,
      object_family: objectFamily,
      stage: 'default' as const,
      enabled: true,
      decision_revision: revision,
      allowed_operations: ['governed_update'],
      evidence_hash: sha256Hex(canonicalJson(evidence)),
      evidence_json: evidence,
    }
  })
}

interface RelationCandidateGovernancePlanInput {
  readonly tenantId: string
  readonly objectFamily: string
  readonly profileId: string
  readonly labelKey: string
  readonly sourceClass: string
  readonly expectedCurrentDecisionId: string
  readonly authorizedBy: string | null
}

interface RelationCandidateGovernancePlan {
  readonly tenant_id: string
  readonly consumer_id: typeof RELATION_CANDIDATE_CONSUMER_ID
  readonly object_family: string
  readonly profile_id: string
  readonly label_key: string
  readonly source_class: string
  readonly capability_id: typeof RELATION_CANDIDATE_CAPABILITY_ID
  readonly capability_version: typeof RELATION_CANDIDATE_CAPABILITY_VERSION
  readonly stage: 'shadow'
  readonly enabled: true
  readonly decision_revision: string
  readonly allowed_operations: readonly ['relation_candidate']
  readonly evidence_hash: string
  readonly evidence_json: Record<string, unknown>
  readonly expected_current_decision_id: string
}

function validateExactRelationDimension(value: string, name: string): string {
  const normalized = value.trim()
  if (normalized !== value || normalized === '*' || !/^[a-z][a-z0-9_.-]{0,159}$/.test(normalized)) {
    throw new Error(`${name} must be one exact normalized scope value.`)
  }
  return normalized
}

function planRelationCandidateGovernanceDecision(
  input: RelationCandidateGovernancePlanInput
): RelationCandidateGovernancePlan {
  if (!isUuid(input.tenantId)) throw new Error('Relation-candidate tenant must be a tenant UUID.')
  if (input.expectedCurrentDecisionId !== 'none' && !isUuid(input.expectedCurrentDecisionId)) {
    throw new Error('--expected-current-decision-id must be none or an exact decision UUID.')
  }
  const scope = {
    tenant_id: input.tenantId,
    consumer_id: RELATION_CANDIDATE_CONSUMER_ID,
    object_family: validateExactRelationDimension(input.objectFamily, 'object-family'),
    profile_id: validateExactRelationDimension(input.profileId, 'profile'),
    label_key: validateExactRelationDimension(input.labelKey, 'label'),
    source_class: validateExactRelationDimension(input.sourceClass, 'source-class'),
    capability_id: RELATION_CANDIDATE_CAPABILITY_ID,
    capability_version: RELATION_CANDIDATE_CAPABILITY_VERSION,
  } as const
  const decisionRevision = `relation-candidate-operator-v1-${sha256Hex(
    canonicalJson({ scope, authorized_by: input.authorizedBy })
  ).slice(0, 16)}`
  const evidence = {
    scope,
    stage: 'shadow',
    enabled: true,
    allowed_operations: ['relation_candidate'],
    decided_by: 'operator',
    decision_revision: decisionRevision,
    authorized_by: input.authorizedBy,
  }
  return {
    ...scope,
    stage: 'shadow',
    enabled: true,
    decision_revision: decisionRevision,
    allowed_operations: ['relation_candidate'],
    evidence_hash: sha256Hex(canonicalJson(evidence)),
    evidence_json: evidence,
    expected_current_decision_id: input.expectedCurrentDecisionId,
  }
}

function relationCandidateExpectedCurrentMatches(
  currentDecisionId: string | null,
  expectedCurrentDecisionId: string
): boolean {
  return (currentDecisionId ?? 'none') === expectedCurrentDecisionId
}

function relationCandidateDecisionMatchesPlan(
  current: {
    readonly stage: string
    readonly enabled: boolean
    readonly decision_revision: string
    readonly evidence_hash: string | null
    readonly allowed_operations: readonly string[]
    readonly decided_by: string
  } | null,
  plan: RelationCandidateGovernancePlan
): boolean {
  return (
    current !== null &&
    current.stage === plan.stage &&
    current.enabled === plan.enabled &&
    current.decision_revision === plan.decision_revision &&
    current.evidence_hash === plan.evidence_hash &&
    current.allowed_operations.length === 1 &&
    current.allowed_operations[0] === 'relation_candidate' &&
    current.decided_by === 'operator'
  )
}

const INSERT_SQL = `INSERT INTO public.atomic_unit_au7_governance_decision (
  tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
  capability_id, capability_version, stage, enabled, decision_revision,
  evidence_hash, allowed_operations, decided_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'operator')
ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING`

const INSERT_OWN_STATEMENT_SQL = `INSERT INTO public.atomic_unit_au7_governance_decision (
  tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
  capability_id, capability_version, stage, enabled, decision_revision,
  evidence_hash, allowed_operations, decided_by
) SELECT $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], 'operator'
WHERE NOT EXISTS (SELECT 1 FROM public.atomic_unit_au7_governance_decision
  WHERE tenant_id=$1::uuid AND consumer_id=$2 AND object_family=$3 AND profile_id=$4
    AND label_key=$5 AND source_class=$6 AND capability_id=$7 AND capability_version=$8)
ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING`

const EFFECTIVE_SQL = `SELECT DISTINCT ON (label_key)
  id, object_family, label_key, stage, enabled, decision_revision, decided_by, evidence_hash, allowed_operations
FROM public.atomic_unit_au7_governance_decision
WHERE tenant_id = $1 AND consumer_id = $2 AND object_family = $3 AND profile_id = $4
  AND source_class = $5 AND capability_id = $6 AND capability_version = $7
ORDER BY label_key, decision_sequence DESC`

const RELATION_CANDIDATE_INSERT_SQL = `INSERT INTO public.atomic_unit_au7_governance_decision (
  tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
  capability_id, capability_version, stage, enabled, decision_revision,
  evidence_hash, allowed_operations, decided_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'shadow', TRUE, $9, $10, ARRAY['relation_candidate'], 'operator')
ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING
RETURNING id`

interface RelationCandidateDecisionRow {
  readonly id: string
  readonly stage: string
  readonly enabled: boolean
  readonly decision_revision: string
  readonly evidence_hash: string | null
  readonly allowed_operations: readonly string[]
  readonly decided_by: string
}

function insertParameters(tenantId: string, planned: PlannedDecision): unknown[] {
  return [
    tenantId,
    WIKI_ITEM_ACTION_CONSUMER_ID,
    planned.object_family,
    WIKI_ITEM_ACTION_PROFILE_ID,
    planned.label_key,
    WIKI_ITEM_ACTION_SOURCE_CLASS,
    OBJECT_WIKI_EDIT_CAPABILITY_ID,
    OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    planned.stage,
    planned.enabled,
    planned.decision_revision,
    planned.evidence_hash,
    planned.allowed_operations,
  ]
}

interface EffectiveRow {
  readonly id: string
  readonly evidence_hash: string | null
  readonly allowed_operations: readonly string[]
  readonly object_family: string
  readonly label_key: string
  readonly stage: string
  readonly enabled: boolean
  readonly decision_revision: string
  readonly decided_by: string
}

interface QueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>
}

async function setReportContext(client: QueryClient, tenantId: string): Promise<void> {
  await client.query(
    `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true),
            set_config('app.tenant_role', 'admin', true), set_config('app.tenant_proof', $2, true)`,
    [tenantId, tenantContextProof(tenantId, '', 'admin')]
  )
}

async function readLatestRelationCandidateDecision(
  client: QueryClient,
  plan: RelationCandidateGovernancePlan,
  forUpdate = false
): Promise<RelationCandidateDecisionRow | null> {
  const lockClause = forUpdate ? ' FOR UPDATE' : ''
  const result = await client.query(
    `SELECT id, stage, enabled, decision_revision, evidence_hash, allowed_operations, decided_by
     FROM public.atomic_unit_au7_governance_decision
     WHERE tenant_id = $1 AND consumer_id = $2 AND object_family = $3 AND profile_id = $4
       AND label_key = $5 AND source_class = $6 AND capability_id = $7 AND capability_version = $8
     ORDER BY decision_sequence DESC LIMIT 1${lockClause}`,
    [
      plan.tenant_id,
      plan.consumer_id,
      plan.object_family,
      plan.profile_id,
      plan.label_key,
      plan.source_class,
      plan.capability_id,
      plan.capability_version,
    ]
  )
  return (result.rows[0] as RelationCandidateDecisionRow | undefined) ?? null
}

function relationCandidateInsertParameters(plan: RelationCandidateGovernancePlan): unknown[] {
  return [
    plan.tenant_id,
    plan.consumer_id,
    plan.object_family,
    plan.profile_id,
    plan.label_key,
    plan.source_class,
    plan.capability_id,
    plan.capability_version,
    plan.decision_revision,
    plan.evidence_hash,
  ]
}

async function runRelationCandidateOperatorMode(): Promise<void> {
  if (process.argv.includes('--revert')) {
    throw new Error('--revert is only valid for the existing wiki-item-action mode.')
  }
  for (const name of [
    '--tenant',
    '--object-family',
    '--profile',
    '--label',
    '--source-class',
    '--expected-current-decision-id',
    '--authorized-by',
  ]) {
    assertSingleOption(name)
  }
  const tenantId = option('--tenant')
  const objectFamily = option('--object-family')
  const profileId = option('--profile')
  const labelKey = option('--label')
  const sourceClass = option('--source-class')
  const expectedCurrentDecisionId = option('--expected-current-decision-id')
  const live = process.argv.includes('--live')
  const authorizedBy = option('--authorized-by')
  if (!isUuid(tenantId)) throw new Error('--tenant must be a tenant UUID.')
  if (!objectFamily || !profileId || !labelKey || !sourceClass) {
    throw new Error(
      '--relation-candidate requires exact --object-family, --profile, --label, and --source-class values.'
    )
  }
  if (!expectedCurrentDecisionId) {
    throw new Error('--relation-candidate requires --expected-current-decision-id <none|UUID>.')
  }
  if (live && (!authorizedBy || authorizedBy === 'REPORT-ONLY-NOT-AUTHORIZED')) {
    throw new Error('--live requires --authorized-by <actual owner authorization event id>.')
  }
  const plan = planRelationCandidateGovernanceDecision({
    tenantId,
    objectFamily,
    profileId,
    labelKey,
    sourceClass,
    expectedCurrentDecisionId,
    authorizedBy,
  })
  const report: Record<string, unknown> = {
    kind: 'relation_candidate_governance_operator_report',
    mode: live ? 'live' : 'report',
    scope: {
      tenant_id: plan.tenant_id,
      consumer_id: plan.consumer_id,
      object_family: plan.object_family,
      profile_id: plan.profile_id,
      label_key: plan.label_key,
      source_class: plan.source_class,
      capability_id: plan.capability_id,
      capability_version: plan.capability_version,
    },
    expected_current_decision_id: plan.expected_current_decision_id,
    proposed: {
      stage: plan.stage,
      enabled: plan.enabled,
      allowed_operations: plan.allowed_operations,
      decided_by: 'operator',
      decision_revision: plan.decision_revision,
      evidence_hash: plan.evidence_hash,
      evidence: plan.evidence_json,
      authorization_reference_supplied: Boolean(authorizedBy),
    },
    provider_calls: 0,
  }

  if (!live) {
    const adminReportUrl = process.env[REPORT_URL_ENV]?.trim()
    if (!adminReportUrl) throw new Error(`REPORT mode requires ${REPORT_URL_ENV} (read-only use).`)
    const client = await connectClient(adminReportUrl)
    try {
      await client.query('BEGIN READ ONLY')
      await setReportContext(client, tenantId)
      const current = await readLatestRelationCandidateDecision(client, plan)
      await client.query('COMMIT')
      report.current = current
      const currentIdMatchesExpected = relationCandidateExpectedCurrentMatches(
        current?.id ?? null,
        plan.expected_current_decision_id
      )
      report.action = currentIdMatchesExpected
        ? relationCandidateDecisionMatchesPlan(current, plan)
          ? 'already_current'
          : 'would_append'
        : 'expected_current_decision_mismatch'
      report.live_requires = {
        environment: ADMIN_URL_ENV,
        flag: '--live --authorized-by <actual owner authorization event id>',
        compare_and_set: '--expected-current-decision-id none|<exact current decision UUID>',
        role: 'existing privileged table-owner connection; sara_app remains SELECT-only',
      }
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } finally {
      await client.end()
    }
    return
  }

  const adminUrl = process.env[ADMIN_URL_ENV]?.trim()
  if (!adminUrl) throw new Error(`--live requires ${ADMIN_URL_ENV} to be set.`)
  const client = await connectClient(adminUrl)
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      canonicalJson({
        tenant_id: plan.tenant_id,
        consumer_id: plan.consumer_id,
        object_family: plan.object_family,
        profile_id: plan.profile_id,
        label_key: plan.label_key,
        source_class: plan.source_class,
        capability_id: plan.capability_id,
        capability_version: plan.capability_version,
      }),
    ])
    const current = await readLatestRelationCandidateDecision(client, plan, true)
    if (
      !relationCandidateExpectedCurrentMatches(
        current?.id ?? null,
        plan.expected_current_decision_id
      )
    ) {
      throw new Error(
        'The exact scope current decision changed; rerun report mode and obtain fresh authorization.'
      )
    }
    if (relationCandidateDecisionMatchesPlan(current, plan)) {
      await client.query('COMMIT')
      report.action = 'already_current'
      report.current = current
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return
    }
    const inserted = await client.query(
      RELATION_CANDIDATE_INSERT_SQL,
      relationCandidateInsertParameters(plan)
    )
    if (
      inserted.rowCount !== 1 ||
      typeof (inserted.rows[0] as { id?: unknown } | undefined)?.id !== 'string'
    ) {
      throw new Error(
        'The relation-candidate decision revision already exists with different or non-current evidence.'
      )
    }
    const readback = await readLatestRelationCandidateDecision(client, plan, true)
    if (
      (readback?.id ?? null) !== (inserted.rows[0] as { id: string }).id ||
      !relationCandidateDecisionMatchesPlan(readback, plan)
    ) {
      throw new Error('The exact relation-candidate decision did not remain current after append.')
    }
    await client.query('COMMIT')
    report.action = 'appended'
    report.current = readback
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }
}

async function readEffective(
  client: QueryClient,
  tenantId: string,
  objectFamilies: readonly string[]
): Promise<ReadonlyMap<string, EffectiveRow>> {
  const effective = new Map<string, EffectiveRow>()
  for (const objectFamily of objectFamilies) {
    const result = await client.query(EFFECTIVE_SQL, [
      tenantId,
      WIKI_ITEM_ACTION_CONSUMER_ID,
      objectFamily,
      WIKI_ITEM_ACTION_PROFILE_ID,
      WIKI_ITEM_ACTION_SOURCE_CLASS,
      OBJECT_WIKI_EDIT_CAPABILITY_ID,
      OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    ])
    for (const row of result.rows as EffectiveRow[]) {
      effective.set(`${row.object_family}:${row.label_key}`, row)
    }
  }
  return effective
}

async function connectClient(url: string): Promise<QueryClient & { end(): Promise<void> }> {
  const { Client } = await import('pg')
  const client = new Client({ connectionString: url })
  await client.connect()
  return client
}

/** Append only the authorized own-run-fact extension to existing own-chat cells.
 * The short table lock serializes all appenders, including ones not using advisory locks.
 * Each insert also compares the exact latest ID. Unrelated/disabled cells are never superseded.
 */
async function runOwnRunFactsOperatorMode(sourceCorrections = false): Promise<void> {
  for (const name of ['--tenant', '--authorized-by']) assertSingleOption(name)
  const tenantId = option('--tenant'), live = process.argv.includes('--live'), revert = process.argv.includes('--revert')
  const authorizedBy = option('--authorized-by') ?? 'REPORT-ONLY-NOT-AUTHORIZED'
  if (!isUuid(tenantId)) throw new Error('--tenant must be a tenant UUID.')
  if (sourceCorrections && !operatorWorkspace(tenantId))
    throw new Error('Owner source-fact corrections are authorized only for the owner tenant.')
  if (sourceCorrections && authorizedBy.startsWith('--')) throw new Error('--authorized-by requires an authorization reference.')
  if (live && authorizedBy === 'REPORT-ONLY-NOT-AUTHORIZED') throw new Error('--live requires --authorized-by.')
  const url = process.env[live ? ADMIN_URL_ENV : REPORT_URL_ENV]?.trim()
  if (!url) throw new Error(`${live ? ADMIN_URL_ENV : REPORT_URL_ENV} is required.`)
  const client = await connectClient(url)
  try {
    await client.query(live ? 'BEGIN' : 'BEGIN READ ONLY')
    if (live) await client.query('LOCK TABLE public.atomic_unit_au7_governance_decision IN SHARE ROW EXCLUSIVE MODE')
    else await setReportContext(client, tenantId)
    const families = sourceCorrections ? ['user'] : OWN_STATEMENT_WITHDRAWAL_FAMILIES
    const current = await readEffective(client, tenantId, families)
    const results = []
    for (const family of families) {
      const row = current.get(`${family}:chat.source_fact`)
      const sourceRevision = sourceCorrections
        ? (revert ? OWN_SOURCE_FACT_CORRECTION_REVISION : OWN_RUN_FACT_WITHDRAWAL_REVISION)
        : (revert ? OWN_RUN_FACT_WITHDRAWAL_REVISION : OWN_STATEMENT_WITHDRAWAL_REVISION)
      const revision = sourceCorrections
        ? (revert ? OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION : OWN_SOURCE_FACT_CORRECTION_REVISION)
        : (revert ? OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION : OWN_RUN_FACT_WITHDRAWAL_REVISION)
      const eligible = row?.decision_revision === sourceRevision && row.enabled &&
        ['canary', 'default'].includes(row.stage) && row.decided_by === 'operator' &&
        /^[a-f0-9]{64}$/.test(row.evidence_hash ?? '') && row.allowed_operations.includes('governed_update')
      if (!eligible) {
        results.push({ object_family: family, label_key: 'chat.source_fact', current: row ?? null,
          action: row?.decision_revision === revision && (!sourceCorrections || (row.enabled &&
            ['canary', 'default'].includes(row.stage) && row.decided_by === 'operator' &&
            /^[a-f0-9]{64}$/.test(row.evidence_hash ?? '') && row.allowed_operations.includes('governed_update')))
            ? 'already_current' : 'preserve_existing' })
        continue
      }
      const stage = row.stage as 'canary' | 'default'
      const evidence = { schema: EVIDENCE_SCHEMA, tenant_id: tenantId, authorized_by: authorizedBy,
        previous_decision_id: row.id, previous_decision_revision: row.decision_revision,
        scope: { consumer_id: WIKI_ITEM_ACTION_CONSUMER_ID, object_family: family,
          profile_id: WIKI_ITEM_ACTION_PROFILE_ID, label_key: 'chat.source_fact',
          source_class: WIKI_ITEM_ACTION_SOURCE_CLASS, capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
          capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION },
        server_policy: sourceCorrections
          ? (revert ? 'own_chat_and_run_fact_withdrawal_only' : 'owner_source_fact_correction_and_withdrawal_only')
          : (revert ? 'own_chat_statement_withdrawal_only' : 'own_chat_and_run_fact_withdrawal_only'),
        decision_revision: revision, stage, allowed_operations: ['governed_update'] }
      const plan: PlannedDecision = { object_family: family, label_key: 'chat.source_fact',
        stage, enabled: true, decision_revision: revision, allowed_operations: ['governed_update'],
        evidence_hash: sha256Hex(canonicalJson(evidence)), evidence_json: evidence }
      if (live) {
        const inserted = await client.query(`INSERT INTO public.atomic_unit_au7_governance_decision (
          tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
          capability_id, capability_version, stage, enabled, decision_revision,
          evidence_hash, allowed_operations, decided_by
        ) SELECT $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], 'operator'
        WHERE (SELECT id FROM public.atomic_unit_au7_governance_decision
          WHERE tenant_id=$1::uuid AND consumer_id=$2 AND object_family=$3 AND profile_id=$4
            AND label_key=$5 AND source_class=$6 AND capability_id=$7 AND capability_version=$8
          ORDER BY decision_sequence DESC LIMIT 1)=$14::uuid
        ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING`,
        [...insertParameters(tenantId, plan), row.id])
        if (inserted.rowCount !== 1) throw new Error('Own-run-fact decision changed or this revision was superseded; no append accepted.')
      }
      results.push({ object_family: family, label_key: 'chat.source_fact', current: row,
        action: live ? 'appended' : 'would_append', expected_current_decision_id: row.id, proposed: plan })
    }
    await client.query('COMMIT')
    process.stdout.write(`${JSON.stringify({ schema: sourceCorrections
      ? 'sara.owner-source-fact-correction-au7-operator.v1' : 'sara.own-run-fact-au7-operator.v1',
      tenant_id: tenantId, mode: live ? 'live' : 'report', revert, provider_calls: 0, results }, null, 2)}\n`)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally { await client.end() }
}

async function runChatAgreementsOperatorMode(): Promise<void> {
  const flags = ['--chat-agreements', '--tenant', '--authorized-by', '--live', '--revert']
  if (process.argv.slice(2).some(arg => arg.startsWith('--') && !flags.includes(arg)))
    throw new Error('--chat-agreements cannot be combined with other modes or scope flags.')
  for (const flag of flags) assertSingleOption(flag)
  const tenantId = option('--tenant'), live = process.argv.includes('--live'), revert = process.argv.includes('--revert')
  const authorizedBy = option('--authorized-by') ?? 'REPORT-ONLY-NOT-AUTHORIZED'
  if (!isUuid(tenantId)) throw new Error('--tenant must be a tenant UUID.')
  if (!operatorWorkspace(tenantId)) throw new Error('Owner tenant only.')
  if (authorizedBy.startsWith('--') || (live && authorizedBy === 'REPORT-ONLY-NOT-AUTHORIZED'))
    throw new Error('--live requires an authorization reference.')
  const url = process.env[live ? ADMIN_URL_ENV : REPORT_URL_ENV]?.trim()
  if (!url) throw new Error(`${live ? ADMIN_URL_ENV : REPORT_URL_ENV} is required.`)
  const client = await connectClient(url)
  try {
    await client.query(live ? 'BEGIN' : 'BEGIN READ ONLY')
    if (live) await client.query('LOCK TABLE public.atomic_unit_au7_governance_decision IN SHARE ROW EXCLUSIVE MODE')
    else await setReportContext(client, tenantId)
    const families = ['chat_thread', 'initiative', 'company', 'task']
    const current = await readEffective(client, tenantId, families)
    const results = []
    for (const family of families) {
      const row = current.get(`${family}:chat.confirmed_decision`)
      const revision = revert ? CHAT_AGREEMENT_CORRECTION_REVERT_REVISION : CHAT_AGREEMENT_CORRECTION_REVISION
      const expected = revert ? CHAT_AGREEMENT_CORRECTION_REVISION : OWN_STATEMENT_WITHDRAWAL_REVISION
      const eligible = revert ? row?.decision_revision === expected : family === 'task' ? !row :
        row?.decision_revision === expected && row.enabled && row.stage === 'default' && row.allowed_operations.includes('governed_update')
      if (!eligible) {
        results.push({ object_family: family, current: row ?? null, action: row?.decision_revision === revision ? 'already_current' : 'preserve_existing' })
        continue
      }
      const disabled = revert && family === 'task'
      const evidence = { schema: EVIDENCE_SCHEMA, tenant_id: tenantId, authorized_by: authorizedBy,
        previous_decision_id: row?.id ?? null, object_family: family, label_key: 'chat.confirmed_decision', decision_revision: revision }
      const plan: PlannedDecision = { object_family: family, label_key: 'chat.confirmed_decision',
        stage: disabled ? 'disabled' : 'default', enabled: !disabled, decision_revision: revision,
        allowed_operations: disabled ? [] : ['governed_update'], evidence_hash: disabled ? null : sha256Hex(canonicalJson(evidence)), evidence_json: evidence }
      if (live) {
        const result = await client.query(INSERT_SQL, insertParameters(tenantId, plan))
        if (result.rowCount !== 1) throw new Error('Agreement revision already exists; no append accepted.')
      }
      results.push({ object_family: family, current: row ?? null, action: live ? 'appended' : 'would_append', proposed: plan })
    }
    await client.query('COMMIT')
    process.stdout.write(`${JSON.stringify({ tenant_id: tenantId, mode: live ? 'live' : 'report', revert, results }, null, 2)}\n`)
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error }
  finally { await client.end() }
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm exec tsx src/scripts/atomic-units-seed-wiki-item-action-governance.ts ' +
      '--tenant UUID [--user-memory | --thread-memory | --thread-rule | --chat-notes] [--live --authorized-by EVENT_ID] [--revert]\n' +
      '       --own-run-facts --tenant UUID [--live --authorized-by EVENT_ID] [--revert]\n' +
      '       --own-source-fact-corrections --tenant UUID [--live --authorized-by EVENT_ID] [--revert]\n' +
      '       pnpm exec tsx src/scripts/atomic-units-seed-wiki-item-action-governance.ts ' +
      '--relation-candidate --tenant UUID --object-family VALUE --profile VALUE --label VALUE ' +
      '--source-class VALUE --expected-current-decision-id none|UUID [--authorized-by EVENT_ID] [--live]\n' +
      `REPORT requires ${REPORT_URL_ENV} (sara_platform_admin login; read-only transaction).\n` +
      `--live additionally requires ${ADMIN_URL_ENV} (privileged; sara_app cannot write).\n`
  )
}

async function main(): Promise<void> {
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
  dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }
  if (process.argv.includes('--chat-agreements')) {
    await runChatAgreementsOperatorMode()
    return
  }
  if (process.argv.includes('--own-source-fact-corrections')) {
    const flags = ['--own-source-fact-corrections', '--tenant', '--authorized-by', '--live', '--revert']
    if (process.argv.slice(2).some(argument => argument.startsWith('--') && !flags.includes(argument)))
      throw new Error('--own-source-fact-corrections cannot be combined with another scope mode or arbitrary scope flags.')
    for (const flag of flags) assertSingleOption(flag)
    await runOwnRunFactsOperatorMode(true)
    return
  }
  if (process.argv.includes('--own-run-facts')) {
    if (['--user-memory', '--thread-memory', '--thread-rule', '--chat-notes', '--relation-candidate', '--object-family',
      '--profile', '--label', '--source-class', '--expected-current-decision-id'].some(flag => process.argv.includes(flag)))
      throw new Error('--own-run-facts cannot be combined with another scope mode or arbitrary scope flags.')
    await runOwnRunFactsOperatorMode()
    return
  }
  const chatNotes = process.argv.includes('--chat-notes')
  if (chatNotes && ['--user-memory', '--thread-memory', '--thread-rule', '--relation-candidate'].some(flag => process.argv.includes(flag)))
    throw new Error('--chat-notes cannot be combined with another scope mode.')
  const userMemory = process.argv.includes('--user-memory') || chatNotes
  const ownScopeRevision = chatNotes ? CHAT_NOTE_RETIREMENT_SCOPE.decision_revision : OWN_STATEMENT_WITHDRAWAL_REVISION
  const threadMemory = process.argv.includes('--thread-memory')
  const threadRule = process.argv.includes('--thread-rule')
  if (threadRule && (userMemory || threadMemory || process.argv.includes('--relation-candidate'))) {
    throw new Error('--thread-rule cannot be combined with another scope mode.')
  }
  if (threadMemory && (userMemory || process.argv.includes('--relation-candidate'))) {
    throw new Error('--thread-memory cannot be combined with another scope mode.')
  }
  if (
    !chatNotes && userMemory &&
    (process.argv.includes('--relation-candidate') || process.argv.includes('--revert'))
  ) {
    throw new Error('--user-memory cannot be combined with --relation-candidate or --revert.')
  }
  if (process.argv.includes('--relation-candidate')) {
    await runRelationCandidateOperatorMode()
    return
  }
  if (
    [
      '--object-family',
      '--profile',
      '--label',
      '--source-class',
      '--expected-current-decision-id',
    ].some((argument) => process.argv.includes(argument))
  ) {
    throw new Error('Relation-candidate scope flags require --relation-candidate.')
  }
  const tenantId = option('--tenant')
  const live = process.argv.includes('--live')
  const revert = process.argv.includes('--revert')
  const authorizedBy = option('--authorized-by') ?? 'REPORT-ONLY-NOT-AUTHORIZED'
  if (!isUuid(tenantId)) throw new Error('--tenant must be a tenant UUID.')
  if (live && (authorizedBy === 'REPORT-ONLY-NOT-AUTHORIZED' || !authorizedBy.trim())) {
    throw new Error('--live requires --authorized-by <ledger event id of the owner authorization>.')
  }

  const planned = planDecisions({ tenantId, revert, authorizedBy, userMemory, threadMemory, threadRule, chatNotes })
  const objectFamilies = [...new Set(planned.map((plan) => plan.object_family))]
  const report: Record<string, unknown> = {
    schema: 'sara.wiki-item-action-au7-governance-seed.v1',
    tenant_id: tenantId,
    mode: live ? 'live' : 'report',
    revert,
    scope_constants: {
      consumer_id: WIKI_ITEM_ACTION_CONSUMER_ID,
      ...(userMemory || threadMemory || threadRule ? { object_families: objectFamilies } : { object_family: OBJECT_FAMILY }),
      profile_id: WIKI_ITEM_ACTION_PROFILE_ID,
      source_class: WIKI_ITEM_ACTION_SOURCE_CLASS,
      capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
      capability_version: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    },
    provider_calls: 0,
  }

  if (!live) {
    const adminReportUrl = process.env[REPORT_URL_ENV]?.trim()
    if (!adminReportUrl) throw new Error(`REPORT mode requires ${REPORT_URL_ENV} (read-only use).`)
    const client = await connectClient(adminReportUrl)
    try {
      // The platform-admin login role supplies visibility under forced RLS; the
      // transaction is READ ONLY, so this connection cannot write even by accident.
      await client.query('BEGIN READ ONLY')
      await setReportContext(client, tenantId)
      const effective = await readEffective(client, tenantId, objectFamilies)
      await client.query('COMMIT')
      report.results = planned.map((plan) => {
        const current = effective.get(`${plan.object_family}:${plan.label_key}`) ?? null
        const alreadySatisfied = revert
          ? current !== null && (!current.enabled || current.stage === 'disabled')
          : current !== null &&
            current.enabled &&
            (current.stage === 'canary' || current.stage === 'default')
        return {
          label_key: plan.label_key,
          object_family: plan.object_family,
          current: current
            ? {
                stage: current.stage,
                enabled: current.enabled,
                decision_revision: current.decision_revision,
              }
            : null,
          action: userMemory && revert && !plan.ownStatementOnly ? 'preserve_existing' : plan.ownStatementOnly && revert && (!current || current.decision_revision !== ownScopeRevision)
            ? 'nothing_to_revert' : userMemory && !revert && current ? 'preserve_existing' : alreadySatisfied ? 'already_satisfied' : 'would_insert',
          would_insert: {
            stage: plan.stage,
            enabled: plan.enabled,
            decision_revision: plan.decision_revision,
            allowed_operations: plan.allowed_operations,
            evidence_hash: plan.evidence_hash,
          },
        }
      })
      report.live_sql = userMemory ? `${INSERT_SQL}\n-- Additional own-statement scopes preserve every existing decision:\n${INSERT_OWN_STATEMENT_SQL}` : INSERT_SQL
      report.live_requires = {
        environment: ADMIN_URL_ENV,
        flag: '--authorized-by <ledger event id>',
        role: 'table owner postgres (BYPASSRLS); sara_app holds SELECT only',
      }
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } finally {
      await client.end()
    }
    return
  }

  const adminUrl = process.env[ADMIN_URL_ENV]?.trim()
  if (!adminUrl) throw new Error(`--live requires ${ADMIN_URL_ENV} to be set.`)
  const client = await connectClient(adminUrl)
  try {
    await client.query('BEGIN')
    const outcomes = []
    // Serialize report-authorized additions from this operator for the tenant. Existing decisions
    // are never superseded by the own-statement policy, even if their stage is disabled.
    if (userMemory) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`wiki-item-own-statement:${tenantId}`])
    const before = userMemory ? await readEffective(client, tenantId, objectFamilies) : new Map<string, EffectiveRow>()
    for (const plan of planned) {
      const current = before.get(`${plan.object_family}:${plan.label_key}`)
      if (userMemory && revert && !plan.ownStatementOnly) {
        outcomes.push({ label_key: plan.label_key, object_family: plan.object_family, action: 'preserved_existing' })
        continue
      }
      if (plan.ownStatementOnly && revert && (!current || current.decision_revision !== ownScopeRevision)) {
        outcomes.push({ label_key: plan.label_key, object_family: plan.object_family, action: 'nothing_to_revert' })
        continue
      }
      if (userMemory && current && (!revert || (plan.ownStatementOnly && current.decision_revision !== ownScopeRevision))) {
        outcomes.push({ label_key: plan.label_key, object_family: plan.object_family, action: 'preserved_existing' })
        continue
      }
      const statement = plan.ownStatementOnly && !revert ? INSERT_OWN_STATEMENT_SQL : INSERT_SQL
      const inserted = await client.query(statement, insertParameters(tenantId, plan))
      outcomes.push({
        label_key: plan.label_key,
        object_family: plan.object_family,
        action: inserted.rowCount === 1 ? 'inserted' : 'already_present_for_revision',
        decision_revision: plan.decision_revision,
        evidence_hash: plan.evidence_hash,
      })
    }
    await client.query('COMMIT')
    const effective = await readEffective(client, tenantId, objectFamilies)
    report.results = outcomes
    report.effective_after = [...effective.values()]
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exitCode = 1
})
