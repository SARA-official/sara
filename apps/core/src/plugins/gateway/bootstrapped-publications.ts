/**
 * Which tenant's publication a tokenless asset request is resolved against.
 *
 * An asset request carries only `(bundle hash, path)`: no tenant, no installation, no session. The
 * publication tables are tenant-RLS without a platform bypass, so Core cannot answer "is this hash
 * the active publication of *some* installation?" without either a privileged lookup (a schema
 * change: a SECURITY DEFINER function) or a tenant to ask under. This registry supplies the tenant
 * without widening any privilege: Core only learns `(hash -> tenant, installation)` from a UI
 * session it has itself just verified and resolved, and every asset resolution then re-reads that
 * installation's publication under that tenant's own RLS context. Nothing here authorizes anything
 * on its own — an entry is a hint about where to look, and the database answer decides.
 *
 * Consequences, all fail-closed:
 * - an asset whose hash no live session has bootstrapped on this process is denied (`404`);
 * - a Core restart empties the registry, so assets are denied until the host bootstraps again
 *   (the host bootstraps before every iframe mount; browsers keep the immutable responses);
 * - it is per process. dev-preview runs one Core process (PM2 fork mode, one instance); a
 *   multi-instance Core needs the SECURITY DEFINER lookup instead (see
 *   `docs/progress/plugin-system/gateway-asset-lookup-migration-proposal-2026-09-25.md`).
 *
 * Bounded: at most `maxHashes` hashes and `maxEntriesPerHash` installations per hash, each entry
 * expiring with the session that created it.
 */
export interface BootstrappedPublication {
  readonly tenantId: string
  readonly installationId: string
  readonly expiresAtMs: number
}

export class BootstrappedPublicationRegistry {
  readonly #byHash = new Map<string, BootstrappedPublication[]>()
  readonly #maxHashes: number
  readonly #maxEntriesPerHash: number

  constructor(options: { maxHashes?: number; maxEntriesPerHash?: number } = {}) {
    this.#maxHashes = options.maxHashes ?? 10_000
    this.#maxEntriesPerHash = options.maxEntriesPerHash ?? 8
  }

  record(bundleSha256: string, entry: BootstrappedPublication, nowMs: number): void {
    if (entry.expiresAtMs <= nowMs) return
    const current = (this.#byHash.get(bundleSha256) ?? []).filter(
      (existing) =>
        existing.expiresAtMs > nowMs &&
        !(existing.tenantId === entry.tenantId && existing.installationId === entry.installationId)
    )
    const previous = this.#byHash.get(bundleSha256)
    const sameInstallation = previous?.find(
      (existing) =>
        existing.tenantId === entry.tenantId && existing.installationId === entry.installationId
    )
    const merged: BootstrappedPublication = {
      ...entry,
      expiresAtMs: Math.max(entry.expiresAtMs, sameInstallation?.expiresAtMs ?? 0),
    }
    const next = [merged, ...current].slice(0, this.#maxEntriesPerHash)
    // Re-insert so the Map's insertion order is least-recently-bootstrapped first.
    this.#byHash.delete(bundleSha256)
    this.#byHash.set(bundleSha256, next)
    while (this.#byHash.size > this.#maxHashes) {
      const oldest = this.#byHash.keys().next().value
      if (oldest === undefined) break
      this.#byHash.delete(oldest)
    }
  }

  candidates(bundleSha256: string, nowMs: number): readonly BootstrappedPublication[] {
    const entries = this.#byHash.get(bundleSha256)
    if (entries === undefined) return []
    const live = entries.filter((entry) => entry.expiresAtMs > nowMs)
    if (live.length === 0) this.#byHash.delete(bundleSha256)
    else if (live.length !== entries.length) this.#byHash.set(bundleSha256, live)
    return live
  }

  forget(bundleSha256: string, installationId: string): void {
    const entries = this.#byHash.get(bundleSha256)
    if (entries === undefined) return
    const kept = entries.filter((entry) => entry.installationId !== installationId)
    if (kept.length === 0) this.#byHash.delete(bundleSha256)
    else this.#byHash.set(bundleSha256, kept)
  }

  get size(): number {
    return this.#byHash.size
  }
}
