// Type declarations for the library half of store-plugin-bundle.mjs, for Core tests that populate a
// disposable bundle store (apps/core/src/plugins/catalog/version-release.integration.test.ts).

export declare function storeBundle(input: {
  archiveBytes: Uint8Array
  expectedSha256: string
  storeDir: string
}): Promise<{ releaseRoot: string; status: 'published' | 'already_present' }>
