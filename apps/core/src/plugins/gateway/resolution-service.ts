import { BundleRelativePathSchema, Sha256Schema, type UiSession } from '@sara/plugin-contracts'
import { z } from 'zod'

import type { BootstrappedPublicationRegistry } from './bootstrapped-publications'
import type { ContentTreePort } from './content-tree-store'
import {
  derivePublicationId,
  type PublicationAuthorityPort,
  type PublicationPointer,
} from './publication-authority'
import { deriveUiAssetScope, isUiAssetPath } from './ui-asset-scope'
import type { UiSessionTokenCodec } from './ui-session-token'

/**
 * Core's side of the plugin gateway authority contract (PLAT-302/303; `apps/plugin-gateway`
 * `src/authority.ts` is the client). Two resolutions, both read-only:
 *
 * - `resolveSession(session_token, bundle_sha256)` -> `{session, publication}`
 * - `resolveAsset(bundle_sha256, asset_path)`      -> `{publication, asset}`
 *
 * Status discipline, which the gateway relies on: `200` only with a body of exactly the contract's
 * keys; `401`/`403`/`404`/`410` are denials; every other status (here: `400`, `503`) is
 * "unavailable". The gateway refuses the browser request in both cases, so the choice between deny
 * and unavailable is about observability, never about letting something through.
 *
 * - 401: the token is absent, malformed, forged, tampered, expired, not yet valid, or bound to a
 *   different gateway origin.
 * - 403: the token is valid but its actor no longer has access to its tenant, or the requested
 *   bundle hash is not the one the session was issued for.
 * - 404: the installation or publication does not exist in that tenant (or RLS hides it), an asset
 *   hash no verified session has bootstrapped, a path outside the UI the manifest declares
 *   (`ui-asset-scope.ts`: backend code, migrations and the manifest are never described), or a
 *   path that is not in the content tree.
 * - 410: the publication moved (different release, epoch or hash), the installation is no longer
 *   `active`, the release/version was revoked, or the plugin is `blocked` in the catalog. This is
 *   where revocation lives.
 * - 503: signing key / gateway origin / content root not configured, plugin tables absent, the
 *   database or content store failing, or an integrity violation in stored state.
 *
 * Known limitation (must be resolved before any multi-instance Core deploy): the tokenless asset
 * route learns which tenant to ask from `BootstrappedPublicationRegistry`, an in-memory,
 * per-process registry filled by successful session resolutions. After a Core restart, and on
 * any Core instance other than the one that resolved the session, every asset answers `404` until
 * the host bootstraps a session for that hash again. The replacement — a narrow SECURITY DEFINER
 * lookup — is proposed in
 * `docs/progress/plugin-system/gateway-asset-lookup-migration-proposal-2026-09-25.md`.
 *
 * Transport: these resolutions are reached only through `routes/plugins-gateway-internal.ts`, which
 * admits a raw loopback peer without forwarding headers that presents the gateway->Core service
 * credential (`SARA_PLUGIN_GATEWAY_CORE_TOKEN` in Core, `PLUGIN_GATEWAY_CORE_TOKEN` in the gateway;
 * canonical base64url, >= 43 characters / 32 bytes). Rotation: the provisioner writes one new
 * value into BOTH environment files, then restarts Core and the gateway; between the restarts the
 * gateway's calls are refused (`404`), so plugin UI is briefly unavailable, never exposed.
 */
export interface PublicationIdentityBody {
  readonly publication_id: string
  readonly installation_id: string
  readonly immutable_release_id: string
  readonly release_epoch: number
  readonly state: 'active'
  readonly bundle_sha256: string
  readonly release_bundle_sha256: string
}

export interface AssetResolutionBody {
  readonly publication: PublicationIdentityBody
  readonly asset: { readonly path: string; readonly sha256: string; readonly byte_length: number }
}

export interface SessionResolutionBody {
  readonly session: UiSession
  readonly publication: PublicationIdentityBody
}

export type DenyStatus = 401 | 403 | 404 | 410
export type ResolutionOutcome<T> =
  | { readonly status: 200; readonly body: T }
  | { readonly status: DenyStatus; readonly reason: string }
  | { readonly status: 400 | 503; readonly reason: string }

/** Answers whether an actor still has access to a tenant, and under which role. */
export interface ActorTenantAccessPort {
  resolve(input: {
    readonly actorId: string
    readonly tenantId: string
  }): Promise<
    | { readonly kind: 'member'; readonly tenantRole: string | null }
    | { readonly kind: 'denied' }
    | { readonly kind: 'unavailable'; readonly code: string }
  >
}

export const AssetResolutionRequestSchema = z
  .object({ bundle_sha256: Sha256Schema, asset_path: BundleRelativePathSchema })
  .strict()

export const SessionResolutionRequestSchema = z
  .object({ session_token: z.string().min(1).max(8192), bundle_sha256: Sha256Schema })
  .strict()

export interface PluginGatewayResolutionDeps {
  /** `null` when no signing key is configured: session resolution is unavailable. */
  readonly tokens: UiSessionTokenCodec | null
  /** `null` when no gateway origin is configured: session resolution is unavailable. */
  readonly gatewayOrigin: string | null
  readonly publications: PublicationAuthorityPort
  readonly contentTrees: ContentTreePort
  readonly actorAccess: ActorTenantAccessPort
  readonly bootstrapped: BootstrappedPublicationRegistry
  readonly now?: () => number
  /** Receives reason codes only — never a token, never a claim value. */
  readonly onDecision?: (event: {
    readonly route: string
    readonly status: number
    readonly reason: string
  }) => void
}

type PointerDecision =
  | { readonly ok: true; readonly publication: PublicationIdentityBody }
  | { readonly ok: false; readonly status: 410 | 503; readonly reason: string }

/** Decides whether a publication pointer is currently serveable, and renders the contract body. */
export const evaluatePointer = (pointer: PublicationPointer): PointerDecision => {
  if (pointer.installationState !== 'active') {
    return { ok: false, status: 410, reason: 'installation_not_active' }
  }
  if (pointer.releaseStatus !== 'eligible') {
    return { ok: false, status: 410, reason: 'release_not_eligible' }
  }
  if (pointer.versionReleaseStatus !== 'released') {
    return { ok: false, status: 410, reason: 'version_not_released' }
  }
  if (pointer.catalogStatus === null || pointer.catalogStatus === 'blocked') {
    return { ok: false, status: 410, reason: 'plugin_blocked' }
  }
  if (
    !/^[a-f0-9]{64}$/u.test(pointer.publicationContentSha256) ||
    pointer.publicationContentSha256 !== pointer.releaseContentSha256
  ) {
    // The composite foreign key makes this impossible; seeing it means stored state is corrupt.
    return { ok: false, status: 503, reason: 'publication_release_hash_mismatch' }
  }
  return {
    ok: true,
    publication: {
      publication_id: derivePublicationId(pointer.installationId, pointer.generation),
      installation_id: pointer.installationId,
      immutable_release_id: pointer.activeReleaseId,
      release_epoch: pointer.generation,
      state: 'active',
      bundle_sha256: pointer.publicationContentSha256,
      release_bundle_sha256: pointer.releaseContentSha256,
    },
  }
}

const MAX_ASSET_CANDIDATES = 4

export class PluginGatewayResolutionService {
  readonly #deps: PluginGatewayResolutionDeps
  readonly #now: () => number

  constructor(deps: PluginGatewayResolutionDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
  }

  #decide<T>(route: string, outcome: ResolutionOutcome<T>): ResolutionOutcome<T> {
    this.#deps.onDecision?.({
      route,
      status: outcome.status,
      reason: outcome.status === 200 ? 'resolved' : outcome.reason,
    })
    return outcome
  }

  async resolveSession(body: unknown): Promise<ResolutionOutcome<SessionResolutionBody>> {
    const decide = (outcome: ResolutionOutcome<SessionResolutionBody>) =>
      this.#decide('ui-session-resolutions', outcome)
    const request = SessionResolutionRequestSchema.safeParse(body)
    if (!request.success) return decide({ status: 400, reason: 'invalid_request' })
    const { tokens, gatewayOrigin } = this.#deps
    if (tokens === null) return decide({ status: 503, reason: 'signing_key_unconfigured' })
    if (gatewayOrigin === null)
      return decide({ status: 503, reason: 'gateway_origin_unconfigured' })

    const nowMs = this.#now()
    const verified = tokens.verify(request.data.session_token, nowMs)
    if (!verified.ok) return decide({ status: 401, reason: `token_${verified.reason}` })
    const { session, claims, bundleSha256 } = verified
    if (session.gateway_origin !== gatewayOrigin) {
      return decide({ status: 401, reason: 'token_gateway_origin_mismatch' })
    }
    if (bundleSha256 !== request.data.bundle_sha256) {
      return decide({ status: 403, reason: 'bundle_hash_not_bound_to_session' })
    }

    const access = await this.#deps.actorAccess.resolve({
      actorId: session.actor_id,
      tenantId: session.tenant_id,
    })
    if (access.kind === 'denied')
      return decide({ status: 403, reason: 'actor_tenant_access_denied' })
    if (access.kind === 'unavailable') {
      return decide({ status: 503, reason: `actor_access_unavailable:${access.code}` })
    }

    const read = await this.#deps.publications.readPublication({
      context: {
        tenantId: session.tenant_id,
        userId: session.actor_id,
        tenantRole: access.tenantRole,
        isPlatformAdmin: false,
      },
      installationId: session.installation_id,
    })
    if (read.kind === 'absent') return decide({ status: 404, reason: 'publication_absent' })
    if (read.kind === 'unavailable') {
      return decide({ status: 503, reason: `publication_unavailable:${read.code}` })
    }
    const evaluated = evaluatePointer(read.pointer)
    if (!evaluated.ok) return decide({ status: evaluated.status, reason: evaluated.reason })
    const publication = evaluated.publication
    if (
      publication.immutable_release_id !== session.immutable_release_id ||
      publication.release_epoch !== session.release_epoch ||
      publication.publication_id !== claims.publication_id ||
      publication.bundle_sha256 !== bundleSha256
    ) {
      return decide({ status: 410, reason: 'publication_moved' })
    }

    this.#deps.bootstrapped.record(
      bundleSha256,
      {
        tenantId: session.tenant_id,
        installationId: session.installation_id,
        expiresAtMs: Date.parse(session.max_expires_at),
      },
      nowMs
    )
    return decide({ status: 200, body: { session, publication } })
  }

  async resolveAsset(body: unknown): Promise<ResolutionOutcome<AssetResolutionBody>> {
    const decide = (outcome: ResolutionOutcome<AssetResolutionBody>) =>
      this.#decide('asset-resolutions', outcome)
    const request = AssetResolutionRequestSchema.safeParse(body)
    if (!request.success) return decide({ status: 400, reason: 'invalid_request' })
    const { bundle_sha256: bundleSha256, asset_path: assetPath } = request.data

    const candidates = this.#deps.bootstrapped
      .candidates(bundleSha256, this.#now())
      .slice(0, MAX_ASSET_CANDIDATES)
    if (candidates.length === 0) return decide({ status: 404, reason: 'hash_not_bootstrapped' })

    let publication: PublicationIdentityBody | null = null
    let manifestJson: unknown = null
    let unavailable: string | null = null
    for (const candidate of candidates) {
      const read = await this.#deps.publications.readPublication({
        context: {
          tenantId: candidate.tenantId,
          userId: null,
          tenantRole: null,
          isPlatformAdmin: false,
        },
        installationId: candidate.installationId,
      })
      if (read.kind === 'unavailable') {
        unavailable = `publication_unavailable:${read.code}`
        continue
      }
      const evaluated = read.kind === 'found' ? evaluatePointer(read.pointer) : null
      if (
        read.kind === 'found' &&
        evaluated?.ok === true &&
        evaluated.publication.bundle_sha256 === bundleSha256
      ) {
        publication = evaluated.publication
        manifestJson = read.pointer.manifestJson
        break
      }
      if (evaluated !== null && !evaluated.ok && evaluated.status === 503) {
        unavailable = evaluated.reason
        continue
      }
      // Absent, moved to another hash, or no longer active: this installation no longer vouches
      // for the hash.
      this.#deps.bootstrapped.forget(bundleSha256, candidate.installationId)
    }
    if (publication === null) {
      return unavailable !== null
        ? decide({ status: 503, reason: unavailable })
        : decide({ status: 410, reason: 'hash_no_longer_published' })
    }

    // The content tree covers the whole bundle; only the UI the manifest declares is describable.
    const scope = deriveUiAssetScope(manifestJson)
    if (scope === null) return decide({ status: 503, reason: 'manifest_ui_scope_invalid' })
    if (!isUiAssetPath(scope, assetPath)) {
      return decide({ status: 404, reason: 'asset_outside_ui_scope' })
    }

    const lookup = await this.#deps.contentTrees.lookup({
      treeSha256: bundleSha256,
      path: assetPath,
    })
    if (lookup.kind === 'unavailable') {
      return decide({ status: 503, reason: `content_tree_unavailable:${lookup.code}` })
    }
    if (lookup.kind === 'no_such_path') return decide({ status: 404, reason: 'asset_not_in_tree' })
    return decide({
      status: 200,
      body: {
        publication,
        asset: {
          path: lookup.entry.path,
          sha256: lookup.entry.sha256,
          byte_length: lookup.entry.byte_length,
        },
      },
    })
  }
}
