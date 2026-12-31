import { posix } from 'node:path'

import { BundleRelativePathSchema } from '@sara/plugin-contracts'
import { z } from 'zod'

/**
 * Which paths of a published bundle the tokenless asset route may describe.
 *
 * The content tree a publication points at covers the whole bundle — backend code, migrations and
 * the manifest as well as the UI — and an asset URL is tokenless, so anything the tree describes
 * would be fetchable by anyone who knows the hash. Core therefore narrows the tree to the UI the
 * manifest declares before it describes a file:
 *
 * - allowed: every declared surface `entrypoint` and translation file, and every path under the
 *   directory of a surface entrypoint (its UI root, e.g. `ui/` for `ui/index.html`). An entrypoint
 *   at the bundle root contributes itself only — the bundle root is never a UI root;
 * - denied, even inside a UI root: the backend entrypoint, every path under the backend
 *   entrypoint's directory (unless that is the bundle root), and every declared migration.
 *
 * Deny wins over allow. A manifest this reader cannot parse yields no scope at all, which the
 * resolution treats as an integrity failure (`503`), never as "everything".
 */
const ManifestAssetScopeSchema = z.object({
  backend: z.object({ entrypoint: BundleRelativePathSchema }),
  ui: z.object({
    surfaces: z.array(z.object({ entrypoint: BundleRelativePathSchema })).max(100),
    translations: z.record(z.string(), BundleRelativePathSchema),
  }),
  storage: z.object({
    migrations: z.array(z.object({ path: z.string().min(1).max(500) })).max(200),
  }),
})

export interface UiAssetScope {
  readonly files: ReadonlySet<string>
  readonly roots: readonly string[]
  readonly deniedFiles: ReadonlySet<string>
  readonly deniedRoots: readonly string[]
}

const directoryPrefix = (path: string): string | null => {
  const directory = posix.dirname(path)
  return directory === '.' || directory === '' ? null : `${directory}/`
}

export const deriveUiAssetScope = (manifest: unknown): UiAssetScope | null => {
  const parsed = ManifestAssetScopeSchema.safeParse(manifest)
  if (!parsed.success) return null
  const { backend, ui, storage } = parsed.data

  const files = new Set<string>()
  const roots = new Set<string>()
  for (const surface of ui.surfaces) {
    files.add(surface.entrypoint)
    const root = directoryPrefix(surface.entrypoint)
    if (root !== null) roots.add(root)
  }
  for (const path of Object.values(ui.translations)) files.add(path)

  const deniedFiles = new Set<string>([backend.entrypoint])
  for (const migration of storage.migrations) deniedFiles.add(migration.path)
  const backendRoot = directoryPrefix(backend.entrypoint)

  return {
    files,
    roots: [...roots],
    deniedFiles,
    deniedRoots: backendRoot === null ? [] : [backendRoot],
  }
}

export const isUiAssetPath = (scope: UiAssetScope, path: string): boolean => {
  if (scope.deniedFiles.has(path)) return false
  if (scope.deniedRoots.some((root) => path.startsWith(root))) return false
  return scope.files.has(path) || scope.roots.some((root) => path.startsWith(root))
}
