import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { env } from '../config/env'
import {
  WORKER_RUNTIME_SETTINGS_KEY,
  buildWorkerRuntimeSettingsState,
  type WorkerRuntimeOverrides,
} from '../services/PlatformRuntimeSettingsService'

/**
 * Readiness needs both the raw schema probe (`executeQuery`) and the typed settings read, so it
 * takes the database rather than the narrower executeQuery-only shape it used before.
 */
type ToolBrokerReadinessDatabase = Pick<Kysely<Database>, 'executeQuery' | 'selectFrom'>

/**
 * `not_ready` and `could-not-determine` are different states and must never collapse.
 *
 * - `determined`   — the probe answered. `ready` is a fact about this runtime.
 * - `undetermined` — the probe threw. Nothing is known about the schema; `ready` is a *decision*
 *                    taken under uncertainty, not an observation.
 *
 * A swallowed exception that returns `ready: false` deletes capability from the model's tool scope
 * and is indistinguishable from a deliberate deployment decision. That is a silent degradation and
 * violates invariants I6 (fail typed, never degrade silently) and I13 (everything user-relevant is
 * visible), and rules CHAT-012 (no silent scope truncation) and CHAT-016 (an unavailable source
 * must be recorded and disclosed).
 */
export type ToolBrokerReadinessProbeStatus = 'determined' | 'undetermined'

export interface ToolBrokerReadinessProbeOutcome {
  /**
   * Whether the readiness probe was able to answer at all. Authoritative for interpreting the
   * booleans next to it: `schema_ready === false` means "not confirmed ready", which under
   * `undetermined` means *unknown*, not *absent*.
   */
  probe_status: ToolBrokerReadinessProbeStatus
  /** Sanitized probe failure text. Never contains parameters, rows, or credentials. */
  probe_error: string | null
}

/**
 * Env-derived gates cannot throw, so `feature_enabled` is always a determined fact. Only the schema
 * probe can become undetermined — and a schema is a deploy-time property that does not flip between
 * two chat turns, while a statement timeout or a dropped connection does. Under uncertainty the
 * cheaper mistake is therefore to keep the capability advertised: every Tool Broker tool re-checks
 * readiness at execution time and fails typed (`toolBrokerTools.ts`), so an advertised-but-broken
 * tool produces an explicit typed error the model can report, whereas a withheld tool produces an
 * assistant that improvises around a sense it does not know it lost.
 *
 * Fail-open therefore applies only when the feature is enabled; a disabled feature stays a
 * determined `not ready`.
 */
function decideUnderUncertainty(featureEnabled: boolean): boolean {
  return featureEnabled
}

function describeProbeFailure(error: unknown): string {
  if (error instanceof Error && typeof error.message === 'string' && error.message.length > 0) {
    return error.message.slice(0, 300)
  }
  return 'Unknown readiness probe failure.'
}

export interface ToolBrokerConnectorReadiness {
  feature_enabled: boolean
  schema_ready: boolean
  ready: boolean
}

export interface ToolBrokerHarnessReadiness extends ToolBrokerReadinessProbeOutcome {
  feature_enabled: boolean
  shadow_enabled: boolean
  /** True only when the schema was positively confirmed. Read together with `probe_status`. */
  schema_ready: boolean
  ready: boolean
}

export interface OpportunityResearchReadiness extends ToolBrokerReadinessProbeOutcome {
  schema_ready: boolean
  ready: boolean
  unavailable_reason: string | null
}

export interface CaseResearchReadiness extends ToolBrokerReadinessProbeOutcome {
  feature_enabled: boolean
  schema_ready: boolean
  ready: boolean
  unavailable_reason: string | null
}

export interface ToolBrokerBriefReadiness extends ToolBrokerReadinessProbeOutcome {
  /**
   * Under `undetermined` this reports only the env-derived half of the gate; the settings-derived
   * `worker_queue_enabled` half is unknown and reported as unconfirmed.
   */
  feature_enabled: boolean
  /** True only when the workplanner queue was positively confirmed. Read with `probe_status`. */
  worker_queue_enabled: boolean
  broker_schema_ready: boolean
  workplanner_schema_ready: boolean
  /** True only when both schemas were positively confirmed. Read together with `probe_status`. */
  schema_ready: boolean
  ready: boolean
  unavailable_reason: string | null
}

export interface MemoryFirewallReadiness extends ToolBrokerReadinessProbeOutcome {
  feature_enabled: boolean
  worker_enabled: boolean
  schema_ready: boolean
  ready: boolean
  unavailable_reason: string | null
}

export function isToolBrokerConnectorReadFeatureEnabled(): boolean {
  return env.TOOL_BROKER_ENABLED && env.TOOL_BROKER_CONNECTOR_READS_ENABLED
}

export async function isToolBrokerSchemaReady(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<boolean> {
  const result = await db.executeQuery({
    sql: `
      SELECT
        to_regclass('public.tool_broker_run') IS NOT NULL
          AND to_regclass('public.tool_broker_progress_event') IS NOT NULL
          AS ready
    `,
    parameters: [],
  })
  return Boolean((result.rows[0] as { ready?: unknown } | undefined)?.ready)
}

export async function getToolBrokerConnectorReadiness(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<ToolBrokerConnectorReadiness> {
  const featureEnabled = isToolBrokerConnectorReadFeatureEnabled()
  const schemaReady = await isToolBrokerSchemaReady(db)
  return {
    feature_enabled: featureEnabled,
    schema_ready: schemaReady,
    ready: featureEnabled && schemaReady,
  }
}

export async function getToolBrokerHarnessReadiness(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<ToolBrokerHarnessReadiness> {
  const featureEnabled =
    isToolBrokerConnectorReadFeatureEnabled() &&
    env.CHAT_TOOL_INTENT_RESOLVER_ENABLED &&
    env.TOOL_BROKER_SESSIONS_ENABLED &&
    env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED
  const shadowEnabled =
    isToolBrokerConnectorReadFeatureEnabled() && env.CHAT_TOOL_INTENT_RESOLVER_SHADOW_ENABLED
  try {
    const result = await db.executeQuery({
      sql: `
        SELECT
          to_regclass('public.tool_broker_session') IS NOT NULL
            AND to_regclass('public.tool_broker_session_event') IS NOT NULL
            AND to_regclass('public.tool_broker_run') IS NOT NULL
            AND to_regclass('public.agent_session_context_block') IS NOT NULL
          AS ready
      `,
      parameters: [],
    })
    const schemaReady = Boolean((result.rows[0] as { ready?: unknown } | undefined)?.ready)
    return {
      feature_enabled: featureEnabled,
      shadow_enabled: shadowEnabled,
      schema_ready: schemaReady,
      ready: featureEnabled && schemaReady,
      probe_status: 'determined',
      probe_error: null,
    }
  } catch (error) {
    // The probe could not answer. Report the unknown instead of laundering it into a `false` that
    // reads exactly like a deliberate deployment decision.
    return {
      feature_enabled: featureEnabled,
      shadow_enabled: shadowEnabled,
      schema_ready: false,
      ready: decideUnderUncertainty(featureEnabled),
      probe_status: 'undetermined',
      probe_error: describeProbeFailure(error),
    }
  }
}

/**
 * This is intentionally a lightweight schema check. Chat context must not
 * trigger tenant-wide email coverage aggregation merely to decide whether the
 * semantic opportunity tool can be shown.
 */
export async function getOpportunityResearchReadiness(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<OpportunityResearchReadiness> {
  try {
    const result = await db.executeQuery({
      sql: `
        SELECT
          to_regclass('public.email_message') IS NOT NULL
            AND to_regclass('public.object_ref') IS NOT NULL
            AND to_regclass('public.prepared_object_signal') IS NOT NULL
            AND to_regclass('public.mailbox_identity_profile') IS NOT NULL
            AND to_regprocedure('public.sara_email_sparse_candidate_lookup(uuid,text[],text,uuid[],timestamptz,timestamptz,boolean,integer)') IS NOT NULL
          AS ready
      `,
      parameters: [],
    })
    const schemaReady = Boolean((result.rows[0] as { ready?: unknown } | undefined)?.ready)
    return {
      probe_status: 'determined',
      probe_error: null,
      schema_ready: schemaReady,
      ready: schemaReady,
      unavailable_reason: schemaReady
        ? null
        : 'The indexed email-retrieval and prepared-signal schema is not ready.',
    }
  } catch {
    return {
      probe_status: 'undetermined',
      probe_error: null,
      schema_ready: false,
      ready: false,
      unavailable_reason: 'Opportunity research readiness could not be checked.',
    }
  }
}

export async function getCaseResearchReadiness(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<CaseResearchReadiness> {
  const featureEnabled =
    env.TOOL_BROKER_ENABLED &&
    env.WORKPLANNER_RESEARCH_ENABLED &&
    env.CASE_RESEARCH_ENABLED &&
    env.EVIDENCE_DOSSIER_ENABLED
  try {
    const result = await db.executeQuery({
      sql: `
        SELECT
          to_regclass('public.tool_broker_run') IS NOT NULL
            AND to_regclass('public.workplanner_run') IS NOT NULL
            AND to_regclass('public.workplanner_node') IS NOT NULL
            AND to_regclass('public.workplanner_event') IS NOT NULL
            AND to_regclass('public.prepared_source_chain') IS NOT NULL
            AND to_regclass('public.prepared_source_chain_edge') IS NOT NULL
            AND to_regclass('public.prepared_visual_evidence_page') IS NOT NULL
            AND to_regclass('public.evidence_dossier') IS NOT NULL
            AND to_regclass('public.evidence_dossier_claim') IS NOT NULL
            AND to_regclass('public.evidence_dossier_chain') IS NOT NULL
            AND to_regclass('public.evidence_dossier_file') IS NOT NULL
            AND to_regclass('public.evidence_dossier_person') IS NOT NULL
            AND to_regclass('public.evidence_dossier_false_positive') IS NOT NULL
            AND to_regclass('public.evidence_dossier_limitation') IS NOT NULL
            AND to_regclass('public.evidence_dossier_reproduction_step') IS NOT NULL
          AS ready
      `,
      parameters: [],
    })
    const schemaReady = Boolean((result.rows[0] as { ready?: unknown } | undefined)?.ready)
    return {
      probe_status: 'determined',
      probe_error: null,
      feature_enabled: featureEnabled,
      schema_ready: schemaReady,
      ready: featureEnabled && schemaReady,
      unavailable_reason: !featureEnabled
        ? 'Case research is disabled in this runtime.'
        : schemaReady
          ? null
          : 'The WorkPlanner, prepared source-chain, and evidence-dossier schema is not ready.',
    }
  } catch {
    return {
      probe_status: 'undetermined',
      probe_error: null,
      feature_enabled: featureEnabled,
      schema_ready: false,
      ready: false,
      unavailable_reason: 'Case research readiness could not be checked.',
    }
  }
}

/**
 * Multi-source briefs are infrastructure-gated, not source-gated. Individual
 * email or connector branches report their own partial coverage at execution
 * time, so this check only verifies the durable Broker/WorkPlanner boundary.
 */
export async function getToolBrokerBriefReadiness(
  db: ToolBrokerReadinessDatabase
): Promise<ToolBrokerBriefReadiness> {
  const baseFeatureEnabled = env.TOOL_BROKER_ENABLED && env.WORKPLANNER_RESEARCH_ENABLED
  try {
    const result = await db.executeQuery({
      sql: `
        SELECT
          to_regclass('public.tool_broker_run') IS NOT NULL
            AND to_regclass('public.tool_broker_progress_event') IS NOT NULL
          AS broker_ready,
          to_regclass('public.workplanner_run') IS NOT NULL
            AND to_regclass('public.workplanner_node') IS NOT NULL
            AND to_regclass('public.workplanner_event') IS NOT NULL
          AS workplanner_ready
      `,
      parameters: [],
    })
    const row = result.rows[0] as
      | {
          broker_ready?: unknown
          workplanner_ready?: unknown
        }
      | undefined
    const brokerSchemaReady = Boolean(row?.broker_ready)
    const workplannerSchemaReady = Boolean(row?.workplanner_ready)
    const schemaReady = brokerSchemaReady && workplannerSchemaReady

    // Read the effective settings document rather than the raw override column. The resolution
    // (override -> env -> default) and the value validation both live in
    // buildWorkerRuntimeSettingsState, so this readiness answer cannot drift from what the worker
    // fleet actually does, and a malformed stored override is rejected rather than honoured.
    const settingsRow = await db
      .selectFrom('platform_runtime_settings')
      .select('value')
      .where('key', '=', WORKER_RUNTIME_SETTINGS_KEY)
      .executeTakeFirst()
    const configuredQueues = buildWorkerRuntimeSettingsState({
      overrides: settingsRow?.value as WorkerRuntimeOverrides | undefined,
    }).effective_settings.SARA_WORKER_ENABLED_QUEUES
    const workerQueueEnabled =
      configuredQueues.length === 0 || configuredQueues.includes('workplanner')
    const featureEnabled = baseFeatureEnabled && workerQueueEnabled
    return {
      feature_enabled: featureEnabled,
      worker_queue_enabled: workerQueueEnabled,
      broker_schema_ready: brokerSchemaReady,
      workplanner_schema_ready: workplannerSchemaReady,
      schema_ready: schemaReady,
      ready: featureEnabled && schemaReady,
      probe_status: 'determined',
      probe_error: null,
      unavailable_reason: !baseFeatureEnabled
        ? 'Multi-source Tool Broker briefs are disabled in this runtime.'
        : !workerQueueEnabled
          ? 'The WorkPlanner worker queue is disabled in this runtime.'
          : schemaReady
            ? null
            : 'The durable Tool Broker and WorkPlanner schema is not ready.',
    }
  } catch (error) {
    // `baseFeatureEnabled` is env-derived and cannot throw, so it stays a known fact here. The old
    // code overwrote it with `false`, destroying the one thing the probe still knew and making an
    // infrastructure fault look like "the operator turned briefs off".
    return {
      feature_enabled: baseFeatureEnabled,
      worker_queue_enabled: false,
      broker_schema_ready: false,
      workplanner_schema_ready: false,
      schema_ready: false,
      ready: decideUnderUncertainty(baseFeatureEnabled),
      probe_status: 'undetermined',
      probe_error: describeProbeFailure(error),
      unavailable_reason: baseFeatureEnabled
        ? null
        : 'Multi-source Tool Broker briefs are disabled in this runtime.',
    }
  }
}

export async function getMemoryFirewallReadiness(
  db: Pick<Kysely<any>, 'executeQuery'>
): Promise<MemoryFirewallReadiness> {
  const featureEnabled = env.MEMORY_FIREWALL_ENABLED
  const workerEnabled =
    env.HEARTBEAT_ENABLED &&
    env.HEARTBEAT_MEMORY_FIREWALL_ENABLED &&
    env.HEARTBEAT_ENABLED_LANES.includes('memory.firewall') &&
    env.SARA_WORKER_ENABLED_QUEUES.includes('memory_firewall')
  try {
    const result = await db.executeQuery({
      sql: `
        SELECT
          to_regclass('public.prepared_object_relation_candidate') IS NOT NULL
            AND to_regclass('public.prepared_memory_candidate') IS NOT NULL
            AND to_regclass('public.prepared_candidate_review_event') IS NOT NULL
            AND to_regclass('public.object_identity_rejection') IS NOT NULL
            AND to_regclass('public.memory_firewall_job') IS NOT NULL
            AND to_regclass('public.object_relationship') IS NOT NULL
            AND to_regclass('public.ai_knowledge_record') IS NOT NULL
          AS ready
      `,
      parameters: [],
    })
    const schemaReady = Boolean((result.rows[0] as { ready?: unknown } | undefined)?.ready)
    return {
      probe_status: 'determined',
      probe_error: null,
      feature_enabled: featureEnabled,
      worker_enabled: workerEnabled,
      schema_ready: schemaReady,
      ready: featureEnabled && workerEnabled && schemaReady,
      unavailable_reason: !featureEnabled
        ? 'Memory Firewall is disabled in this runtime.'
        : !workerEnabled
          ? 'The Memory Firewall promotion worker and heartbeat lane are disabled in this runtime.'
          : schemaReady
            ? null
            : 'The identity, candidate, review, worker, relationship, or knowledge schema is not ready.',
    }
  } catch {
    return {
      probe_status: 'undetermined',
      probe_error: null,
      feature_enabled: featureEnabled,
      worker_enabled: workerEnabled,
      schema_ready: false,
      ready: false,
      unavailable_reason: 'Memory Firewall readiness could not be checked.',
    }
  }
}
