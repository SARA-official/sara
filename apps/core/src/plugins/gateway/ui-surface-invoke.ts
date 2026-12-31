import type { JsonValue } from '@sara/plugin-contracts'
import { z } from 'zod'

import {
  InstallationInvocationRefusedError,
  type InstallationInvocationRefusalCode,
  type InstallationInvocationService,
} from '../runner-host/installation-invocation'

import type { PublicationAuthorityPort } from './publication-authority'
import { evaluatePointer } from './resolution-service'
import type { InstallationGrantsPort } from './ui-session-issuer'
import type { UiSessionTokenCodec } from './ui-session-token'

/**
 * A plugin surface asks for data (dev-control 0.7.0: the sessions surface calls
 * `projector.status`). The frame has no network of its own; it posts a `ui_request` over the
 * host's verified channel, the product host forwards it here with the UI session token it holds,
 * and this decides whether the call runs.
 *
 * Every condition must hold, in this order (each refusal a bounded code, never a database or host
 * message):
 * - 503 `plugin_ui_unconfigured`: no signing key or gateway origin, so no token can be verified.
 * - 401 `ui_session_required`: no token in the request.
 * - 404 `installation_not_found`: the installation is absent or another tenant's (tenant RLS).
 * - 401 `ui_session_expired` / `ui_session_invalid`: the token is expired, forged, tampered,
 *   malformed, or bound to another gateway origin.
 * - 403 `ui_session_binding_mismatch`: the token is valid but was issued to another tenant, actor,
 *   installation or surface than this request names.
 * - 409 `installation_not_active` (with the state) / `publication_not_serveable`.
 * - 410 `ui_session_stale`: the installation's active release moved since the token was issued.
 * - 404 `surface_not_declared`; 403 `handler_not_allowed_for_surface`: the active manifest's surface
 *   does not list the handler in `handlers`. Absent `handlers` allows nothing.
 * - 403 `surface_scope_not_granted`: the installation no longer holds the surface's scope.
 * - 503 `plugin_runner_host_not_available`: this process may not run plugins.
 * - the invocation service's own refusals, and 502 when the run did not succeed.
 *
 * The run is a `ui_request` invocation by the session's user (their own denies narrow it), audited
 * by `InstallationInvocationService` like every other invocation.
 */

export const MAX_SURFACE_INVOKE_INPUT_BYTES = 16_384

const ManifestSurfaceHandlersSchema = z.object({
  ui: z.object({
    surfaces: z
      .array(
        z.object({
          key: z.string(),
          required_scope: z.string(),
          handlers: z.array(z.string()).max(50).optional(),
        })
      )
      .max(100),
  }),
})

const PLUGIN_ERROR_CODE = /^PLUGIN_[A-Z_]{1,60}$/u

const REFUSAL_STATUS: Readonly<Record<InstallationInvocationRefusalCode, 400 | 409 | 503>> = {
  invalid_input: 400,
  unknown_handler: 409,
  installation_not_found: 409,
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

export interface SurfaceInvokeDeps {
  readonly tokens: UiSessionTokenCodec | null
  readonly gatewayOrigin: string | null
  readonly publications: PublicationAuthorityPort
  readonly grants: InstallationGrantsPort
  readonly invocations: Pick<InstallationInvocationService, 'invoke'>
  /**
   * Whether this process may run a plugin at all (`isDevelopmentOrDemoRuntime`: the supervisor
   * runs inside Core, TD-046). Asked last, so every authorization answer stays the same everywhere.
   */
  readonly runnerAvailable: () => boolean
  readonly now?: () => number
}

export interface SurfaceInvokeInput {
  readonly tenantId: string
  readonly actorId: string
  readonly tenantRole: string | null
  readonly installationId: string
  readonly surfaceKey: string
  readonly sessionToken: unknown
  readonly handler: string
  readonly input: JsonValue
  readonly requestId?: string
}

export type SurfaceInvokeOutcome =
  | { readonly status: 200; readonly result: JsonValue }
  | {
      readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 502 | 503
      readonly code: string
      readonly state?: string
    }

export class PluginSurfaceInvokeGate {
  readonly #deps: SurfaceInvokeDeps

  constructor(deps: SurfaceInvokeDeps) {
    this.#deps = deps
  }

  async invoke(input: SurfaceInvokeInput): Promise<SurfaceInvokeOutcome> {
    const { tokens, gatewayOrigin } = this.#deps
    if (tokens === null || gatewayOrigin === null) {
      return { status: 503, code: 'plugin_ui_unconfigured' }
    }
    if (typeof input.sessionToken !== 'string' || input.sessionToken.length === 0) {
      return { status: 401, code: 'ui_session_required' }
    }
    if (Buffer.byteLength(JSON.stringify(input.input), 'utf8') > MAX_SURFACE_INVOKE_INPUT_BYTES) {
      return { status: 400, code: 'input_too_large' }
    }

    const read = await this.#deps.publications.readPublication({
      context: {
        tenantId: input.tenantId,
        userId: input.actorId,
        tenantRole: input.tenantRole,
        isPlatformAdmin: false,
      },
      installationId: input.installationId,
    })
    if (read.kind === 'absent') return { status: 404, code: 'installation_not_found' }
    if (read.kind === 'unavailable') return { status: 503, code: 'plugin_ui_unavailable' }

    const verified = tokens.verify(input.sessionToken, (this.#deps.now ?? Date.now)())
    if (!verified.ok) {
      return {
        status: 401,
        code: verified.reason === 'expired' ? 'ui_session_expired' : 'ui_session_invalid',
      }
    }
    const { session, claims } = verified
    if (session.gateway_origin !== gatewayOrigin) {
      return { status: 401, code: 'ui_session_invalid' }
    }
    if (
      session.tenant_id !== input.tenantId ||
      session.actor_id !== input.actorId ||
      session.installation_id !== input.installationId ||
      session.surface_key !== input.surfaceKey
    ) {
      return { status: 403, code: 'ui_session_binding_mismatch' }
    }

    const pointer = read.pointer
    if (pointer.installationState !== 'active') {
      return { status: 409, code: 'installation_not_active', state: pointer.installationState }
    }
    const evaluated = evaluatePointer(pointer)
    if (!evaluated.ok) {
      return evaluated.status === 503
        ? { status: 503, code: 'plugin_ui_unavailable' }
        : { status: 409, code: 'publication_not_serveable' }
    }
    if (
      evaluated.publication.immutable_release_id !== session.immutable_release_id ||
      evaluated.publication.release_epoch !== session.release_epoch ||
      evaluated.publication.publication_id !== claims.publication_id
    ) {
      return { status: 410, code: 'ui_session_stale' }
    }

    const manifest = ManifestSurfaceHandlersSchema.safeParse(pointer.manifestJson)
    const surface = manifest.success
      ? manifest.data.ui.surfaces.find((candidate) => candidate.key === input.surfaceKey)
      : undefined
    if (surface === undefined) return { status: 404, code: 'surface_not_declared' }
    if (!(surface.handlers ?? []).includes(input.handler)) {
      return { status: 403, code: 'handler_not_allowed_for_surface' }
    }

    let grants: Awaited<ReturnType<InstallationGrantsPort['read']>>
    try {
      grants = await this.#deps.grants.read({
        tenantId: input.tenantId,
        installationId: input.installationId,
      })
    } catch {
      return { status: 503, code: 'plugin_ui_unavailable' }
    }
    if (grants === null) return { status: 404, code: 'installation_not_found' }
    if (!grants.effectiveScopes.includes(surface.required_scope)) {
      return { status: 403, code: 'surface_scope_not_granted' }
    }

    if (!this.#deps.runnerAvailable()) {
      return { status: 503, code: 'plugin_runner_host_not_available' }
    }

    let invoked: Awaited<ReturnType<InstallationInvocationService['invoke']>>
    try {
      invoked = await this.#deps.invocations.invoke({
        tenantId: input.tenantId,
        installationId: input.installationId,
        handler: input.handler,
        input: input.input,
        actor: { type: 'user', id: input.actorId },
        invocationType: 'ui_request',
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      })
    } catch (error) {
      if (error instanceof InstallationInvocationRefusedError) {
        return { status: REFUSAL_STATUS[error.code], code: error.code }
      }
      throw error
    }
    const outcome = invoked.outcome
    if (outcome.status !== 'completed') return { status: 502, code: 'plugin_run_failed' }
    const completion = outcome.completion
    if (completion.attemptState !== 'succeeded' || completion.error !== null) {
      const code = completion.error?.code
      return {
        status: 502,
        code: typeof code === 'string' && PLUGIN_ERROR_CODE.test(code) ? code : 'plugin_run_failed',
      }
    }
    return { status: 200, result: (completion.result ?? null) as JsonValue }
  }
}
