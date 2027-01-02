import { Ed25519PublicKeyBase64Schema } from '@sara/plugin-contracts'
import { z } from 'zod'

import { resolveRootManagedRuntimeEnvironment } from '../../config/runtimeEnvironment'

/**
 * Reviewed publisher trust for plugin version registration (ADR-005).
 *
 * Core had no trusted-publisher key registry before PLAT-103; the runner's `trustStore` in
 * `apps/plugin-runner/src/bundle/types.ts` only carries digests of a store that nothing produced.
 * This module is that registry, and it is deliberately a reviewed source file rather than an
 * environment variable, a settings row, or a database table:
 *
 * - A public verification key is not a secret, so nothing is gained by keeping it out of the tree.
 * - Adding or revoking a key then is a reviewed, attributable code change. That is the "internally
 *   reviewed publisher" ADR-005 asks for, with no runtime write path that a compromised admin
 *   session could use to trust its own key.
 * - With no key, `PluginVersionRegistrationService` refuses every registration with
 *   `PLUGIN_TRUST_STORE_EMPTY` — fail closed.
 *
 * **Every key is bound to the deployments it may be used on** (`allowedDeployments`, required,
 * non-empty). The service refuses a key outside its list with
 * `PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED`, and it refuses the same way when this process cannot
 * name its deployment at all: an unidentified deployment is never treated as an allowed one. The
 * deployment is derived by `resolvePluginKeyDeployment` below from the root-managed process identity
 * `config/runtimeEnvironment.ts` captures before any env file is read, so no `.env` can widen it.
 *
 * **Revocation.** To revoke a key, delete its record from `REVIEWED_TRUSTED_PUBLISHER_KEYS` (or set
 * `status: 'revoked'` to keep an explicit `PLUGIN_SIGNING_KEY_REVOKED` refusal instead of
 * `PLUGIN_SIGNING_KEY_UNKNOWN`) and redeploy. Nothing else is required and nothing is lost:
 * `plugin_version.signing_key_id`, `plugin_version.signature` and the `plugin_audit` rows written at
 * registration (`metadata_json.signing_key_id`) are kept, so every catalog entry, version and audit
 * row that key signed stays attributable and auditable after the key is gone. Revocation stops NEW
 * registrations; it does not by itself block a version already registered — that is a catalog or
 * version status change, audited separately.
 */

export const PLUGIN_TRUST_LEVELS = ['internal', 'verified'] as const
export type PluginTrustLevel = (typeof PLUGIN_TRUST_LEVELS)[number]

/**
 * The deployments a key can be bound to. `dev-preview` is dev.hosted-sara.example, `demo` is
 * demo.hosted-sara.example, `production` is app.hosted-sara.example.
 */
export const PLUGIN_KEY_DEPLOYMENTS = ['dev-preview', 'demo', 'production'] as const
export type PluginKeyDeployment = (typeof PLUGIN_KEY_DEPLOYMENTS)[number]

/** Core process names that `scripts/deploy/sara-deploy` and the Demo launcher pin per deployment. */
const DEV_PREVIEW_CORE_PROCESS = 'sara-core-dev-preview'
const DEMO_CORE_PROCESSES: ReadonlySet<string> = new Set([
  'sara-core-demo',
  'sara-core-demo-candidate',
])

/**
 * Names the deployment this Core process belongs to, or `null` when it cannot say for certain.
 *
 * The source of truth is the root-managed process identity in `config/runtimeEnvironment.ts`
 * (`SARA_RUNTIME_ENVIRONMENT`, the deployment identity an internal task gates the probe runner route on,
 * plus `SARA_PROCESS_NAME`), captured before dotenv loads. `SARA_RUNTIME_ENVIRONMENT` alone cannot
 * separate dev-preview from Demo — both run with `dev` (measured 2026-09-25 on this host: the
 * dev-preview Core on 3041 and the Demo Core on 3011 both carry `SARA_RUNTIME_ENVIRONMENT=dev`) —
 * so a key allowed only on dev-preview needs the process name as well. `sara-deploy` pins both
 * (`dev-preview` → `dev` + `sara-core-dev-preview`; `production` → `production` + `sara-core-dev`).
 *
 * - `dev-preview`: `SARA_RUNTIME_ENVIRONMENT=dev` AND `SARA_PROCESS_NAME=sara-core-dev-preview`.
 * - `demo`: `SARA_PROCESS_NAME` is a governed Demo Core name and the runtime is `dev` or `demo`.
 * - `production`: `SARA_RUNTIME_ENVIRONMENT=production`.
 * - anything else — unset, empty, unrecognized, or a combination the deployments never produce —
 *   is `null`, and `null` refuses every key.
 */
export function resolvePluginKeyDeployment(
  source?: Readonly<Record<string, string | undefined>>
): PluginKeyDeployment | null {
  let runtimeEnvironment: string
  let processName: string | null
  try {
    const root =
      source === undefined
        ? resolveRootManagedRuntimeEnvironment()
        : resolveRootManagedRuntimeEnvironment(source)
    runtimeEnvironment = root.runtimeEnvironment
    processName = root.workerProcessName
  } catch {
    return null
  }
  if (runtimeEnvironment === 'production') return 'production'
  if (processName !== null && DEMO_CORE_PROCESSES.has(processName)) {
    return runtimeEnvironment === 'dev' || runtimeEnvironment === 'demo' ? 'demo' : null
  }
  if (runtimeEnvironment === 'dev' && processName === DEV_PREVIEW_CORE_PROCESS) {
    return 'dev-preview'
  }
  return null
}

export const TrustedPublisherKeySchema = z
  .object({
    keyId: z.string().min(1).max(200),
    /** Raw 32-byte Ed25519 public key, canonical base64 — the form `verifyDetachedBundleSignatureV1` takes. */
    publicKeyBase64: Ed25519PublicKeyBase64Schema,
    /** Must equal the manifest's `plugin.publisher` and the catalog row's `publisher`. */
    publisher: z.string().min(1).max(200),
    /** The only trust level a version signed by this key may register at. */
    trustLevel: z.enum(PLUGIN_TRUST_LEVELS),
    status: z.enum(['active', 'revoked']),
    /** The only deployments this key is honoured on. Required and non-empty: no implicit "all". */
    allowedDeployments: z
      .array(z.enum(PLUGIN_KEY_DEPLOYMENTS))
      .min(1)
      .refine((deployments) => new Set(deployments).size === deployments.length, {
        message: 'allowedDeployments must not repeat a deployment',
      })
      .readonly(),
  })
  .strict()
  .readonly()
export type TrustedPublisherKey = z.infer<typeof TrustedPublisherKeySchema>

export interface TrustedPublisherKeyRegistry {
  readonly size: number
  find(keyId: string): TrustedPublisherKey | null
}

/**
 * Builds an immutable registry. Throws on a malformed record or a duplicated key id: a reviewed
 * edit that breaks the registry must fail its own test, never widen trust silently.
 */
export function createTrustedPublisherKeyRegistry(
  keys: readonly unknown[]
): TrustedPublisherKeyRegistry {
  const byId = new Map<string, TrustedPublisherKey>()
  for (const candidate of keys) {
    const key = TrustedPublisherKeySchema.parse(candidate)
    if (byId.has(key.keyId)) {
      throw new Error(`Duplicate trusted publisher key id: ${key.keyId}`)
    }
    byId.set(
      key.keyId,
      Object.freeze({ ...key, allowedDeployments: Object.freeze([...key.allowedDeployments]) })
    )
  }
  return Object.freeze({
    size: byId.size,
    find: (keyId: string) => byId.get(keyId) ?? null,
  })
}

/**
 * The catalog publishers a tenant may see listed on `deployment` (`GET /api/plugins`).
 *
 * A publisher is visible when at least one ACTIVE key record naming it lists `deployment` in
 * `allowedDeployments` — the same key/deployment test registration applies, so the listing can
 * never show an entry this deployment would refuse to register. Registration already binds
 * `plugin_catalog.publisher` to the publisher of the key that signed it.
 *
 * - Revoked keys contribute nothing: revoking a publisher's only key hides its entries.
 * - A publisher with keys allowed on different deployments is visible wherever ANY of its active
 *   keys is allowed (visibility is per publisher, not per signing key; the listing does not read
 *   `plugin_version.signing_key_id`, which RLS hides from tenants for unreleased versions).
 * - An unidentified deployment (`null`) sees no publisher at all.
 *
 * Every record is re-validated against `TrustedPublisherKeySchema`, so a malformed record throws
 * rather than widening visibility. Returns a sorted, de-duplicated, frozen list.
 */
export function publishersVisibleOnDeployment(
  keys: readonly unknown[],
  deployment: PluginKeyDeployment | null
): readonly string[] {
  const records = keys.map((candidate) => TrustedPublisherKeySchema.parse(candidate))
  if (deployment === null) return Object.freeze([])
  const publishers = new Set<string>()
  for (const key of records) {
    if (key.status === 'active' && key.allowedDeployments.includes(deployment)) {
      publishers.add(key.publisher)
    }
  }
  return Object.freeze([...publishers].sort())
}

/**
 * The reviewed trust store. Each entry is
 * `{ keyId, publicKeyBase64, publisher, trustLevel, status, allowedDeployments }`.
 *
 * `sara-dev-preview-only-2026-09-25` — decided 2026-09-25 (Option A). The private half
 * lives only on this host, outside every checkout, and never enters the repository, argv, env or a
 * log; `scripts/plugin-platform/sign-plugin-version.mjs` reads it by path at signing time.
 * - public key fingerprint sha256(raw 32 bytes) =
 *   `b182af2541a8d53c83b36459b9ad78d2f43e31492633228c8d1bfd6d5b88d30e`
 *   (asserted by `trusted-publisher-keys.test.ts`);
 * - `allowedDeployments: ['dev-preview']` — not Demo, not production;
 * - `trustLevel: 'internal'` — the key is SARA's own, held on SARA's own host, and has passed no
 *   external publisher review. `verified` would claim a third-party review that did not happen, and
 *   because a key can only register at its own trust level, `internal` also keeps anything signed
 *   with it from ever appearing as a verified publisher's plugin.
 *
 * `sara-internal-demo-2026-09-29` — sara-plugins lane decision D1=B (2026-09-29, PLG live on Demo):
 * a separate key, not a widening of the dev-preview key. Publisher `SARA` is the publisher the
 * dev-control manifest already names. The private half lives only on this host, outside every
 * checkout, and is read by path at signing time only.
 * - public key fingerprint sha256(raw 32 bytes) =
 *   `3d773f0119bc6d63a625a6a32c56492612d121cee1cfed5ca8f059ae00435932`
 *   (asserted by `trusted-publisher-keys.test.ts`);
 * - `allowedDeployments: ['demo']` — not dev-preview, not production;
 * - `trustLevel: 'internal'`, for the same reason as the dev-preview key.
 */
export const REVIEWED_TRUSTED_PUBLISHER_KEYS: readonly TrustedPublisherKey[] = Object.freeze([
  Object.freeze({
    keyId: 'sara-dev-preview-only-2026-09-25',
    publicKeyBase64: 'zUAfqKwXfA9Ex83D/lf59MoCJjHVQv4Ww25XlIlfArI=',
    publisher: 'sara-dev-preview-only',
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: Object.freeze(['dev-preview'] as const),
  }),
  Object.freeze({
    keyId: 'sara-internal-demo-2026-09-29',
    publicKeyBase64: 'qSHoFfNw3rhpFydy/3q0TcyNT5alFGlC3Xcz6X5CiMo=',
    publisher: 'SARA',
    trustLevel: 'internal',
    status: 'active',
    allowedDeployments: Object.freeze(['demo'] as const),
  }),
])
