import { randomUUID } from 'node:crypto'

import type { JsonValue } from '@sara/plugin-contracts'
import { CompiledQuery, type Kysely } from 'kysely'

import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

import {
  InstallationInvocationRefusedError,
  type InstallationInvocationService,
} from './installation-invocation'

/**
 * PLG-L07: the tenant-facing work-item surface of the installed dev-control plugin.
 *
 * Nothing here reads or writes work items itself. The tenant's own dev-control installation is
 * resolved under that tenant's RLS (`sara_app`, `app.tenant_id` from the session, never from a
 * path or body), and `workitems.list` / `workitems.upsert` run through the D2 invoke-by-installation
 * service, so the items live in the installation's own storage schema and every call passes the
 * PLAT-106 grants, the minted storage authority and the plugin audit.
 *
 * "Not installed" is a state of its own and never an empty list: only a run that succeeded is
 * reported as items.
 *
 * D3 adds the recorded decisions of dev-control 0.4.0 (`decisions.list` / `decisions.upsert`) on
 * the same path. An active installation still on an older release answers `update_required`
 * rather than a refusal: the fix is the plugin update journey, not a retry.
 */

export const DEV_CONTROL_PLUGIN_SLUG = 'dev-control'

export const DEV_CONTROL_ITEM_STATUSES = ['open', 'in_progress', 'blocked', 'done'] as const
export type DevControlItemStatus = (typeof DEV_CONTROL_ITEM_STATUSES)[number]

/** D3: the decision vocabulary of dev-control 0.4.0 (`decisions/src/store.ts`). */
export const DEV_CONTROL_DECISION_STATUSES = ['proposed', 'decided', 'superseded'] as const
export type DevControlDecisionStatus = (typeof DEV_CONTROL_DECISION_STATUSES)[number]

/** The first dev-control version that declares `decisions.upsert` / `decisions.list`. */
export const DEV_CONTROL_DECISIONS_MIN_VERSION = '0.4.0'

/** PLG-L06: the first dev-control version that declares `decisions.answer`. */
export const DEV_CONTROL_DECISION_ANSWERS_MIN_VERSION = '0.5.0'

export interface DevControlInstallationRef {
  readonly installationId: string
  readonly state: string
}

export type DevControlItemsOutcome =
  | {
      readonly state: 'not_installed'
      /** A non-active installation of dev-control, when there is one (e.g. `disabled`). */
      readonly installation: DevControlInstallationRef | null
    }
  | { readonly state: 'ok'; readonly installationId: string; readonly result: JsonValue }
  | {
      readonly state: 'run_failed'
      readonly installationId: string
      /** The plugin's bounded error code (e.g. `PLUGIN_CAPABILITY_DENIED`), or the outcome status. */
      readonly code: string
    }
  | {
      /**
       * The active release does not declare the handler: the installation runs an older
       * dev-control (e.g. 0.3.0 for decisions) and needs the update journey, not a retry.
       */
      readonly state: 'update_required'
      readonly installationId: string
      readonly requiredVersion: string
    }

export interface DevControlItemsDependencies {
  /** A Kysely instance on a `sara_app` connection pool. */
  readonly db: Kysely<any>
  readonly invocations: Pick<InstallationInvocationService, 'invoke'>
  readonly statementTimeoutMs?: number
}

export interface DevControlCaller {
  readonly tenantId: string
  readonly userId: string
  readonly requestId?: string
}

export interface NewManualItem {
  readonly title: string
  readonly status: DevControlItemStatus
}

export interface NewDecision {
  readonly title: string
  readonly question: string
  readonly status: DevControlDecisionStatus
  readonly decision: string
  /** Opaque to Core: the plugin validates options and recipients (0.5.0). */
  readonly options?: JsonValue
  readonly recipients?: JsonValue
}

const PLUGIN_CODE = /^[A-Z][A-Z0-9_]{0,79}$/u

export class DevControlItemsService {
  constructor(private readonly dependencies: DevControlItemsDependencies) {}

  list(caller: DevControlCaller): Promise<DevControlItemsOutcome> {
    return this.run(caller, 'workitems.list', {})
  }

  create(caller: DevControlCaller, item: NewManualItem): Promise<DevControlItemsOutcome> {
    return this.run(caller, 'workitems.upsert', {
      observation: {
        ref: { source: 'manual', externalId: randomUUID() },
        title: item.title,
        rawStatus: item.status,
        observedAtMs: Date.now(),
      },
    })
  }

  listDecisions(caller: DevControlCaller): Promise<DevControlItemsOutcome> {
    return this.run(caller, 'decisions.list', {}, DEV_CONTROL_DECISIONS_MIN_VERSION)
  }

  recordDecision(caller: DevControlCaller, decision: NewDecision): Promise<DevControlItemsOutcome> {
    // A decision with options or recipients is asked (`decisions.ask`, 0.5.0): on 0.4.0 that is
    // `update_required`, never a record that silently lost its options.
    const asked = decision.options !== undefined || decision.recipients !== undefined
    return this.run(
      caller,
      asked ? 'decisions.ask' : 'decisions.upsert',
      {
        decision: {
          title: decision.title,
          question: decision.question,
          status: decision.status,
          decision: decision.decision,
          ...(decision.options === undefined ? {} : { options: decision.options }),
          ...(decision.recipients === undefined ? {} : { recipients: decision.recipients }),
        },
      },
      asked ? DEV_CONTROL_DECISION_ANSWERS_MIN_VERSION : DEV_CONTROL_DECISIONS_MIN_VERSION
    )
  }

  /** PLG-L06: forwards `decisions.answer`; the plugin applies the answer rule. */
  answerDecision(
    caller: DevControlCaller,
    answer: { readonly id: string; readonly optionId: string }
  ): Promise<DevControlItemsOutcome> {
    return this.run(
      caller,
      'decisions.answer',
      { id: answer.id, optionId: answer.optionId },
      DEV_CONTROL_DECISION_ANSWERS_MIN_VERSION
    )
  }

  /** The tenant's dev-control installation: the active one, else the most recent other one. */
  async resolveInstallation(tenantId: string): Promise<DevControlInstallationRef | null> {
    return runWithDatabaseTenantContext({ tenantId, isPlatformAdmin: false }, () =>
      this.dependencies.db.transaction().execute(async (trx) => {
        await trx.executeQuery(
          CompiledQuery.raw(
            `SELECT pg_catalog.set_config('statement_timeout', $1, true)`,
            [String(this.dependencies.statementTimeoutMs ?? 30_000)]
          )
        )
        const { rows } = await trx.executeQuery<{ id: string; state: string }>(
          CompiledQuery.raw(
            `SELECT installation.id::text AS id, installation.state
               FROM public.plugin_installation AS installation
               JOIN public.plugin_catalog AS catalog ON catalog.id = installation.plugin_id
              WHERE installation.tenant_id = $1::uuid
                AND catalog.slug = $2
                AND installation.state <> 'uninstalled'
              ORDER BY (installation.state = 'active') DESC, installation.updated_at DESC
              LIMIT 1`,
            [tenantId, DEV_CONTROL_PLUGIN_SLUG]
          )
        )
        const row = rows[0]
        return row === undefined ? null : { installationId: row.id, state: row.state }
      })
    )
  }

  private async run(
    caller: DevControlCaller,
    handler: string,
    input: JsonValue,
    /** When set, an active release that lacks `handler` is `update_required` to this version. */
    requiredVersion?: string
  ): Promise<DevControlItemsOutcome> {
    const installation = await this.resolveInstallation(caller.tenantId)
    if (installation === null || installation.state !== 'active') {
      return { state: 'not_installed', installation }
    }
    let invoked: Awaited<ReturnType<InstallationInvocationService['invoke']>>
    try {
      invoked = await this.dependencies.invocations.invoke({
        tenantId: caller.tenantId,
        installationId: installation.installationId,
        handler,
        input,
        actor: { type: 'user', id: caller.userId },
        ...(caller.requestId === undefined ? {} : { requestId: caller.requestId }),
      })
    } catch (error) {
      if (
        requiredVersion !== undefined &&
        error instanceof InstallationInvocationRefusedError &&
        error.code === 'unknown_handler'
      ) {
        return {
          state: 'update_required',
          installationId: installation.installationId,
          requiredVersion,
        }
      }
      throw error
    }
    const outcome = invoked.outcome
    if (outcome.status !== 'completed') {
      return {
        state: 'run_failed',
        installationId: installation.installationId,
        code: `RUN_${String(outcome.status).toUpperCase()}`.slice(0, 80),
      }
    }
    const completion = outcome.completion
    if (completion.attemptState !== 'succeeded' || completion.error !== null) {
      const code = completion.error?.code
      return {
        state: 'run_failed',
        installationId: installation.installationId,
        code: typeof code === 'string' && PLUGIN_CODE.test(code) ? code : 'PLUGIN_RUN_FAILED',
      }
    }
    return {
      state: 'ok',
      installationId: installation.installationId,
      result: (completion.result ?? null) as JsonValue,
    }
  }
}
