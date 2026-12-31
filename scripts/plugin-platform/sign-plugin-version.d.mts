// Type declarations for the library half of sign-plugin-version.mjs, for Core tests that build a
// real signed bundle (apps/core/src/plugins/catalog/version-release.integration.test.ts).
import type { KeyObject } from 'node:crypto'

export declare function describeBundleDirectory(bundleDir: string): {
  manifestBytes: Buffer
  contentTreeSha256: string
  archive: Buffer
  bundleSha256: string
  bundleSizeBytes: number
}

export declare function buildRegistrationBody(input: {
  manifestBytes: Uint8Array
  bundleSha256: string
  bundleSizeBytes: number
  contentTreeSha256: string
  keyId: string
  privateKey: KeyObject
  publicKeyBase64: string
  trustLevel?: 'internal' | 'verified'
}): { body: Record<string, unknown>; manifestSha256: string }
