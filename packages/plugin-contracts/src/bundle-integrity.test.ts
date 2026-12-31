import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  BundleContentTreeV1Schema,
  BundleSignaturePayloadV1Schema,
  DetachedBundleSignatureV1Schema,
  MAX_BUNDLE_CONTENT_BYTES,
  canonicalizeBundleContentTreeV1,
  getBundleSignatureSigningBytesV1,
  sha256BundleContentTreeV1,
  sha256BundleSignaturePayloadV1,
  verifyDetachedBundleSignatureV1,
} from './bundle-integrity'
import { canonicalizeJson } from './canonical-json'
import { PLUGIN_RUNTIME_VERSION_SET_V1 } from './compatibility'
import type { JsonValue } from './common'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

const contentTree = {
  content_tree_version: 1,
  hash_algorithm: 'sha256',
  entries: [
    {
      path: 'backend/index.mjs',
      type: 'file',
      byte_length: 1024,
      sha256: SHA_A,
      executable: false,
    },
    {
      path: 'ui/index.html',
      type: 'file',
      byte_length: 2048,
      sha256: SHA_B,
      executable: false,
    },
  ],
} as const

describe('canonical bundle content tree v1', () => {
  it('hashes the whole strict, UTF-8 path-sorted content tree deterministically', () => {
    expect(BundleContentTreeV1Schema.safeParse(contentTree).success).toBe(true)
    expect(canonicalizeBundleContentTreeV1(contentTree)).toBe(
      `{"content_tree_version":1,"entries":[{"byte_length":1024,"executable":false,"path":"backend/index.mjs","sha256":"${SHA_A}","type":"file"},{"byte_length":2048,"executable":false,"path":"ui/index.html","sha256":"${SHA_B}","type":"file"}],"hash_algorithm":"sha256"}`
    )
    expect(sha256BundleContentTreeV1(contentTree)).toBe(
      '9fb8157125661df9f0739a632165ec73d3243090fe865f53dd15d6882ffee668'
    )
    expect(
      sha256BundleContentTreeV1({
        entries: contentTree.entries,
        hash_algorithm: 'sha256',
        content_tree_version: 1,
      })
    ).toBe(sha256BundleContentTreeV1(contentTree))
  })

  it('rejects unsorted/duplicate paths, traversal, non-files, extras, and total-size overflow', () => {
    for (const candidate of [
      { ...contentTree, entries: [...contentTree.entries].reverse() },
      { ...contentTree, entries: [contentTree.entries[0], contentTree.entries[0]] },
      {
        ...contentTree,
        entries: [{ ...contentTree.entries[0], path: '../outside.mjs' }],
      },
      {
        ...contentTree,
        entries: [{ ...contentTree.entries[0], type: 'symlink' }],
      },
      {
        ...contentTree,
        entries: [{ ...contentTree.entries[0], mode: '0755' }],
      },
      {
        ...contentTree,
        entries: [
          { ...contentTree.entries[0], byte_length: MAX_BUNDLE_CONTENT_BYTES },
          { ...contentTree.entries[1], byte_length: 1 },
        ],
      },
    ]) {
      expect(BundleContentTreeV1Schema.safeParse(candidate).success).toBe(false)
    }
  })

  it('changes the tree hash for any covered path, digest, length, or executable mutation', () => {
    const original = sha256BundleContentTreeV1(contentTree)
    for (const firstEntry of [
      { ...contentTree.entries[0], path: 'backend/main.mjs' },
      { ...contentTree.entries[0], sha256: SHA_C },
      { ...contentTree.entries[0], byte_length: 1025 },
      { ...contentTree.entries[0], executable: true },
    ]) {
      expect(
        sha256BundleContentTreeV1({ ...contentTree, entries: [firstEntry, contentTree.entries[1]] })
      ).not.toBe(original)
    }
  })
})

describe('detached bundle signature v1', () => {
  const keys = generateKeyPairSync('ed25519')
  const rawPublicKey = Buffer.from(
    keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
  ).subarray(-32)
  const publicKeyBase64 = rawPublicKey.toString('base64')
  const payload = {
    signature_payload_version: 1,
    signature_context: 'sara.plugin-bundle.v1',
    signature_algorithm: 'ed25519',
    key_id: 'publisher-key-1',
    plugin_slug: 'hello-plugin',
    plugin_version: '1.2.3',
    manifest_sha256: SHA_A,
    content_tree_sha256: sha256BundleContentTreeV1(contentTree),
    bundle_sha256: SHA_B,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  } as const
  const context = {
    key_id: payload.key_id,
    plugin_slug: payload.plugin_slug,
    plugin_version: payload.plugin_version,
    manifest_sha256: payload.manifest_sha256,
    content_tree_sha256: payload.content_tree_sha256,
    bundle_sha256: payload.bundle_sha256,
    runtime_versions: payload.runtime_versions,
  } as const
  const signature = sign(null, getBundleSignatureSigningBytesV1(payload), keys.privateKey).toString(
    'base64'
  )
  const envelope = {
    signature_format: 'sara.detached-ed25519.v1',
    payload,
    payload_sha256: sha256BundleSignaturePayloadV1(payload),
    signature_base64: signature,
  } as const

  const signUncheckedPayload = (candidate: unknown) => {
    const canonical = canonicalizeJson(candidate as JsonValue)
    return {
      signature_format: 'sara.detached-ed25519.v1',
      payload: candidate,
      payload_sha256: createHash('sha256').update(canonical, 'utf8').digest('hex'),
      signature_base64: sign(null, Buffer.from(canonical), keys.privateKey).toString('base64'),
    }
  }

  it('verifies only after strict schema, context digest, payload digest, and Ed25519 checks', () => {
    expect(BundleSignaturePayloadV1Schema.safeParse(payload).success).toBe(true)
    expect(DetachedBundleSignatureV1Schema.safeParse(envelope).success).toBe(true)
    expect(verifyDetachedBundleSignatureV1(envelope, publicKeyBase64, context)).toMatchObject({
      success: true,
      data: envelope,
      canonical_payload: Buffer.from(getBundleSignatureSigningBytesV1(payload)).toString('utf8'),
    })
  })

  it('canonicalizes the whole strict payload and rejects extra fields before signing or trust', () => {
    const extraPayload = { ...payload, unsigned_extra: true }
    expect(() => getBundleSignatureSigningBytesV1(extraPayload)).toThrow()

    const extraCanonical = canonicalizeJson(extraPayload as unknown as JsonValue)
    const attackerEnvelope = {
      ...envelope,
      payload: extraPayload,
      payload_sha256: SHA_A,
      signature_base64: sign(null, Buffer.from(extraCanonical), keys.privateKey).toString('base64'),
    }
    expect(verifyDetachedBundleSignatureV1(attackerEnvelope, publicKeyBase64, context)).toEqual({
      success: false,
      code: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
    })
    expect(
      verifyDetachedBundleSignatureV1(
        { ...envelope, unsigned_extra: true },
        publicKeyBase64,
        context
      )
    ).toEqual({ success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' })
  })

  it('rejects signed-malformed payloads and stale or forged body digests', () => {
    const malformedPayload = {
      ...payload,
      runtime_versions: { ...payload.runtime_versions, runtime_api_version: 2 },
    }
    const malformedBytes = Buffer.from(canonicalizeJson(malformedPayload as unknown as JsonValue))
    const malformedEnvelope = {
      ...envelope,
      payload: malformedPayload,
      payload_sha256: SHA_A,
      signature_base64: sign(null, malformedBytes, keys.privateKey).toString('base64'),
    }
    for (const [candidate, expected] of [
      [{ ...envelope, payload_sha256: SHA_A }, context],
      [{ ...envelope, payload: { ...payload, bundle_sha256: SHA_C } }, context],
      [envelope, { ...context, content_tree_sha256: SHA_C }],
      [malformedEnvelope, context],
    ] as const) {
      expect(verifyDetachedBundleSignatureV1(candidate, publicKeyBase64, expected)).toEqual({
        success: false,
        code: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
      })
    }
  })

  it('rejects every actionable payload mutation even when an attacker re-digests and re-signs it', () => {
    const mutations: readonly [string, unknown][] = [
      ['signature payload version', { ...payload, signature_payload_version: 2 }],
      ['signature context', { ...payload, signature_context: 'sara.plugin-bundle.v2' }],
      ['signature algorithm', { ...payload, signature_algorithm: 'ed448' }],
      ['key id', { ...payload, key_id: 'publisher-key-2' }],
      ['plugin slug', { ...payload, plugin_slug: 'other-plugin' }],
      ['plugin version', { ...payload, plugin_version: '1.2.4' }],
      ['manifest digest', { ...payload, manifest_sha256: SHA_C }],
      ['content tree digest', { ...payload, content_tree_sha256: SHA_C }],
      ['bundle digest', { ...payload, bundle_sha256: SHA_C }],
      [
        'contracts version',
        { ...payload, runtime_versions: { ...payload.runtime_versions, contracts_version: 2 } },
      ],
      [
        'runtime API version',
        { ...payload, runtime_versions: { ...payload.runtime_versions, runtime_api_version: 2 } },
      ],
      [
        'capability RPC version',
        {
          ...payload,
          runtime_versions: { ...payload.runtime_versions, capability_rpc_version: 2 },
        },
      ],
      [
        'event specversion',
        { ...payload, runtime_versions: { ...payload.runtime_versions, event_specversion: '2.0' } },
      ],
      [
        'trigger input version',
        { ...payload, runtime_versions: { ...payload.runtime_versions, trigger_input_version: 2 } },
      ],
      [
        'bundle signature payload version',
        {
          ...payload,
          runtime_versions: {
            ...payload.runtime_versions,
            bundle_signature_payload_version: 2,
          },
        },
      ],
    ]

    for (const [label, candidate] of mutations) {
      expect(
        verifyDetachedBundleSignatureV1(signUncheckedPayload(candidate), publicKeyBase64, context),
        label
      ).toEqual({ success: false, code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' })
    }
  })

  it('rejects signature mutation, wrong keys, malformed keys, and key-id mismatch', () => {
    const wrongKeys = generateKeyPairSync('ed25519')
    const wrongPublicKey = Buffer.from(
      wrongKeys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    )
      .subarray(-32)
      .toString('base64')
    const mutatedSignature = `${signature.slice(0, -4)}AAAA`
    for (const [candidate, key, expected] of [
      [{ ...envelope, signature_base64: mutatedSignature }, publicKeyBase64, context],
      [envelope, wrongPublicKey, context],
      [envelope, 'not-base64', context],
      [envelope, publicKeyBase64, { ...context, key_id: 'publisher-key-2' }],
    ] as const) {
      expect(verifyDetachedBundleSignatureV1(candidate, key, expected)).toEqual({
        success: false,
        code: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
      })
    }
  })

  it('matches a fixed independent UTF-8 Ed25519 signing vector', () => {
    const vectorPayload = {
      ...payload,
      key_id: 'publisher-é-固定',
    }
    const expectedSigningHex =
      '7b2262756e646c655f736861323536223a2262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262222c22636f6e74656e745f747265655f736861323536223a2239666238313537313235363631646639663037333961363332313635656337336433323433303930666538363566353364643135643638383266666565363638222c226b65795f6964223a227075626c69736865722dc3a92de59bbae5ae9a222c226d616e69666573745f736861323536223a2261616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161222c22706c7567696e5f736c7567223a2268656c6c6f2d706c7567696e222c22706c7567696e5f76657273696f6e223a22312e322e33222c2272756e74696d655f76657273696f6e73223a7b2262756e646c655f7369676e61747572655f7061796c6f61645f76657273696f6e223a312c226361706162696c6974795f7270635f76657273696f6e223a312c22636f6e7472616374735f76657273696f6e223a312c226576656e745f7370656376657273696f6e223a22312e30222c2272756e74696d655f6170695f76657273696f6e223a312c22747269676765725f696e7075745f76657273696f6e223a317d2c227369676e61747572655f616c676f726974686d223a2265643235353139222c227369676e61747572655f636f6e74657874223a22736172612e706c7567696e2d62756e646c652e7631222c227369676e61747572655f7061796c6f61645f76657273696f6e223a317d'
    const expectedPayloadSha256 = 'fe1dd5a61495e807ac243c60676fdcebda228bd3eb0f3d720cb82031fe2a39f3'
    const rawPublicKeyBase64 = 'A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg='
    const signatureBase64 =
      'lbpkfB8BjLmDVKXnLW8A0kgRmsjozN5g2V9WhNUsYkAKaRmNgez8rXwAZw2AkfPYXw1hr8NNAlGyL17HW/RHDA=='
    const signingBytes = Buffer.from(getBundleSignatureSigningBytesV1(vectorPayload))
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPublicKeyBase64, 'base64')]),
      format: 'der',
      type: 'spki',
    })

    expect(signingBytes.toString('hex')).toBe(expectedSigningHex)
    expect(createHash('sha256').update(signingBytes).digest('hex')).toBe(expectedPayloadSha256)
    expect(verify(null, signingBytes, publicKey, Buffer.from(signatureBase64, 'base64'))).toBe(true)
    expect(
      verifyDetachedBundleSignatureV1(
        {
          signature_format: 'sara.detached-ed25519.v1',
          payload: vectorPayload,
          payload_sha256: expectedPayloadSha256,
          signature_base64: signatureBase64,
        },
        rawPublicKeyBase64,
        { ...context, key_id: vectorPayload.key_id }
      )
    ).toMatchObject({ success: true })
  })
})
