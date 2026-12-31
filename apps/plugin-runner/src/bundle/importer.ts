import type { ArchiveSourcePort, BundleImportRequest, BundleImportResult } from './types'

/**
 * Production bundle import is intentionally blocked in this slice.
 *
 * A successful composition requires all four values to be minted and retained inside this module:
 * a Core release-eligibility proof bound to the complete import subject and context, a publisher
 * key proof bound to that same context, a store-authority proof bound to the resulting release, and
 * a sealed read-only root attestation. No structural ports, public issuer, registration hook, or
 * deep-import mint is provided here.
 *
 * The owning Core transport and OS sealer lanes must add the real module-private composition. The
 * sealer must attest a distinct-UID, read-only-mounted release root; chmod is not sufficient.
 */
export interface ProductionBundleImporter {
  import(source: ArchiveSourcePort, request: BundleImportRequest): Promise<BundleImportResult>
}

const blockedImporter: ProductionBundleImporter = Object.freeze({
  async import(
    _source: ArchiveSourcePort,
    _request: BundleImportRequest
  ): Promise<BundleImportResult> {
    // Authority availability is checked before opening the source or touching the filesystem.
    return { status: 'rejected', code: 'PRODUCTION_AUTHORITY_UNAVAILABLE' }
  },
})

/**
 * Returns the only public production composition. Additional runtime arguments are ignored by
 * JavaScript, so caller-supplied look-alike authorities cannot become trusted dependencies.
 */
export const createProductionBundleImporter = (): ProductionBundleImporter => blockedImporter
