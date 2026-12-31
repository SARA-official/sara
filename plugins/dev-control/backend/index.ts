import { randomUUID } from 'node:crypto'

import {
  PluginSdkError,
  definePlugin,
  runPluginProcess,
  type PluginHandlerContext,
  type PluginHandlerFunction,
} from '@sara/plugin-sdk'

import { createProjectorState, sha256ProjectorJson } from '../projector/src/index.js'
import {
  DEV_CONTROL_STATUS_VOCABULARY,
  WorkItemConflictError,
  listStoredWorkItems,
  mergeStoredWorkItems,
  parseWorkItemObservation,
  upsertStoredObservation,
  type StorageStatement,
  type WorkItemStoragePort,
} from '../work-items/src/store.js'
import {
  DecisionConflictError,
  DecisionTransitionError,
  answerStoredDecision,
  listStoredDecisions,
  parseDecisionAnswerInput,
  parseDecisionInput,
  upsertStoredDecision,
} from '../decisions/src/store.js'
import {
  SITE_CHECK_MAX_RESPONSE_BYTES,
  SITE_CHECK_TIMEOUT_MS,
  runSiteCheck,
} from '../site-check/src/check.js'

/**
 * The dev-control plugin skeleton: the smallest handler that still executes dev-control's own code
 * inside a plugin child process.
 *
 * DEV-401 asks for dev-control to reach the product through the generic plugin path — built by its
 * own package, resolved as an attested release, spawned by the supervisor as `node <entrypoint>` —
 * rather than through an import inside Core. The handler below therefore does not compute anything
 * new: it calls `createProjectorState` and `sha256ProjectorJson` from `projector/src`, so a
 * successful invocation is evidence that dev-control's modules were bundled, shipped, resolved and
 * executed in the child, not merely that a `hello` string travelled back.
 *
 * `projector.status` deliberately uses no storage capability, so it runs on a host that composes
 * none (the development probe route). The work-item handlers below (S5, DEV-603 durable slice) do:
 * they persist through `storage.query.v1` / `storage.transaction.v1` into the installation's own
 * schema and succeed only where Core composed the storage authority and the store-backed
 * permission reauthorization for a real installation. The bridge, spool and adapters
 * (DEV-404/DEV-405) stay out of this bundle.
 *
 * `projectorStatus` is exported under exactly the name `plugin.manifest.json` declares for this
 * handler (DEV-402). A manifest `export` field that names nothing is decoration; naming the
 * function makes the declaration checkable against this module's surface.
 */
export const projectorStatus: PluginHandlerFunction = async (input, context) => {
  const deadlineAt = Date.parse(context.invocation.deadline_at)
  const state = createProjectorState()
  await context.log.write('info', 'dev-control plugin skeleton ran inside its own child.', {
    dispatch_id: context.invocation.dispatch_id,
    attempt_id: context.invocation.attempt_id,
  })
  await context.capabilities.call(
    'runtime.log.v1',
    { level: 'info', message: 'dev-control plugin skeleton called runtime.log.v1.' },
    { signal: context.signal, deadlineAt }
  )
  return {
    plugin: 'dev-control',
    handler: 'projector.status',
    echoed_input: input,
    process_id: process.pid,
    runtime_api_version: context.invocation.runtime_api_version,
    projector_state_version: state.state_version,
    projector_stream_count: state.streams.length,
    projector_state_sha256: sha256ProjectorJson({
      state_version: state.state_version,
      streams: [],
    }),
    // 0.7.0: what the sessions surface renders. Hosts are counted from the projector state this
    // handler holds; no host-bridge feed reaches it yet (the bridge is dev-only and nothing is
    // enrolled on Demo), so both are honestly empty. The surface reads `hosts_enrolled: 0` as "no
    // host connected", never as "no sessions exist".
    hosts_enrolled: new Set(state.streams.map((stream) => stream.stream.host_id)).size,
    sessions: [],
  }
}

/** The storage capability as the work-item store's port, bound to this invocation's deadline. */
const storageOf = (context: PluginHandlerContext): WorkItemStoragePort => {
  const options = {
    signal: context.signal,
    deadlineAt: Date.parse(context.invocation.deadline_at),
  }
  const statementOf = (statement: StorageStatement) => ({
    sql: statement.sql,
    ...(statement.parameters === undefined ? {} : { parameters: [...statement.parameters] }),
    ...(statement.max_rows === undefined ? {} : { max_rows: statement.max_rows }),
  })
  return {
    query: async (statement) =>
      context.capabilities.call('storage.query.v1', statementOf(statement), options),
    transaction: async (statements) =>
      context.capabilities.call(
        'storage.transaction.v1',
        { statements: statements.map(statementOf) },
        options
      ),
  }
}

const inputRecord = (input: unknown): Record<string, unknown> => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'Handler input must be an object.')
  }
  return input as Record<string, unknown>
}

const conflictAware = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof WorkItemConflictError) {
      throw new PluginSdkError('PLUGIN_IDEMPOTENCY_CONFLICT', error.message, true)
    }
    throw error
  }
}

/**
 * `workitems.upsert`: `{ observation }` -> the stored item after the domain's `upsertObservation`
 * (identity by (source, externalId), manual edits win, unmapped status stays `unknown`).
 */
export const workItemsUpsert: PluginHandlerFunction = async (input, context) => {
  const observation = parseWorkItemObservation(inputRecord(input).observation)
  if (observation === null) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'observation is malformed.')
  }
  const outcome = await conflictAware(() =>
    upsertStoredObservation(
      storageOf(context),
      {
        tenantId: context.invocation.launch_authorization.tenant_id,
        vocabulary: DEV_CONTROL_STATUS_VOCABULARY,
        newId: randomUUID,
      },
      observation
    )
  )
  return JSON.parse(JSON.stringify(outcome))
}

/** `workitems.merge`: `{ keep_id, merge_id }` -> the domain's deliberate `mergeWorkItems`. */
export const workItemsMerge: PluginHandlerFunction = async (input, context) => {
  const { keep_id: keepId, merge_id: mergeId } = inputRecord(input)
  if (typeof keepId !== 'string' || typeof mergeId !== 'string') {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'keep_id and merge_id are required.')
  }
  const outcome = await conflictAware(() =>
    mergeStoredWorkItems(storageOf(context), keepId, mergeId)
  )
  return JSON.parse(JSON.stringify(outcome))
}

/** `workitems.list`: every stored item plus the domain's status coverage. */
export const workItemsList: PluginHandlerFunction = async (_input, context) =>
  JSON.parse(JSON.stringify(await listStoredWorkItems(storageOf(context))))

/**
 * `decisions.upsert`: `{ decision }` -> the stored decision record (D3). Without `decision.id` a new
 * decision is recorded; with one, the store applies the contract's transition rule (a decided
 * text is never overwritten; changing it means superseding and recording another).
 */
export const decisionsUpsert: PluginHandlerFunction = async (input, context) => {
  const decision = parseDecisionInput(inputRecord(input).decision)
  if (decision === null) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'decision is malformed.')
  }
  try {
    const outcome = await upsertStoredDecision(
      storageOf(context),
      {
        tenantId: context.invocation.launch_authorization.tenant_id,
        newId: randomUUID,
        nowMs: Date.now,
      },
      decision
    )
    return JSON.parse(JSON.stringify(outcome))
  } catch (error) {
    if (error instanceof DecisionTransitionError) {
      throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', error.message)
    }
    if (error instanceof DecisionConflictError) {
      throw new PluginSdkError('PLUGIN_IDEMPOTENCY_CONFLICT', error.message, true)
    }
    throw error
  }
}

/**
 * `decisions.ask` (0.5.0): `{ decision }` with options and recipients -> the same store path as
 * `decisions.upsert`, which applies the DecisionRequest contract to them. A separate key so a
 * 0.4.0 installation refuses it as unknown instead of storing the decision without its options.
 */
export const decisionsAsk: PluginHandlerFunction = async (input, context) => {
  const decision = inputRecord(inputRecord(input).decision)
  if (!Array.isArray(decision.options) || !Array.isArray(decision.recipients)) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'options and recipients are required.')
  }
  return decisionsUpsert(input, context)
}

/** `decisions.list`: every stored decision, newest first. */
export const decisionsList: PluginHandlerFunction = async (_input, context) =>
  JSON.parse(JSON.stringify(await listStoredDecisions(storageOf(context))))

/**
 * `decisions.answer`: `{ id, optionId }` -> the contract's answer outcome (PLG-L06, 0.5.0).
 * `{ outcome: 'accepted' | 'unchanged', decision, revision }` or `{ outcome: 'refused', reason }`
 * (`UNKNOWN_OPTION`, `ALREADY_ANSWERED`, `SUPERSEDED`, `NOT_FOUND`). A refusal is a result, not a
 * failure: the caller shows why. `answeredBy` is the invoking actor, never an input field.
 */
export const decisionsAnswer: PluginHandlerFunction = async (input, context) => {
  const answer = parseDecisionAnswerInput(inputRecord(input))
  if (answer === null) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'id and optionId are required.')
  }
  const actor = context.invocation.actor
  try {
    const outcome = await answerStoredDecision(
      storageOf(context),
      { nowMs: Date.now, answeredBy: actor.actor_id ?? actor.actor_type },
      answer
    )
    return JSON.parse(JSON.stringify(outcome))
  } catch (error) {
    if (error instanceof DecisionConflictError) {
      throw new PluginSdkError('PLUGIN_IDEMPOTENCY_CONFLICT', error.message, true)
    }
    throw error
  }
}

/**
 * `site.check` (0.6.0, PLG-L04, `core_event`): Core's email hook hands over one inbound message's
 * id, receipt time and URLs. Every URL is either checked (`network.fetch.v1` GET, listed hosts
 * only) or listed with the reason it was not (`site-check/src/check.ts`). When at least one URL
 * named a configured site, the result is asked as decision `site-report:<email_message_id>`; if
 * that decision exists, nothing is fetched or written again.
 */
export const siteCheck: PluginHandlerFunction = async (input, context) => {
  const options = { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
  const outcome = await runSiteCheck(input, {
    storage: storageOf(context),
    tenantId: context.invocation.launch_authorization.tenant_id,
    settings: context.invocation.settings,
    fetch: async (target) =>
      context.capabilities.call(
        'network.fetch.v1',
        {
          url: target,
          method: 'GET',
          timeout_ms: SITE_CHECK_TIMEOUT_MS,
          max_response_bytes: SITE_CHECK_MAX_RESPONSE_BYTES,
        },
        options
      ),
  })
  if (outcome === null) {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'site.check input is malformed.')
  }
  return JSON.parse(JSON.stringify(outcome))
}

const plugin = definePlugin({
  handlers: {
    'projector.status': projectorStatus,
    'workitems.upsert': workItemsUpsert,
    'workitems.merge': workItemsMerge,
    'workitems.list': workItemsList,
    'decisions.upsert': decisionsUpsert,
    'decisions.list': decisionsList,
    'decisions.ask': decisionsAsk,
    'decisions.answer': decisionsAnswer,
    'site.check': siteCheck,
  },
})

void runPluginProcess(plugin).catch(() => {
  process.exitCode = 1
})
