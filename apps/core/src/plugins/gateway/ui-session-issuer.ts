import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { MAX_UI_SESSION_TTL_SECONDS, type UiSession } from '@sara/plugin-contracts'
import { z } from 'zod'

import { parseExactHttpsOrigin } from './config'
import type { PublicationAuthorityPort } from './publication-authority'
import { evaluatePointer } from './resolution-service'
import type { UiSessionTokenCodec } from './ui-session-token'

/**
 * Issues the short-lived UI session token the product host hands to the plugin gateway's
 * bootstrap (`POST <gateway>/v1/ui-sessions/bootstrap`, `apps/plugin-gateway/src/server.ts`).
 *
 * This is the issuing half of `ui-session-token.ts`; the verifying half is
 * `resolution-service.ts`, which the gateway calls with the token. Every binding Core decides here
 * (tenant, actor, installation, active release, epoch, bundle hash, surface, gateway and product
 * origin) is re-checked there against current state, so issuing is not the authority on its own:
 * a token for an installation disabled a second later is refused at bootstrap.
 *
 * Refusals, all with a bounded code and never a database message:
 * - 400 `product_origin_invalid`: the request's `Origin` is not an exact https origin (or is the
 *   gateway itself). The gateway compares the session's product origin with the `Origin` of the
 *   bootstrap request, so a token bound to anything else could never be used.
 * - 403 `surface_scope_not_granted`: the installation does not hold the surface's `required_scope`.
 * - 404 `installation_not_found` (absent, or another tenant's: the read is tenant-RLS),
 *   `surface_not_declared` (the active release's manifest has no surface with that key).
 * - 409 `installation_not_active` (with the state), `publication_not_serveable` (release revoked,
 *   version not released, plugin blocked).
 * - 503 `plugin_ui_unconfigured` / `plugin_ui_unavailable`.
 */
export const UI_SESSION_BOOTSTRAP_PATH = '/v1/ui-sessions/bootstrap'
/** The gateway's frame shell: loads the session's module entrypoint inside the sandbox. */
export const UI_FRAME_PATH = '/v1/ui-frame'

/** One process identity for `issuer_instance_id`: a restart is a different issuer instance. */
const ISSUER_INSTANCE_ID = randomUUID()

const ManifestSurfacesSchema = z.object({
  ui: z.object({
    surfaces: z
      .array(
        z.object({
          key: z.string(),
          route: z.string(),
          entrypoint: z.string(),
          required_scope: z.string(),
        })
      )
      .max(100),
  }),
})

export interface InstallationGrantsPort {
  /** `null` when the installation is not visible to the tenant. */
  read(input: { readonly tenantId: string; readonly installationId: string }): Promise<{
    readonly permissionEpoch: number
    readonly effectiveScopes: readonly string[]
  } | null>
}

export interface UiSessionIssuerDeps {
  readonly tokens: UiSessionTokenCodec | null
  readonly gatewayOrigin: string | null
  readonly publications: PublicationAuthorityPort
  readonly grants: InstallationGrantsPort
  readonly now?: () => number
  readonly ttlSeconds?: number
}

export interface IssueUiSessionInput {
  readonly tenantId: string
  readonly actorId: string
  readonly tenantRole: string | null
  readonly installationId: string
  readonly surfaceKey: string
  readonly productOrigin: string | undefined
}

export interface IssuedUiSession {
  readonly token: string
  readonly sessionId: string
  /** One-time value the frame echoes back over the channel; its SHA-256 is in the token. */
  readonly nonce: string
  readonly bundleSha256: string
  readonly bootstrapUrl: string
  readonly frameUrl: string
  readonly expiresAt: string
}

export type IssueUiSessionOutcome =
  | { readonly status: 200; readonly body: IssuedUiSession }
  | {
      readonly status: 400 | 403 | 404 | 409 | 503
      readonly code: string
      readonly state?: string
    }

export class PluginUiSessionIssuer {
  readonly #deps: UiSessionIssuerDeps

  constructor(deps: UiSessionIssuerDeps) {
    this.#deps = deps
  }

  async issue(input: IssueUiSessionInput): Promise<IssueUiSessionOutcome> {
    const { tokens, gatewayOrigin } = this.#deps
    if (tokens === null || gatewayOrigin === null) {
      return { status: 503, code: 'plugin_ui_unconfigured' }
    }
    const productOrigin = parseExactHttpsOrigin(input.productOrigin)
    if (productOrigin === null || productOrigin === gatewayOrigin) {
      return { status: 400, code: 'product_origin_invalid' }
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
    const publication = evaluated.publication

    const manifest = ManifestSurfacesSchema.safeParse(pointer.manifestJson)
    const surface = manifest.success
      ? manifest.data.ui.surfaces.find((candidate) => candidate.key === input.surfaceKey)
      : undefined
    if (surface === undefined) return { status: 404, code: 'surface_not_declared' }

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

    const nowMs = (this.#deps.now ?? Date.now)()
    const ttlSeconds = Math.min(
      this.#deps.ttlSeconds ?? MAX_UI_SESSION_TTL_SECONDS,
      MAX_UI_SESSION_TTL_SECONDS
    )
    const issuedAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString()
    const nonce = randomBytes(32).toString('base64url')
    const session: UiSession = {
      session_id: randomUUID(),
      issuer: 'sara-core',
      issuer_instance_id: ISSUER_INSTANCE_ID,
      actor_id: input.actorId,
      tenant_id: input.tenantId,
      installation_id: input.installationId,
      surface_key: surface.key,
      surface_route: surface.route,
      gateway_origin: gatewayOrigin,
      product_origin: productOrigin,
      asset_url: `${gatewayOrigin}/sha256/${publication.bundle_sha256}/${surface.entrypoint}`,
      bootstrap_nonce_sha256: createHash('sha256').update(nonce, 'utf8').digest('hex'),
      // Core has no browser-session identifier of its own; every issuance is its own browser
      // session, which is what the gateway and the host bind to.
      browser_session_id: randomUUID(),
      immutable_release_id: publication.immutable_release_id,
      release_epoch: publication.release_epoch,
      permission_epoch: grants.permissionEpoch,
      granted_scopes: [...grants.effectiveScopes],
      issued_at: issuedAt,
      expires_at: expiresAt,
      max_expires_at: expiresAt,
      ttl_seconds: ttlSeconds,
      revoked_at: null,
      revocation_reason: null,
    }

    let token: string
    try {
      token = tokens.issue({ session, publicationId: publication.publication_id })
    } catch {
      // The session failed its own contract (e.g. a manifest route or entrypoint the UI-session
      // schema refuses): Core never issues a token it would itself refuse.
      return { status: 503, code: 'plugin_ui_unavailable' }
    }
    return {
      status: 200,
      body: {
        token,
        sessionId: session.session_id,
        nonce,
        bundleSha256: publication.bundle_sha256,
        bootstrapUrl: `${gatewayOrigin}${UI_SESSION_BOOTSTRAP_PATH}`,
        frameUrl: `${gatewayOrigin}${UI_FRAME_PATH}`,
        expiresAt,
      },
    }
  }
}
