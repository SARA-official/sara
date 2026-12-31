import { z } from 'zod'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'
import {
  canonicalRepresentativeEvidenceJson,
  hashRepresentativeEvidence,
  representativePromptInjectionSignalHash,
  representativeCollectionRequestAnySchema,
  representativeCollectionRequestSchema,
  representativeRedactedReviewSourceV2Schema,
  representativeSourceManifestSchema,
  representativeSourceManifestV2Schema,
  representativeSourceSnapshotAnySchema,
  representativeSourceSnapshotV2Schema,
  type RepresentativeCollectionEntry,
  type RepresentativeCollectionEntryV2,
  type RepresentativeCollectionRequest,
  type RepresentativeCollectionRequestAny,
  type RepresentativeCollectionRequestV2,
  type RepresentativeRedactedReviewSourceV2,
  type RepresentativeSourceManifest,
  type RepresentativeSourceManifestV2,
  type RepresentativeSourceSnapshot,
  type RepresentativeSourceSnapshotAny,
  type RepresentativeSourceSnapshotV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  assertRepresentativeCollectionFixtureBinding,
  assertVerifiedRepresentativeEvidencePackBindings,
  type VerifiedRepresentativeEvidencePackBindings,
} from './RepresentativeEvidencePackBinding'

export interface RepresentativeSourceReader {
  read(input: {
    readonly tenantId: string
    readonly userId: string | null
    readonly sourceRefIds: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<readonly RepresentativeSourceSnapshotAny[]>
}

export interface RepresentativeRedactionResult {
  readonly redacted: true
  readonly payload: unknown
  readonly pii_removed_count: number
  readonly prompt_injection_suspected: boolean
}

export interface RepresentativeRedactionResultV2 extends RepresentativeRedactionResult {
  readonly payload: RepresentativeRedactedReviewSourceV2
  readonly reviewability: 'privacy_preserving_structure'
  readonly serialized_byte_count: number
  readonly truncated: boolean
}

export interface RepresentativeRedactor {
  readonly version: string
  redact(
    snapshot: RepresentativeSourceSnapshotAny
  ): RepresentativeRedactionResult | RepresentativeRedactionResultV2
}

const representativeRedactionResultSchema = z
  .object({
    redacted: z.literal(true),
    payload: z.unknown(),
    pii_removed_count: z.number().int().min(0),
    prompt_injection_suspected: z.boolean(),
  })
  .strict()

const representativeRedactionResultV2Schema = representativeRedactionResultSchema
  .extend({
    payload: representativeRedactedReviewSourceV2Schema,
    reviewability: z.literal('privacy_preserving_structure'),
    serialized_byte_count: z
      .number()
      .int()
      .min(1)
      .max(32 * 1024),
    truncated: z.boolean(),
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.serialized_byte_count !== Buffer.byteLength(JSON.stringify(result.payload), 'utf8')
    ) {
      context.addIssue({ code: 'custom', message: 'Redacted snapshot byte count is stale.' })
    }
    if (result.truncated !== result.payload.bounds.truncated) {
      context.addIssue({ code: 'custom', message: 'Redaction truncation coverage is stale.' })
    }
  })

export class RepresentativeEvidenceCollectionError extends Error {
  constructor(
    readonly code:
      | 'CANCELLED'
      | 'SOURCE_SET_INVALID'
      | 'SOURCE_INELIGIBLE'
      | 'REDACTION_INVALID'
      | 'PACK_BINDING_INVALID',
    message: string
  ) {
    super(message)
    this.name = 'RepresentativeEvidenceCollectionError'
  }
}

const piiPattern =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:\+?\d[\d\s().-]{7,}\d)\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i

function throwIfCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new RepresentativeEvidenceCollectionError('CANCELLED', 'Collection cancelled.')
  error.name = 'AbortError'
  throw error
}

function visibleToRequest(snapshot: RepresentativeSourceSnapshot, userId: string | null): boolean {
  if (snapshot.visibility_scope === 'tenant') return true
  return (
    snapshot.visibility_scope === 'scope' && userId !== null && snapshot.owner_user_id === userId
  )
}

function assertEligible(
  snapshot: RepresentativeSourceSnapshotAny,
  entry: RepresentativeCollectionEntry | RepresentativeCollectionEntryV2,
  request: RepresentativeCollectionRequestAny
): void {
  const eligible =
    snapshot.origin === 'live_source_snapshot' &&
    !snapshot.synthetic &&
    snapshot.tenant_id === request.tenant_id &&
    snapshot.source_hash === entry.expected_source_hash &&
    /^[a-f0-9]{64}$/.test(snapshot.source_hash) &&
    Number.isInteger(snapshot.source_version) &&
    snapshot.source_version > 0 &&
    !snapshot.no_ai_usage &&
    snapshot.deleted_at === null &&
    visibleToRequest(snapshot, request.user_id)
  if (!eligible) {
    throw new RepresentativeEvidenceCollectionError(
      'SOURCE_INELIGIBLE',
      'Ineligible source snapshot; collection failed closed.'
    )
  }
}

function assertRedacted(value: unknown): void {
  const canonical = canonicalRepresentativeEvidenceJson(value)
  if (
    canonical !== canonicalRepresentativeEvidenceJson(redactSensitiveForLog(value)) ||
    piiPattern.test(canonical)
  ) {
    throw new RepresentativeEvidenceCollectionError(
      'REDACTION_INVALID',
      'Redacted source snapshot still contains prohibited material.'
    )
  }
}

function representativeSourceSnapshotV2(value: unknown): RepresentativeSourceSnapshotV2 {
  if (!value) {
    throw new RepresentativeEvidenceCollectionError(
      'SOURCE_SET_INVALID',
      'Source snapshot set is missing, duplicated, or contains unrequested records.'
    )
  }
  return representativeSourceSnapshotV2Schema.parse(value)
}

export class RepresentativeEvidenceCollectionService {
  constructor(
    private readonly sourceReader: RepresentativeSourceReader,
    private readonly redactor: RepresentativeRedactor,
    private readonly packBindings?: VerifiedRepresentativeEvidencePackBindings
  ) {}

  async collect(
    value: RepresentativeCollectionRequestV2,
    signal?: AbortSignal
  ): Promise<Readonly<{ manifest: RepresentativeSourceManifestV2; manifest_hash: string }>>
  async collect(
    value: RepresentativeCollectionRequest,
    signal?: AbortSignal
  ): Promise<Readonly<{ manifest: RepresentativeSourceManifest; manifest_hash: string }>>
  async collect(
    value: RepresentativeCollectionRequestAny,
    signal?: AbortSignal
  ): Promise<
    Readonly<{
      manifest: RepresentativeSourceManifest | RepresentativeSourceManifestV2
      manifest_hash: string
    }>
  > {
    const request = representativeCollectionRequestAnySchema.parse(value)
    const isV2 = request.schema === 'sara.atomic-unit.representative-collection-request.v2'
    if (isV2) {
      try {
        assertVerifiedRepresentativeEvidencePackBindings(this.packBindings)
        if (
          hashRepresentativeEvidence(this.packBindings.binding) !==
          hashRepresentativeEvidence(request.pack_binding)
        ) {
          throw new Error('Collection request fixture packs differ from the locked packs.')
        }
        request.entries.forEach((entry) =>
          assertRepresentativeCollectionFixtureBinding({
            bindings: this.packBindings!,
            entry,
          })
        )
      } catch (error) {
        throw new RepresentativeEvidenceCollectionError(
          'PACK_BINDING_INVALID',
          error instanceof Error ? error.message : 'Collection fixture pack binding is invalid.'
        )
      }
    }
    throwIfCancelled(signal)
    const sourceRefIds = [...new Set(request.entries.map((entry) => entry.source_ref_id))]
    const snapshots = z
      .array(representativeSourceSnapshotAnySchema)
      .max(20_000)
      .parse(
        await this.sourceReader.read({
          tenantId: request.tenant_id,
          userId: request.user_id,
          sourceRefIds,
          ...(signal ? { signal } : {}),
        })
      )
    throwIfCancelled(signal)
    const snapshotsByRef = new Map(snapshots.map((snapshot) => [snapshot.source_ref_id, snapshot]))
    if (snapshotsByRef.size !== snapshots.length || snapshots.length !== sourceRefIds.length) {
      throw new RepresentativeEvidenceCollectionError(
        'SOURCE_SET_INVALID',
        'Source snapshot set is missing, duplicated, or contains unrequested records.'
      )
    }

    if (isV2) {
      const entries = request.entries.map((entry) => {
        const snapshot = representativeSourceSnapshotV2(snapshotsByRef.get(entry.source_ref_id))
        assertEligible(snapshot, entry, request)
        const redacted = representativeRedactionResultV2Schema.parse(this.redactor.redact(snapshot))
        assertRedacted(redacted.payload)
        const sourceRefHash = hashRepresentativeEvidence(snapshot.source_ref_id)
        const snapshotContentHash = hashRepresentativeEvidence(snapshot.payload)
        const redactedSnapshotHash = hashRepresentativeEvidence(redacted.payload)
        const redactedSnapshotBytes = Buffer.byteLength(JSON.stringify(redacted.payload), 'utf8')
        const promptInjectionProvenanceWithoutHash = {
          schema: 'sara.atomic-unit.prompt-injection-provenance.v1' as const,
          detector_version: this.redactor.version,
          source_snapshot_content_hash: snapshotContentHash,
          redacted_snapshot_hash: redactedSnapshotHash,
          suspected: redacted.prompt_injection_suspected,
        }
        const pack = entry.lane === 'au3' ? request.pack_binding.au3 : request.pack_binding.m11
        const entryId = hashRepresentativeEvidence({
          source_ref_hash: sourceRefHash,
          source_hash: snapshot.source_hash,
          lane: entry.lane,
          fixture_key: entry.fixture_key,
          fixture_version: entry.fixture_version,
          fixture_hash: entry.fixture_hash,
          pack_hash: pack.pack_hash,
        })
        return {
          entry_id: entryId,
          source_ref_hash: sourceRefHash,
          source_hash: snapshot.source_hash,
          source_version: snapshot.source_version,
          source_kind: snapshot.source_kind,
          source_adapter: snapshot.source_adapter,
          snapshot_content_hash: snapshotContentHash,
          redacted_snapshot_hash: redactedSnapshotHash,
          redacted_snapshot: redacted.payload,
          redacted: true,
          redaction_version: this.redactor.version,
          redaction_policy_hash: hashRepresentativeEvidence(redacted.payload.redaction_policy),
          redacted_snapshot_bytes: redactedSnapshotBytes,
          pii_removed_count: redacted.pii_removed_count,
          redaction_truncated: redacted.truncated,
          reviewability: 'privacy_preserving_structure',
          prompt_injection_suspected: redacted.prompt_injection_suspected,
          prompt_injection_provenance: {
            ...promptInjectionProvenanceWithoutHash,
            signal_hash: representativePromptInjectionSignalHash(
              promptInjectionProvenanceWithoutHash
            ),
          },
          lane: entry.lane,
          fixture_binding: {
            fixture_key: entry.fixture_key,
            fixture_version: entry.fixture_version,
            fixture_hash: entry.fixture_hash,
            pack_key: pack.pack_key,
            pack_version: pack.pack_version,
            pack_hash: pack.pack_hash,
          },
          critical: entry.critical,
          high_stakes: entry.high_stakes,
          source_truth: {
            status: 'pending_independent_review',
            operator_supplied_truth_accepted: false,
          },
        } as const
      })
      const sortedEntries = [...entries].sort((left, right) =>
        left.entry_id.localeCompare(right.entry_id)
      )
      const manifest = representativeSourceManifestV2Schema.parse({
        schema: 'sara.atomic-unit.representative-source-manifest.v2',
        collection_id_hash: hashRepresentativeEvidence(request.collection_id),
        tenant_scope_hash: hashRepresentativeEvidence(request.tenant_id),
        user_scope_hash:
          request.user_id === null ? null : hashRepresentativeEvidence(request.user_id),
        captured_at: request.captured_at,
        immutable: true,
        synthetic: false,
        split: {
          split_id_hash: hashRepresentativeEvidence(request.split.split_id),
          partition: 'held_out',
          seed_hash: hashRepresentativeEvidence(request.split.seed),
          assignment_hash: hashRepresentativeEvidence(sortedEntries.map((entry) => entry.entry_id)),
          frozen_at: request.split.frozen_at,
          used_for_model_or_prompt_selection: false,
        },
        build: request.build,
        request_provenance: {
          ...request.request_provenance,
          request_hash: hashRepresentativeEvidence(request),
        },
        pack_binding: request.pack_binding,
        entries: sortedEntries,
      })
      return { manifest, manifest_hash: hashRepresentativeEvidence(manifest) }
    }

    const legacyRequest = representativeCollectionRequestSchema.parse(request)
    const entries = legacyRequest.entries.map((entry) => {
      const snapshot = snapshotsByRef.get(entry.source_ref_id)
      if (!snapshot) {
        throw new RepresentativeEvidenceCollectionError(
          'SOURCE_SET_INVALID',
          'Source snapshot set is missing, duplicated, or contains unrequested records.'
        )
      }
      assertEligible(snapshot, entry, legacyRequest)
      const redacted = representativeRedactionResultSchema.parse(this.redactor.redact(snapshot))
      assertRedacted(redacted.payload)
      const sourceRefHash = hashRepresentativeEvidence(snapshot.source_ref_id)
      const snapshotContentHash = hashRepresentativeEvidence(snapshot.payload)
      const redactedSnapshotHash = hashRepresentativeEvidence(redacted.payload)
      const promptInjectionProvenanceWithoutHash = {
        schema: 'sara.atomic-unit.prompt-injection-provenance.v1' as const,
        detector_version: this.redactor.version,
        source_snapshot_content_hash: snapshotContentHash,
        redacted_snapshot_hash: redactedSnapshotHash,
        suspected: redacted.prompt_injection_suspected,
      }
      const truthLabel = `${entry.lane}:${entry.fixture_key}@${entry.fixture_version}`
      const entryId = hashRepresentativeEvidence({
        source_ref_hash: sourceRefHash,
        source_hash: snapshot.source_hash,
        lane: entry.lane,
        fixture_key: entry.fixture_key,
        fixture_version: entry.fixture_version,
      })
      return {
        entry_id: entryId,
        source_ref_hash: sourceRefHash,
        source_hash: snapshot.source_hash,
        source_version: snapshot.source_version,
        source_kind: snapshot.source_kind,
        snapshot_content_hash: snapshotContentHash,
        redacted_snapshot_hash: redactedSnapshotHash,
        redacted_snapshot: redacted.payload,
        redacted: true,
        redaction_version: this.redactor.version,
        pii_removed_count: redacted.pii_removed_count,
        prompt_injection_suspected: redacted.prompt_injection_suspected,
        prompt_injection_provenance: {
          ...promptInjectionProvenanceWithoutHash,
          signal_hash: representativePromptInjectionSignalHash(
            promptInjectionProvenanceWithoutHash
          ),
        },
        lane: entry.lane,
        fixture_key: entry.fixture_key,
        fixture_version: entry.fixture_version,
        critical: entry.critical,
        high_stakes: entry.high_stakes,
        source_truth: {
          kind: 'locked_fixture_label',
          label: truthLabel,
          derivation_version: 'representative-source-truth.v1',
          truth_hash: hashRepresentativeEvidence(truthLabel),
        },
      } as const
    })
    const sortedEntries = [...entries].sort((left, right) =>
      left.entry_id.localeCompare(right.entry_id)
    )
    const manifest = representativeSourceManifestSchema.parse({
      schema: 'sara.atomic-unit.representative-source-manifest.v1',
      collection_id_hash: hashRepresentativeEvidence(legacyRequest.collection_id),
      tenant_scope_hash: hashRepresentativeEvidence(legacyRequest.tenant_id),
      user_scope_hash:
        legacyRequest.user_id === null ? null : hashRepresentativeEvidence(legacyRequest.user_id),
      captured_at: legacyRequest.captured_at,
      immutable: true,
      synthetic: false,
      split: {
        split_id_hash: hashRepresentativeEvidence(legacyRequest.split.split_id),
        partition: 'held_out',
        seed_hash: hashRepresentativeEvidence(legacyRequest.split.seed),
        assignment_hash: hashRepresentativeEvidence(sortedEntries.map((entry) => entry.entry_id)),
        frozen_at: legacyRequest.split.frozen_at,
        used_for_model_or_prompt_selection: false,
      },
      build: legacyRequest.build,
      request_provenance: {
        ...legacyRequest.request_provenance,
        request_hash: hashRepresentativeEvidence(legacyRequest),
      },
      entries: sortedEntries,
    })
    return { manifest, manifest_hash: hashRepresentativeEvidence(manifest) }
  }
}
