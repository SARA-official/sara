import type { RunnerLaunchAuthorization } from '@sara/plugin-contracts'

import type { AttestedPluginBundle, ReleaseBundleResolverPort } from '../ports'

export class ProductionBundleAuthorityUnavailableError extends Error {
  readonly code = 'PRODUCTION_AUTHORITY_UNAVAILABLE' as const

  constructor() {
    super('Production bundle authority is unavailable.')
    this.name = 'ProductionBundleAuthorityUnavailableError'
  }
}

/**
 * The resolver cannot turn database rows, structural truth flags, or caller-selected lookup ports
 * into executable trust. Its future implementation must be composed module-privately with the
 * runtime-nominal Core, key, store, and sealed-root authorities used by the importer.
 */
class BlockedProductionBundleResolver implements ReleaseBundleResolverPort {
  async resolve(_authorization: RunnerLaunchAuthorization): Promise<AttestedPluginBundle> {
    throw new ProductionBundleAuthorityUnavailableError()
  }
}

const blockedResolver: ReleaseBundleResolverPort = Object.freeze(
  new BlockedProductionBundleResolver()
)

export const createProductionBundleResolver = (): ReleaseBundleResolverPort => blockedResolver
