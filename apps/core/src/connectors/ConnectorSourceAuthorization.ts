import { agentSessionScope, getConnectorPersistedAgentRun } from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import type { AuthorizedCredentialUse } from './ConnectorCredentialResolver'
import type { ConnectorContext } from './contracts'

const DENIED = 'Connector source is not authorized for this agent run.'

/** Both generic record and Root object reads bind the canonical account as `account`. */
function connectorGenericAccountVisibilityPredicate(ownerUserId: string | null) {
  return sql<boolean>`account.provider IS NULL
      AND account.status = 'active'
      AND account.deleted_at IS NULL
      AND (
        (account.scope_type = 'tenant' AND account.user_id IS NULL)
        OR (account.scope_type = 'user'
          AND account.user_id = ${ownerUserId}::uuid
          AND ${ownerUserId}::uuid IS NOT NULL)
      )
      AND (
        (account.connector_key = 'legacy.uconnector'
          AND account.connector_definition_revision_id IS NULL)
        OR (account.connector_key IS NOT NULL
          AND account.connector_key <> 'legacy.uconnector'
          AND account.connector_definition_revision_id IS NOT NULL)
      )`
}

/** Live generic-source visibility for a persisted uConnector record reference. */
export function connectorGenericRecordVisibilityPredicate(input: {
  recordIdColumn: string
  tenantIdColumn: string
  ownerUserId: string | null
}) {
  const recordId = sql.ref(input.recordIdColumn)
  const tenantId = sql.ref(input.tenantIdColumn)
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM public.uconnector_record AS record
    JOIN public.uconnector_connection AS legacy
      ON legacy.tenant_id = record.tenant_id
     AND legacy.id = record.connection_id
     AND legacy.status = 'connected'
    JOIN public.uconnector_resource_activation AS activation
      ON activation.tenant_id = record.tenant_id
     AND activation.connection_id = record.connection_id
     AND activation.id = record.activation_id
     AND activation.resource_key = record.resource_key
     AND activation.status = 'active'
    JOIN public.integration_account AS account
      ON account.tenant_id = legacy.tenant_id
     AND account.id = legacy.canonical_account_id
    WHERE record.id = ${recordId}
      AND record.tenant_id = ${tenantId}
      AND record.deleted_remote_at IS NULL
      AND ${connectorGenericAccountVisibilityPredicate(input.ownerUserId)}
  )`
}

/**
 * A copied generic Contact is available to AI only while every linked generic source remains
 * available and AI-eligible. Contacts without generic provenance keep their existing visibility.
 * Human Contacts UI/API reads do not use this predicate.
 */
export function connectorContactAiVisibilityPredicate(input: {
  tenantIdColumn: string
  contactIdColumn: string
}) {
  const tenantId = sql.ref(input.tenantIdColumn)
  const contactId = sql.ref(input.contactIdColumn)
  return sql<boolean>`NOT EXISTS (
    WITH RECURSIVE contact_alias(person_id) AS (
      SELECT ${contactId}::text
      UNION
      SELECT redirect.target_id::text
      FROM public.contact_merge_redirect AS redirect
      JOIN contact_alias AS alias
        ON redirect.source_id::text = alias.person_id
      WHERE redirect.tenant_id = ${tenantId}::uuid
    )
    SELECT 1
    FROM contact_alias AS alias
    JOIN public.contact_source_link AS connector_contact_link
      ON connector_contact_link.tenant_id = ${tenantId}
     AND connector_contact_link.person_id::text = alias.person_id
    WHERE connector_contact_link.uconnector_record_id IS NOT NULL
      AND (
        connector_contact_link.unlinked_at IS NOT NULL
        OR NOT ${connectorGenericRecordVisibilityPredicate({
          recordIdColumn: 'connector_contact_link.uconnector_record_id',
          tenantIdColumn: 'connector_contact_link.tenant_id',
          ownerUserId: null,
        })}
        OR NOT EXISTS (
          SELECT 1
          FROM public.uconnector_record AS source_record
          JOIN public.object_ref AS source_object
            ON source_object.tenant_id = source_record.tenant_id
           AND source_object.id = source_record.object_ref_id
          WHERE source_record.tenant_id = connector_contact_link.tenant_id
            AND source_record.id = connector_contact_link.uconnector_record_id
            AND source_record.deleted_remote_at IS NULL
            AND source_object.deleted_at IS NULL
            AND source_object.no_ai_usage = FALSE
        )
      )
  )`
}

/**
 * SQL gate for prepared objects derived from uConnector rows. The live source relationship, not
 * object_ref.owner_user_id, establishes both source validity and private-account visibility.
 * Unmapped legacy rows retain their historical tenant scope; canonical personal rows require the
 * exact acting human user (including a persisted SARA-on-behalf runtime).
 */
export function connectorSourceObjectVisibilityPredicate(input: {
  objectRefIdColumn: string
  sourceProviderColumn: string
  ownerUserId: string | null
}) {
  const objectRefId = sql.ref(input.objectRefIdColumn)
  const sourceProvider = sql.ref(input.sourceProviderColumn)
  return sql<boolean>`(
    ${sourceProvider} IS DISTINCT FROM 'uconnector'
    OR EXISTS (
      SELECT 1 FROM public.uconnector_record AS root_record
      JOIN public.uconnector_connection AS root_connection
        ON root_connection.tenant_id = root_record.tenant_id
       AND root_connection.id = root_record.connection_id
       AND root_connection.status = 'connected'
      JOIN public.uconnector_resource_activation AS root_activation
        ON root_activation.tenant_id = root_record.tenant_id
       AND root_activation.connection_id = root_record.connection_id
       AND root_activation.id = root_record.activation_id
       AND root_activation.resource_key = root_record.resource_key
       AND root_activation.status = 'active'
      LEFT JOIN public.integration_account AS account
        ON account.tenant_id = root_connection.tenant_id
       AND account.id = root_connection.canonical_account_id
      WHERE root_record.object_ref_id = ${objectRefId}
        AND root_record.deleted_remote_at IS NULL
        AND (
          root_connection.canonical_account_id IS NULL
          OR (
            account.id IS NOT NULL
            AND ${connectorGenericAccountVisibilityPredicate(input.ownerUserId)}
          )
        )
    )
  )`
}

type PersistedRun = {
  session_id: string
  source_entity_type: string
  source_entity_id: string
  agent_id: string
  active_run_id: string | null
  finished_at: Date | string | null
  chat_turn_id: string | null
  requested_by_user_id: string | null
  thread_id: string | null
  thread_owner_user_id: string | null
  thread_visibility: string | null
  thread_hat_id: string | null
}

type CurrentConnection = {
  id: string
  tenant_id: string
  canonical_account_id: string
  canonical_provider: string | null
  scope_type: 'user' | 'tenant'
  user_id: string | null
  connector_key: string | null
  connector_definition_revision_id: string | null
  account_status: string
  deleted_at: Date | string | null
  legacy_status: string
}

function denied(): Error {
  return new Error(DENIED)
}

/**
 * Builds the server-side source/Hat policy used before a generic connector credential is read.
 *
 * The context must come from the canonical agent runtime. This adapter reopens that exact active
 * run and its chat turn or assigned task, then reopens the mapped connection and current Hat
 * assignment. It intentionally has no permissive fallback for missing lineage, an unmapped
 * connection, an absent Hat assignment, or a personal connection invoked for another user.
 */
export function createConnectorSourceAuthorizer(input: {
  db: Kysely<Database>
  context: ConnectorContext
  runtime: { sessionId: string; chatTurnId?: string | null }
}): (use: AuthorizedCredentialUse) => Promise<void> {
  const { db, context, runtime } = input

  return async (use) => {
    if (
      use.context.tenant_id !== context.tenant_id ||
      use.context.principal.kind !== 'agent' ||
      use.context.principal.id !== context.principal.id ||
      use.context.principal.on_behalf_of_user_id !== context.principal.on_behalf_of_user_id ||
      use.context.hat_id !== context.hat_id ||
      use.context.trace_id !== context.trace_id ||
      use.context.server_run_lineage_id !== context.server_run_lineage_id ||
      use.context.server_run_lineage_id === null ||
      !use.context.trace_id.trim() ||
      !['read', 'prepare_write'].includes(use.use)
    ) {
      throw denied()
    }

    const dbContext = getDatabaseTenantContext()
    if (
      !dbContext ||
      dbContext.tenantId !== context.tenant_id ||
      dbContext.userId !== context.principal.on_behalf_of_user_id
    ) {
      throw denied()
    }

    const lineage = await getConnectorPersistedAgentRun(agentSessionScope(context.tenant_id, db), { runId: context.server_run_lineage_id, sessionId: runtime.sessionId, agentId: context.principal.id })
    const run = lineage.rows[0]
    if (!run || run.active_run_id !== context.server_run_lineage_id) throw denied()

    let persistedHatId: string | null = null
    let persistedUserId: string | null = null
    if (run.source_entity_type === 'chat_thread') {
      if (
        !run.chat_turn_id ||
        run.chat_turn_id !== runtime.chatTurnId ||
        !run.requested_by_user_id ||
        run.thread_id !== run.source_entity_id ||
        !run.thread_visibility ||
        (run.thread_visibility === 'private' &&
          run.thread_owner_user_id !== run.requested_by_user_id)
      ) {
        throw denied()
      }
      persistedHatId = run.thread_hat_id
      persistedUserId = run.requested_by_user_id
    } else if (run.source_entity_type === 'task') {
      if (runtime.chatTurnId) throw denied()
      const task = await sql<{ assigned_agent_id: string | null; hat_id: string }>`
        SELECT assigned_agent_id::text AS assigned_agent_id, hat_id::text AS hat_id
        FROM public.task
        WHERE tenant_id = ${context.tenant_id}::uuid
          AND id = ${run.source_entity_id}::uuid
          AND deleted_at IS NULL
          AND control_state = 'active'
          AND status NOT IN ('done', 'cancelled')
        LIMIT 1
      `.execute(db)
      const currentTask = task.rows[0]
      if (!currentTask || currentTask.assigned_agent_id !== context.principal.id) throw denied()
      persistedHatId = currentTask.hat_id
    } else {
      throw denied()
    }

    if (
      context.hat_id !== persistedHatId ||
      context.principal.on_behalf_of_user_id !== persistedUserId ||
      (context.principal.on_behalf_of_user_id !== null &&
        dbContext.userId !== context.principal.on_behalf_of_user_id)
    ) {
      throw denied()
    }

    const requestedLegacyId = use.handle.kind === 'legacy_uconnector' ? use.handle.id : null
    const requestedAccountId = use.handle.kind === 'integration_account' ? use.handle.id : null
    const mapped = await sql<CurrentConnection>`
      SELECT legacy.id::text AS id,
        legacy.tenant_id::text AS tenant_id,
        account.id::text AS canonical_account_id,
        account.provider::text AS canonical_provider,
        account.scope_type::text AS scope_type,
        account.user_id::text AS user_id,
        account.connector_key,
        account.connector_definition_revision_id::text AS connector_definition_revision_id,
        account.status::text AS account_status,
        account.deleted_at,
        legacy.status AS legacy_status
      FROM public.uconnector_connection AS legacy
      JOIN public.integration_account AS account
        ON account.id = legacy.canonical_account_id
       AND account.tenant_id = legacy.tenant_id
      WHERE legacy.tenant_id = ${context.tenant_id}::uuid
        AND account.id = ${use.account.id}::uuid
        AND account.provider IS NULL
        AND account.deleted_at IS NULL
        AND account.status = 'active'
        AND legacy.status = 'connected'
        AND (
          (${requestedLegacyId}::uuid IS NOT NULL AND legacy.id = ${requestedLegacyId}::uuid)
          OR (${requestedAccountId}::uuid IS NOT NULL AND account.id = ${requestedAccountId}::uuid)
        )
      LIMIT 1
    `.execute(db)
    const connection = mapped.rows[0]
    if (!connection) throw denied()

    const genericPinValid =
      (connection.connector_key === 'legacy.uconnector' &&
        connection.connector_definition_revision_id === null) ||
      (typeof connection.connector_key === 'string' &&
        connection.connector_key.length > 0 &&
        connection.connector_key !== 'legacy.uconnector' &&
        connection.connector_definition_revision_id !== null)
    if (!genericPinValid) throw denied()

    if (connection.scope_type === 'user') {
      if (
        !connection.user_id ||
        context.principal.on_behalf_of_user_id !== connection.user_id ||
        persistedUserId !== connection.user_id
      ) {
        throw denied()
      }
      return
    }

    if (
      connection.scope_type !== 'tenant' ||
      connection.user_id !== null ||
      !context.hat_id
    ) {
      throw denied()
    }

    const assignment = await sql<{ connection_id: string }>`
      SELECT assignment.connection_id::text AS connection_id
      FROM public.uconnector_hat_assignment AS assignment
      WHERE assignment.tenant_id = ${context.tenant_id}::uuid
        AND assignment.connection_id = ${connection.id}::uuid
        AND assignment.hat_id = ${context.hat_id}::uuid
      LIMIT 1
    `.execute(db)
    if (assignment.rows.length !== 1) throw denied()
  }
}
