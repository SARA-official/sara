import {
  assertJsonPayloadWithinBytes,
  AuthenticatedJsonPayloadCipher,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../security/AuthenticatedJsonPayloadCipher'

/**
 * Plaintext byte cap of one encrypted projection content payload. 512 KiB, raised from the
 * never-calibrated 256 KiB literal after measurement (sixth member of the
 * uncalibrated-size-limit family after 0803/0813/0825): the real contact wiki page —
 * `OBJECT_WIKI_MAX_UNITS` is the page's own contracted budget — measured 344,471 bytes of
 * persisted content at the then-current 150 units on 2026-09-05, so the old cap rejected a page
 * the unit budget explicitly allows.
 *
 * Re-measured at the 250-unit budget: 358,132 bytes, 68% of this cap. Growth
 * is linear at ~1.2 KB per admitted unit over the measured range (118,705 B at 50 to 358,132 B at
 * 250), so the cap still has room above the largest page ever rendered — but it is now the
 * binding constraint on raising `OBJECT_WIKI_MAX_UNITS` further, not a comfortable margin.
 *
 * This constant is the cipher's guard against an unbounded payload, not the content policy. Since
 * renderer v6 the content policy is the unit budget, whose overflow is named unit by unit in
 * `coverage.omitted`, plus the two bounded VIEWS (`recent_changes`, `sources`) that page their
 * rest through `sections[].more`; home sections carry no item budget at all.
 * The cipher itself accepts limits up to 16 MiB (`assertMaximumBytes`); raising the cap loosens
 * no authentication, key derivation, or envelope check, and payloads stored under the old cap
 * stay readable because the same constant bounds decrypt.
 */
export const ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES = 524_288

interface AtomicUnitProjectionContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly projectionId: string
  readonly contentSchema: string
  readonly schemaVersion: number
}

export interface EncryptAtomicUnitProjectionContentInput extends AtomicUnitProjectionContext {
  readonly payload: JsonValue
}

export interface DecryptAtomicUnitProjectionContentInput extends AtomicUnitProjectionContext {
  readonly envelope: AuthenticatedJsonEnvelope
}

export type AtomicUnitProjectionPayloadAdapterErrorCode = 'AU_PROJECTION_PAYLOAD_SHAPE_INVALID'

export class AtomicUnitProjectionPayloadAdapterError extends Error {
  constructor(readonly code: AtomicUnitProjectionPayloadAdapterErrorCode) {
    super(code)
    this.name = 'AtomicUnitProjectionPayloadAdapterError'
  }
}

export class AtomicUnitProjectionPayloadAdapter {
  constructor(
    private readonly cipher: AuthenticatedJsonCipherBoundary = new AuthenticatedJsonPayloadCipher()
  ) {}

  encryptContent(input: EncryptAtomicUnitProjectionContentInput): AuthenticatedJsonEnvelope {
    const payload = requireJsonObject(input.payload)
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES)
    return this.cipher.encrypt(
      payload,
      projectionContext(input),
      ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES
    )
  }

  decryptContent(input: DecryptAtomicUnitProjectionContentInput): JsonValue {
    const payload = this.cipher.decrypt(
      input.envelope,
      projectionContext(input),
      ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(payload, ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES)
    return requireJsonObject(payload)
  }
}

function projectionContext(input: AtomicUnitProjectionContext): AuthenticatedJsonContext {
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1) {
    fail()
  }
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: 'object_projection',
    recordId: input.projectionId,
    field: 'content',
    payloadSchemaVersion: `object-projection/${input.contentSchema}/record-v${input.schemaVersion}`,
    purpose: 'atomic-unit.projection.content',
  }
}

function requireJsonObject(payload: JsonValue): { [key: string]: JsonValue } {
  if (payload === null || Array.isArray(payload) || typeof payload !== 'object') {
    fail()
  }
  return payload
}

function fail(): never {
  throw new AtomicUnitProjectionPayloadAdapterError('AU_PROJECTION_PAYLOAD_SHAPE_INVALID')
}
