import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto'
import { z } from 'zod'
import { canonicalizeJson, sha256CanonicalJson } from './canonical-json'
import {
  Base64SignatureSchema,
  BundleRelativePathSchema,
  Ed25519PublicKeyBase64Schema,
  PluginSlugSchema,
  SemverSchema,
  Sha256Schema,
  type JsonValue,
} from './common'
import {
  PluginBundleSignaturePayloadVersionV1Schema,
  PluginRuntimeVersionSetV1Schema,
} from './compatibility'

export const MAX_BUNDLE_CONTENT_TREE_ENTRIES = 20_000
export const MAX_BUNDLE_CONTENT_BYTES = 512 * 1024 * 1024

export const BundleContentTreeEntryV1Schema = z
  .object({
    path: BundleRelativePathSchema,
    type: z.literal('file'),
    byte_length: z.number().int().nonnegative().max(MAX_BUNDLE_CONTENT_BYTES),
    sha256: Sha256Schema,
    executable: z.boolean(),
  })
  .strict()
  .readonly()
export type BundleContentTreeEntryV1 = z.infer<typeof BundleContentTreeEntryV1Schema>

const compareUtf8 = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))

export const BundleContentTreeV1Schema = z
  .object({
    content_tree_version: z.literal(1),
    hash_algorithm: z.literal('sha256'),
    entries: z
      .array(BundleContentTreeEntryV1Schema)
      .min(1)
      .max(MAX_BUNDLE_CONTENT_TREE_ENTRIES)
      .readonly(),
  })
  .strict()
  .superRefine((tree, ctx) => {
    let totalBytes = 0
    for (const [index, entry] of tree.entries.entries()) {
      totalBytes += entry.byte_length
      if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_BUNDLE_CONTENT_BYTES) {
        ctx.addIssue({
          code: 'custom',
          message: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED',
          path: ['entries', index, 'byte_length'],
        })
        break
      }
      if (index > 0 && compareUtf8(tree.entries[index - 1]!.path, entry.path) >= 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'PLUGIN_VALIDATION_FAILED',
          path: ['entries', index, 'path'],
        })
      }
    }
  })
  .readonly()
export type BundleContentTreeV1 = z.infer<typeof BundleContentTreeV1Schema>

/** The content-tree hash covers the whole strict, pre-sorted tree document. */
export const canonicalizeBundleContentTreeV1 = (value: unknown): string =>
  canonicalizeJson(BundleContentTreeV1Schema.parse(value) as unknown as JsonValue)

export const sha256BundleContentTreeV1 = (value: unknown): string =>
  sha256CanonicalJson(BundleContentTreeV1Schema.parse(value) as unknown as JsonValue)

export const BundleSignaturePayloadV1Schema = z
  .object({
    signature_payload_version: PluginBundleSignaturePayloadVersionV1Schema,
    signature_context: z.literal('sara.plugin-bundle.v1'),
    signature_algorithm: z.literal('ed25519'),
    key_id: z.string().min(1).max(200),
    plugin_slug: PluginSlugSchema,
    plugin_version: SemverSchema,
    manifest_sha256: Sha256Schema,
    content_tree_sha256: Sha256Schema,
    bundle_sha256: Sha256Schema,
    runtime_versions: PluginRuntimeVersionSetV1Schema,
  })
  .strict()
  .readonly()
export type BundleSignaturePayloadV1 = z.infer<typeof BundleSignaturePayloadV1Schema>

export const DetachedBundleSignatureV1Schema = z
  .object({
    signature_format: z.literal('sara.detached-ed25519.v1'),
    payload: BundleSignaturePayloadV1Schema,
    payload_sha256: Sha256Schema,
    signature_base64: Base64SignatureSchema,
  })
  .strict()
  .readonly()
export type DetachedBundleSignatureV1 = z.infer<typeof DetachedBundleSignatureV1Schema>

export const BundleSignatureVerificationContextV1Schema = z
  .object({
    key_id: z.string().min(1).max(200),
    plugin_slug: PluginSlugSchema,
    plugin_version: SemverSchema,
    manifest_sha256: Sha256Schema,
    content_tree_sha256: Sha256Schema,
    bundle_sha256: Sha256Schema,
    runtime_versions: PluginRuntimeVersionSetV1Schema,
  })
  .strict()
  .readonly()
export type BundleSignatureVerificationContextV1 = z.infer<
  typeof BundleSignatureVerificationContextV1Schema
>

/**
 * Returns the exact bytes covered by the detached Ed25519 signature. Strict schema validation runs
 * before canonicalization, so extra or malformed fields can never be silently omitted from trust.
 */
export const getBundleSignatureSigningBytesV1 = (value: unknown): Uint8Array =>
  Buffer.from(canonicalizeJson(BundleSignaturePayloadV1Schema.parse(value) as JsonValue), 'utf8')

export const sha256BundleSignaturePayloadV1 = (value: unknown): string =>
  createHash('sha256').update(getBundleSignatureSigningBytesV1(value)).digest('hex')

const hashesEqual = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, 'hex')
  const rightBytes = Buffer.from(right, 'hex')
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export type DetachedBundleSignatureVerificationResult =
  | {
      readonly success: true
      readonly data: DetachedBundleSignatureV1
      readonly canonical_payload: string
    }
  | { readonly success: false; readonly code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }

/** Canonical schema, digest, key, and Ed25519 verification in that fail-closed order. */
export const verifyDetachedBundleSignatureV1 = (
  value: unknown,
  publicKeyBase64: unknown,
  expectedContextValue: unknown
): DetachedBundleSignatureVerificationResult => {
  const envelope = DetachedBundleSignatureV1Schema.safeParse(value)
  const publicKey = Ed25519PublicKeyBase64Schema.safeParse(publicKeyBase64)
  const expectedContext = BundleSignatureVerificationContextV1Schema.safeParse(expectedContextValue)
  if (!envelope.success || !publicKey.success || !expectedContext.success) {
    return { success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }
  }

  const payloadContext = {
    key_id: envelope.data.payload.key_id,
    plugin_slug: envelope.data.payload.plugin_slug,
    plugin_version: envelope.data.payload.plugin_version,
    manifest_sha256: envelope.data.payload.manifest_sha256,
    content_tree_sha256: envelope.data.payload.content_tree_sha256,
    bundle_sha256: envelope.data.payload.bundle_sha256,
    runtime_versions: envelope.data.payload.runtime_versions,
  }
  if (
    canonicalizeJson(payloadContext as JsonValue) !==
    canonicalizeJson(expectedContext.data as JsonValue)
  ) {
    return { success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }
  }

  const canonicalPayload = canonicalizeJson(envelope.data.payload as JsonValue)
  const payloadSha256 = createHash('sha256').update(canonicalPayload, 'utf8').digest('hex')
  if (!hashesEqual(payloadSha256, envelope.data.payload_sha256)) {
    return { success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }
  }

  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey.data, 'base64')]),
      format: 'der',
      type: 'spki',
    })
    const verified = verifySignature(
      null,
      Buffer.from(canonicalPayload, 'utf8'),
      key,
      Buffer.from(envelope.data.signature_base64, 'base64')
    )
    return verified
      ? { success: true, data: envelope.data, canonical_payload: canonicalPayload }
      : { success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }
  } catch {
    return { success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' }
  }
}
