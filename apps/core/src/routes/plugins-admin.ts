import type { JsonValue } from '@sara/plugin-contracts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import {
  PluginRegistrationError,
  PluginVersionRegistrationService,
} from '../plugins/catalog/registration'
import { KyselyRegistrationStore } from '../plugins/catalog/registration-store'
import {
  PluginVersionReleaseError,
  PluginVersionReleaseService,
} from '../plugins/catalog/version-release'
import { createDirectoryBundleReader } from '../plugins/installation/migration-source'
import {
  ReleaseLifecycleRefusedError,
  ReleaseLifecycleService,
  ReleaseLifecycleStorageFailedError,
  resolveBundleStoreRoot,
  type ReleaseLifecycleRefusalCode,
} from '../plugins/installation/release-lifecycle'
import {
  InstallationAdminRefusedError,
  PluginInstallationAdminService,
  type InstallationAdminRefusalCode,
} from '../plugins/installation/installation-admin'
import {
  PluginConfigurationRefusedError,
  type PluginConfigurationService,
  type PluginConfigurationRefusalCode,
} from '../plugins/installation/configuration'
import {
  createDefaultConfigurationService,
  createDefaultInvocationService,
} from '../plugins/default-invocation-service'
import {
  InstallationInvocationRefusedError,
  type InstallationInvocationService,
  type InstallationInvocationRefusalCode,
} from '../plugins/runner-host/installation-invocation'
import { isDevelopmentOrDemoRuntime } from '../plugins/runner-host/runtime-guard'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  createTrustedPublisherKeyRegistry,
} from '../plugins/catalog/trusted-publisher-keys'

/** Longest message or stack text an operator log line may carry from a registration failure. */
const OPERATOR_LOG_MESSAGE_MAX = 500
const OPERATOR_LOG_STACK_MAX = 4_000
const OPERATOR_LOG_FIELD_MAX = 200

const boundedText = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? (value.length > max ? `${value.slice(0, max)}…` : value) : undefined

/**
 * What the operator log keeps of a registration failure's cause: its name, bounded message and
 * stack, and the driver's short identifying fields (SQLSTATE, constraint, table, column, routine).
 *
 * Deliberately NOT the raw error. A Postgres error carries `detail`, `where` and `internalQuery`,
 * and for a check or not-null violation on `plugin_version` the `detail` is "Failing row contains
 * (...)" — the whole row, i.e. the caller's manifest (up to 256 KiB) and signature. pino's error
 * serializer copies every enumerable property, so logging the error itself would put that row into
 * the log unbounded.
 */
export function summarizeRegistrationCause(error: unknown): Record<string, string> {
  const summary: Record<string, string> = {}
  if (error === null || typeof error !== 'object') {
    summary.name = typeof error
    return summary
  }
  const record = error as Record<string, unknown>
  summary.name =
    boundedText(record.name, OPERATOR_LOG_FIELD_MAX) ??
    boundedText(error.constructor?.name, OPERATOR_LOG_FIELD_MAX) ??
    'object'
  const message = boundedText(record.message, OPERATOR_LOG_MESSAGE_MAX)
  if (message !== undefined) summary.message = message
  const stack = boundedText(record.stack, OPERATOR_LOG_STACK_MAX)
  if (stack !== undefined) summary.stack = stack
  for (const field of ['code', 'constraint', 'table', 'column', 'schema', 'routine'] as const) {
    const value = boundedText(record[field], OPERATOR_LOG_FIELD_MAX)
    if (value !== undefined) summary[field] = value
  }
  return summary
}

export type PluginLifecycleServicePort = Pick<
  ReleaseLifecycleService,
  'stage' | 'test' | 'activate' | 'rollback' | 'requestUninstall' | 'completeUninstall'
>

export type PluginInstallationAdminServicePort = Pick<
  PluginInstallationAdminService,
  'create' | 'list' | 'get' | 'disable' | 'enable' | 'approvePermissions'
>

export type PluginConfigurationServicePort = Pick<
  PluginConfigurationService,
  'getSettings' | 'putSettings' | 'listSecrets' | 'putSecret' | 'deleteSecret'
>

export interface PluginAdminRoutesOptions {
  /** Injected in tests; production builds the service lazily from the reviewed trust store. */
  readonly registrationService?: Pick<PluginVersionRegistrationService, 'register'>
  /** Injected in tests; production builds the PLAT-105 lifecycle lazily on the sara_app pool. */
  readonly lifecycleService?: PluginLifecycleServicePort
  /** Injected in tests; production builds the installation administration lazily on sara_app. */
  readonly installationService?: PluginInstallationAdminServicePort
  /** Injected in tests; production verifies against `SARA_PLUGIN_BUNDLE_STORE_DIR`. */
  readonly versionReleaseService?: Pick<PluginVersionReleaseService, 'release'>
  /** Injected in tests; production builds the D2 invocation service lazily on sara_app. */
  readonly invocationService?: Pick<InstallationInvocationService, 'invoke'>
  /** Injected in tests; production builds the PLG-L02 configuration service lazily on sara_app. */
  readonly configurationService?: PluginConfigurationServicePort
  /** Test seam: the environment the runtime gate and bundle store are read from. */
  readonly env?: NodeJS.ProcessEnv
}

export function createDefaultVersionReleaseService(
  env: NodeJS.ProcessEnv = process.env
): PluginVersionReleaseService {
  const root = env.SARA_PLUGIN_BUNDLE_STORE_DIR?.trim()
  return new PluginVersionReleaseService({
    db: getDatabase() as unknown as Kysely<any>,
    bundleStoreRoot: root ? root : null,
    trustedKeys: createTrustedPublisherKeyRegistry(REVIEWED_TRUSTED_PUBLISHER_KEYS),
  })
}

/**
 * The release bundle store is an immutable directory tree `<dir>/sha256/<bundleSha256>`. Without
 * `SARA_PLUGIN_BUNDLE_STORE_DIR` the lifecycle has no bundle reader and `test` answers 503.
 */
export function createDefaultLifecycleService(
  env: NodeJS.ProcessEnv = process.env
): ReleaseLifecycleService {
  const root = env.SARA_PLUGIN_BUNDLE_STORE_DIR?.trim()
  return new ReleaseLifecycleService({
    db: getDatabase() as unknown as Kysely<any>,
    bundleReader: root ? createDirectoryBundleReader(resolveBundleStoreRoot(root)) : null,
  })
}

const LIFECYCLE_REFUSAL_STATUS: Readonly<Record<ReleaseLifecycleRefusalCode, number>> = {
  invalid_input: 400,
  installation_not_found: 404,
  release_not_found: 404,
  plugin_version_not_visible: 404,
  installation_state_refused: 409,
  plugin_blocked: 409,
  release_status_refused: 409,
  release_lineage_stale: 409,
  storage_incomplete: 409,
  manifest_invalid: 422,
  permission_approval_required: 409,
  no_active_release: 409,
  no_rollback_target: 409,
  active_release_changed: 409,
  storage_not_empty: 409,
  storage_still_provisioned: 409,
  bundle_store_unavailable: 503,
  installation_busy: 503,
  storage_refused: 409,
}

const INSTALLATION_REFUSAL_STATUS: Readonly<Record<InstallationAdminRefusalCode, number>> = {
  invalid_input: 400,
  tenant_not_found: 404,
  plugin_not_found: 404,
  installation_not_found: 404,
  release_not_found: 404,
  installation_exists: 409,
  installation_state_refused: 409,
  release_status_refused: 409,
  approval_scopes_mismatch: 409,
  approval_exists: 409,
  installation_busy: 503,
  permission_store_unavailable: 503,
}

const CONFIGURATION_REFUSAL_STATUS: Readonly<Record<PluginConfigurationRefusalCode, number>> = {
  invalid_input: 400,
  settings_rejected: 400,
  secret_not_declared: 400,
  installation_not_found: 404,
  secret_not_found: 404,
  installation_state_refused: 409,
  no_active_release: 409,
  manifest_invalid: 409,
  settings_revision_conflict: 409,
}

const INVOCATION_REFUSAL_STATUS: Readonly<Record<InstallationInvocationRefusalCode, number>> = {
  invalid_input: 400,
  unknown_handler: 400,
  installation_not_found: 404,
  installation_not_active: 409,
  no_active_release: 409,
  release_not_eligible: 409,
  plugin_version_not_released: 409,
  manifest_invalid: 409,
  bundle_integrity_failed: 409,
  claim_refused: 409,
  invocation_type_not_declared: 409,
  bundle_store_unavailable: 503,
  bundle_unavailable: 503,
}

export { createDefaultConfigurationService, createDefaultInvocationService }

const UUID_PARAM = {
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
} as const

interface LifecycleParams {
  readonly tenantId: string
  readonly installationId: string
  readonly releaseId?: string
}

const LIFECYCLE_BASE = '/api/admin/plugins/tenants/:tenantId/installations/:installationId'

function createDefaultRegistrationService(): PluginVersionRegistrationService {
  return new PluginVersionRegistrationService({
    store: new KyselyRegistrationStore(getDatabase() as unknown as Kysely<any>),
    trustedKeys: createTrustedPublisherKeyRegistry(REVIEWED_TRUSTED_PUBLISHER_KEYS),
  })
}

/**
 * Platform-admin plugin catalog administration (PLAT-103).
 *
 * `POST /api/admin/plugins/versions` registers a signed plugin version into the global catalog.
 * The route owns authentication and the platform-admin gate (preHandlers, so the gate is visible to
 * `route-auth-guard.spec`); `PluginVersionRegistrationService` owns every content, trust and
 * signature decision and refuses before any write. Response codes are the service's bounded codes;
 * no database message is ever echoed.
 *
 * `POST /api/admin/plugins/versions/:versionId/release` verifies a registered version against its
 * unpacked bundle in the bundle store and moves it to validated/released
 * (`PluginVersionReleaseService`); without it no registered version is stageable.
 *
 * PLAT-105 lifecycle, under `/api/admin/plugins/tenants/:tenantId/installations/:installationId`:
 * stage (`POST releases`), test (`POST releases/:releaseId/test`), activate
 * (`POST releases/:releaseId/activate`), rollback, uninstall and uninstall/complete. Same gate;
 * `ReleaseLifecycleService` runs each transition as sara_app under the named tenant's RLS (never a
 * platform-admin bypass), so an installation of another tenant is simply not found.
 *
 * Installation administration, same gate and same tenant-RLS rule
 * (`PluginInstallationAdminService`): create (`POST …/installations`), list (`GET …/installations`),
 * read (`GET …/installations/:installationId`), disable, enable and permission-approvals. The read
 * also carries `activeVersion` (the active release's manifest version, its `ui.surfaces` reduced to
 * id/title/entry/kind and its declared scopes) and `effectiveScopes` (PLAT-106's
 * `readEffectiveGrants`, tenant-scoped, no user) -- PLG-L03's installation detail page.
 */
export async function pluginAdminRoutes(
  fastify: FastifyInstance,
  options: PluginAdminRoutesOptions = {}
): Promise<void> {
  const routeEnv = options.env ?? process.env
  let service = options.registrationService ?? null
  const registrationService = () => (service ??= createDefaultRegistrationService())

  fastify.post(
    '/api/admin/plugins/versions',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Register a signed plugin version into the global plugin catalog',
      },
    },
    async (request, reply) => {
      try {
        const result = await registrationService().register(request.body, {
          actorId: request.user!.id,
          requestId: request.id,
        })
        return reply.status(result.status === 'registered' ? 201 : 200).send(result)
      } catch (error) {
        if (error instanceof PluginRegistrationError) {
          if (error.statusCode >= 500) {
            // A 5xx is ours, not the caller's: the operator needs the SQLSTATE and the original
            // error. Both go to the log only — the response below carries the bounded code. The
            // cause is summarized, never logged raw (see summarizeRegistrationCause).
            request.log.error(
              {
                code: error.code,
                details: error.details,
                sqlState: error.sqlState,
                err: summarizeRegistrationCause(error.cause ?? error),
              },
              'Plugin version registration failed'
            )
          } else {
            request.log.warn(
              { code: error.code, details: error.details, sqlState: error.sqlState },
              'Plugin version registration refused'
            )
          }
          return reply.status(error.statusCode).send({
            error: error.message,
            code: error.code,
            ...(error.details && error.details.length > 0 ? { details: error.details } : {}),
          })
        }
        request.log.error(
          { err: summarizeRegistrationCause(error) },
          'Plugin version registration failed'
        )
        return reply.status(500).send({
          error: 'Plugin version registration failed.',
          code: 'PLUGIN_REGISTRATION_FAILED',
        })
      }
    }
  )

  let versionRelease = options.versionReleaseService ?? null
  const versionReleaseService = () => (versionRelease ??= createDefaultVersionReleaseService())

  fastify.post(
    '/api/admin/plugins/versions/:versionId/release',
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Verify a registered version against its stored bundle bytes and release it',
        params: {
          type: 'object',
          required: ['versionId'],
          properties: { versionId: UUID_PARAM },
        },
      },
    },
    async (request, reply) => {
      try {
        const result = await versionReleaseService().release(
          (request.params as { versionId: string }).versionId,
          { actorId: request.user!.id, requestId: String(request.id).slice(0, 200) }
        )
        return reply.status(200).send(result)
      } catch (error) {
        if (error instanceof PluginVersionReleaseError) {
          request.log.warn(
            { code: error.code, detail: error.detail },
            'Plugin version release refused'
          )
          return reply.status(error.statusCode).send({
            error: 'Plugin version release refused.',
            code: error.code,
            ...(error.detail ? { detail: error.detail } : {}),
          })
        }
        request.log.error(
          { err: summarizeRegistrationCause(error) },
          'Plugin version release failed'
        )
        return reply
          .status(500)
          .send({ error: 'Plugin version release failed.', code: 'PLUGIN_VERSION_RELEASE_FAILED' })
      }
    }
  )

  let lifecycle = options.lifecycleService ?? null
  const lifecycleService = () => (lifecycle ??= createDefaultLifecycleService())

  const baseOf = (request: FastifyRequest) => {
    const params = request.params as LifecycleParams
    return {
      tenantId: params.tenantId,
      installationId: params.installationId,
      actor: { type: 'platform_admin' as const, id: request.user!.id },
      requestId: String(request.id).slice(0, 200),
    }
  }

  /** Bounded codes only: no database message or stack is ever echoed to the caller. */
  const sendLifecycleError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof ReleaseLifecycleRefusedError) {
      request.log.warn(
        { code: error.code, storageCode: error.storageCode },
        'Plugin lifecycle transition refused'
      )
      const status =
        error.code === 'storage_refused' && error.storageCode === 'installation_busy'
          ? 503
          : LIFECYCLE_REFUSAL_STATUS[error.code]
      return reply.status(status).send({
        error: 'Plugin lifecycle transition refused.',
        code: error.code,
        ...(error.storageCode ? { storageCode: error.storageCode } : {}),
      })
    }
    if (error instanceof ReleaseLifecycleStorageFailedError) {
      request.log.warn(
        { storageCode: error.storageCode, migrationKey: error.migrationKey },
        'Plugin release storage apply failed'
      )
      return reply.status(422).send({
        error: 'Plugin release storage apply failed; the release is marked failed.',
        code: 'storage_failed',
        storageCode: error.storageCode,
        migrationKey: error.migrationKey,
        releaseMarkedFailed: error.releaseMarkedFailed,
      })
    }
    request.log.error({ err: summarizeRegistrationCause(error) }, 'Plugin lifecycle failed')
    return reply
      .status(500)
      .send({ error: 'Plugin lifecycle transition failed.', code: 'PLUGIN_LIFECYCLE_FAILED' })
  }

  const installationParams = {
    type: 'object',
    required: ['tenantId', 'installationId'],
    properties: { tenantId: UUID_PARAM, installationId: UUID_PARAM },
  } as const
  const releaseParams = {
    type: 'object',
    required: ['tenantId', 'installationId', 'releaseId'],
    properties: { tenantId: UUID_PARAM, installationId: UUID_PARAM, releaseId: UUID_PARAM },
  } as const

  fastify.post(
    `${LIFECYCLE_BASE}/releases`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Stage a released plugin version as a new release of one installation',
        params: installationParams,
        body: {
          type: 'object',
          required: ['pluginVersionId'],
          additionalProperties: false,
          properties: { pluginVersionId: UUID_PARAM },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = request.body as { pluginVersionId: string }
        const result = await lifecycleService().stage({
          ...baseOf(request),
          pluginVersionId: body.pluginVersionId,
        })
        return reply.status(201).send(result)
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/releases/:releaseId/test`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Apply a staged release storage and mark it eligible',
        params: releaseParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { approveDestructive: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = (request.body ?? {}) as { approveDestructive?: boolean }
        const result = await lifecycleService().test({
          ...baseOf(request),
          releaseId: (request.params as LifecycleParams).releaseId!,
          approveDestructive: body.approveDestructive === true,
        })
        return reply.status(200).send(result)
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/releases/:releaseId/activate`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Atomically point the installation publication at an eligible release',
        params: releaseParams,
      },
    },
    async (request, reply) => {
      try {
        const result = await lifecycleService().activate({
          ...baseOf(request),
          releaseId: (request.params as LifecycleParams).releaseId!,
        })
        return reply.status(200).send(result)
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/rollback`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Point the publication back at the previous release; storage is not touched',
        params: installationParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { expectedActiveReleaseId: UUID_PARAM },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = (request.body ?? {}) as { expectedActiveReleaseId?: string }
        const result = await lifecycleService().rollback({
          ...baseOf(request),
          ...(body.expectedActiveReleaseId
            ? { expectedActiveReleaseId: body.expectedActiveReleaseId }
            : {}),
        })
        return reply.status(200).send(result)
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/uninstall`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Request uninstall of an installation whose storage is empty',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        return reply.status(200).send(await lifecycleService().requestUninstall(baseOf(request)))
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/uninstall/complete`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Record uninstall after the reviewed template rollback removed storage',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        return reply.status(200).send(await lifecycleService().completeUninstall(baseOf(request)))
      } catch (error) {
        return sendLifecycleError(request, reply, error)
      }
    }
  )

  let installations = options.installationService ?? null
  const installationService = () =>
    (installations ??= new PluginInstallationAdminService({
      db: getDatabase() as unknown as Kysely<any>,
    }))

  /** Bounded codes only: no database message or stack is ever echoed to the caller. */
  const sendInstallationError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof InstallationAdminRefusedError) {
      request.log.warn({ code: error.code }, 'Plugin installation administration refused')
      return reply.status(INSTALLATION_REFUSAL_STATUS[error.code]).send({
        error: 'Plugin installation administration refused.',
        code: error.code,
      })
    }
    request.log.error(
      { err: summarizeRegistrationCause(error) },
      'Plugin installation administration failed'
    )
    return reply.status(500).send({
      error: 'Plugin installation administration failed.',
      code: 'PLUGIN_INSTALLATION_ADMIN_FAILED',
    })
  }

  const tenantParams = {
    type: 'object',
    required: ['tenantId'],
    properties: { tenantId: UUID_PARAM },
  } as const
  const INSTALLATIONS = '/api/admin/plugins/tenants/:tenantId/installations'

  fastify.post(
    INSTALLATIONS,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Create a draft installation of a catalog plugin for one tenant',
        params: tenantParams,
        body: {
          type: 'object',
          required: ['pluginId'],
          additionalProperties: false,
          properties: { pluginId: UUID_PARAM },
        },
      },
    },
    async (request, reply) => {
      try {
        const params = request.params as { tenantId: string }
        const body = request.body as { pluginId: string }
        const result = await installationService().create({
          tenantId: params.tenantId,
          pluginId: body.pluginId,
          actor: { type: 'platform_admin', id: request.user!.id },
          requestId: String(request.id).slice(0, 200),
        })
        return reply.status(201).send(result)
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  fastify.get(
    INSTALLATIONS,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'List the tenant plugin installations with their active publication',
        params: tenantParams,
      },
    },
    async (request, reply) => {
      try {
        const params = request.params as { tenantId: string }
        const list = await installationService().list({ tenantId: params.tenantId })
        return reply.status(200).send({ installations: list })
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  fastify.get(
    LIFECYCLE_BASE,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Read one tenant plugin installation with its active publication',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        const params = request.params as LifecycleParams
        return reply.status(200).send(
          await installationService().get({
            tenantId: params.tenantId,
            installationId: params.installationId,
          })
        )
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/disable`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Disable an installation: it stops resolving and holds no effective scope',
        params: installationParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = (request.body ?? {}) as { reason?: string }
        const result = await installationService().disable({
          ...baseOf(request),
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
        })
        return reply.status(200).send(result)
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/enable`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Re-enable a disabled installation',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        return reply.status(200).send(await installationService().enable(baseOf(request)))
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  fastify.post(
    `${LIFECYCLE_BASE}/permission-approvals`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Approve exactly the permission scopes a staged or eligible release declares',
        params: installationParams,
        body: {
          type: 'object',
          required: ['releaseId', 'scopes'],
          additionalProperties: false,
          properties: {
            releaseId: UUID_PARAM,
            scopes: {
              type: 'array',
              maxItems: 200,
              items: { type: 'string', minLength: 1, maxLength: 160 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = request.body as { releaseId: string; scopes: string[] }
        const result = await installationService().approvePermissions({
          ...baseOf(request),
          releaseId: body.releaseId,
          scopes: body.scopes,
        })
        return reply.status(201).send(result)
      } catch (error) {
        return sendInstallationError(request, reply, error)
      }
    }
  )

  let configurations = options.configurationService ?? null
  const configurationService = () => (configurations ??= createDefaultConfigurationService())

  /** Bounded codes only. A secret value is never logged or echoed: only the refusal code is. */
  const sendConfigurationError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
    if (error instanceof PluginConfigurationRefusedError) {
      request.log.warn({ code: error.code, detail: error.detail }, 'Plugin configuration refused')
      return reply.status(CONFIGURATION_REFUSAL_STATUS[error.code]).send({
        error: 'Plugin configuration refused.',
        code: error.code,
        ...(error.detail === null ? {} : { detail: error.detail }),
      })
    }
    // Name and SQLSTATE only: never a message that could carry a submitted value.
    const cause = error as { name?: unknown; code?: unknown } | null
    request.log.error(
      {
        err: {
          name: typeof cause?.name === 'string' ? cause.name : 'unknown',
          code: typeof cause?.code === 'string' ? cause.code : undefined,
        },
      },
      'Plugin configuration failed'
    )
    return reply
      .status(500)
      .send({ error: 'Plugin configuration failed.', code: 'PLUGIN_CONFIGURATION_FAILED' })
  }

  const secretParams = {
    type: 'object',
    required: ['tenantId', 'installationId', 'key'],
    properties: {
      tenantId: UUID_PARAM,
      installationId: UUID_PARAM,
      key: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$', maxLength: 160 },
    },
  } as const

  fastify.get(
    `${LIFECYCLE_BASE}/settings`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Read the latest settings revision of an installation and its manifest defaults',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        const params = request.params as LifecycleParams
        return reply.status(200).send(
          await configurationService().getSettings({
            tenantId: params.tenantId,
            installationId: params.installationId,
          })
        )
      } catch (error) {
        return sendConfigurationError(request, reply, error)
      }
    }
  )

  fastify.put(
    `${LIFECYCLE_BASE}/settings`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Write the next settings revision, admitted against the active release schema',
        params: installationParams,
        body: {
          type: 'object',
          required: ['values', 'expectedRevision'],
          additionalProperties: false,
          properties: {
            values: { type: 'object' },
            expectedRevision: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const body = request.body as { values: unknown; expectedRevision: number }
        return reply.status(200).send(
          await configurationService().putSettings({
            ...baseOf(request),
            values: body.values,
            expectedRevision: body.expectedRevision,
          })
        )
      } catch (error) {
        return sendConfigurationError(request, reply, error)
      }
    }
  )

  fastify.get(
    `${LIFECYCLE_BASE}/secrets`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'List the declared secrets of an installation with their status (never values)',
        params: installationParams,
      },
    },
    async (request, reply) => {
      try {
        const params = request.params as LifecycleParams
        return reply.status(200).send(
          await configurationService().listSecrets({
            tenantId: params.tenantId,
            installationId: params.installationId,
          })
        )
      } catch (error) {
        return sendConfigurationError(request, reply, error)
      }
    }
  )

  fastify.put(
    `${LIFECYCLE_BASE}/secrets/:key`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Store (encrypted) the value of one declared secret; the value is never returned',
        params: secretParams,
        body: {
          type: 'object',
          required: ['value'],
          additionalProperties: false,
          properties: { value: { type: 'string', minLength: 1, maxLength: 8192 } },
        },
      },
    },
    async (request, reply) => {
      try {
        const { key } = request.params as { key: string }
        const body = request.body as { value: string }
        return reply
          .status(200)
          .send(
            await configurationService().putSecret({ ...baseOf(request), key, value: body.value })
          )
      } catch (error) {
        return sendConfigurationError(request, reply, error)
      }
    }
  )

  fastify.delete(
    `${LIFECYCLE_BASE}/secrets/:key`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Delete the stored value of one secret of an installation',
        params: secretParams,
      },
    },
    async (request, reply) => {
      try {
        const { key } = request.params as { key: string }
        return reply
          .status(200)
          .send(await configurationService().deleteSecret({ ...baseOf(request), key }))
      } catch (error) {
        return sendConfigurationError(request, reply, error)
      }
    }
  )

  let invocations = options.invocationService ?? null
  const invocationService = () => (invocations ??= createDefaultInvocationService(routeEnv))

  fastify.post(
    `${LIFECYCLE_BASE}/invocations`,
    {
      preHandler: [requireAuth, requirePlatformAdmin],
      schema: {
        tags: ['admin', 'Plugins'],
        summary: 'Invoke one handler of the active release of an installation (dev/demo only)',
        params: installationParams,
        body: {
          type: 'object',
          required: ['handler'],
          additionalProperties: false,
          properties: {
            handler: { type: 'string', minLength: 1, maxLength: 160 },
            input: { type: 'object' },
          },
        },
      },
    },
    async (request, reply) => {
      // Same gate as the runner-host probe route: the supervisor runs inside Core (TD-046).
      if (!isDevelopmentOrDemoRuntime(routeEnv)) {
        return reply.status(503).send({
          error: 'Plugin invocation is not available in this environment.',
          code: 'PLUGIN_RUNNER_HOST_NOT_AVAILABLE',
        })
      }
      const params = request.params as LifecycleParams
      const body = request.body as { handler: string; input?: Record<string, unknown> }
      try {
        const result = await invocationService().invoke({
          tenantId: params.tenantId,
          installationId: params.installationId,
          handler: body.handler,
          input: (body.input ?? {}) as JsonValue,
          actor: { type: 'platform_admin', id: request.user!.id },
          requestId: String(request.id).slice(0, 200),
        })
        return reply.status(200).send(result)
      } catch (error) {
        if (error instanceof InstallationInvocationRefusedError) {
          // error.message may name a host path or a database detail: log only.
          request.log.warn(
            { code: error.code, err: summarizeRegistrationCause(error) },
            'Plugin invocation refused'
          )
          return reply.status(INVOCATION_REFUSAL_STATUS[error.code]).send({
            error: 'Plugin invocation refused.',
            code: error.code,
          })
        }
        request.log.error({ err: summarizeRegistrationCause(error) }, 'Plugin invocation failed')
        return reply
          .status(500)
          .send({ error: 'Plugin invocation failed.', code: 'PLUGIN_INVOCATION_FAILED' })
      }
    }
  )
}
