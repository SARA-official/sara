import { TenantAccessServiceActorAccess } from './actor-access'
import { BootstrappedPublicationRegistry } from './bootstrapped-publications'
import { readPluginGatewayCoreConfig, type PluginGatewayCoreConfig } from './config'
import { FileContentTreeStore, UnconfiguredContentTreeStore } from './content-tree-store'
import { PgPublicationAuthority } from './publication-authority'
import {
  PluginGatewayResolutionService,
  type PluginGatewayResolutionDeps,
} from './resolution-service'
import { PluginUiSessionIssuer, type InstallationGrantsPort } from './ui-session-issuer'
import { UiSessionTokenCodec } from './ui-session-token'

export { admitsInternalGatewayRequest, checkServiceCredential } from './internal-guard'
export { describeMissing, readPluginGatewayCoreConfig } from './config'
export type { PluginGatewayCoreConfig } from './config'
export { PluginGatewayResolutionService } from './resolution-service'
export type { ResolutionOutcome } from './resolution-service'
export { UiSessionTokenCodec } from './ui-session-token'
export { PluginUiSessionIssuer } from './ui-session-issuer'
export type { IssueUiSessionOutcome, InstallationGrantsPort } from './ui-session-issuer'

/**
 * Composes the production resolution service from configuration. Absent configuration never
 * throws here: it produces a service whose affected resolution answers `503` (fail closed).
 */
export const createPluginGatewayResolutionService = (
  config: PluginGatewayCoreConfig = readPluginGatewayCoreConfig(),
  overrides: Partial<PluginGatewayResolutionDeps> = {}
): PluginGatewayResolutionService =>
  new PluginGatewayResolutionService({
    tokens:
      config.sessionSigningKey === null ? null : new UiSessionTokenCodec(config.sessionSigningKey),
    gatewayOrigin: config.gatewayOrigin,
    publications: new PgPublicationAuthority(),
    contentTrees:
      config.contentRoot === null
        ? new UnconfiguredContentTreeStore()
        : new FileContentTreeStore(config.contentRoot),
    actorAccess: new TenantAccessServiceActorAccess(),
    bootstrapped: new BootstrappedPublicationRegistry(),
    ...overrides,
  })

/**
 * Composes the UI session issuer (the product-facing half of the token codec). Absent signing key
 * or gateway origin never throws here: issuing answers `503 plugin_ui_unconfigured`.
 */
export const createPluginUiSessionIssuer = (
  grants: InstallationGrantsPort,
  config: PluginGatewayCoreConfig = readPluginGatewayCoreConfig()
): PluginUiSessionIssuer =>
  new PluginUiSessionIssuer({
    tokens:
      config.sessionSigningKey === null ? null : new UiSessionTokenCodec(config.sessionSigningKey),
    gatewayOrigin: config.gatewayOrigin,
    publications: new PgPublicationAuthority(),
    grants,
  })
