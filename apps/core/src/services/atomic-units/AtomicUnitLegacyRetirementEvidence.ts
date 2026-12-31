import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import { getRuntimeBuildMetadata } from '../RuntimeInstanceHeartbeatService'
import type {
  AtomicUnitLegacyInventoryEntry,
  AtomicUnitLegacyInventoryKind,
} from './AtomicUnitLegacyRetirementService'
import type { AtomicUnitAu7Scope } from './AtomicUnitAu7Governance'
import { canonicalJson, stableHash } from './AtomicUnitStore'

export const ATOMIC_UNIT_C15_EVIDENCE_SCHEMA = 'sara.atomic-unit-c15-evidence.v1' as const
export const ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND = 'atomic_unit_c15_evidence' as const
export const ATOMIC_UNIT_C15_EVIDENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000
export const ATOMIC_UNIT_C15_TRUST_REGISTRY_PATH_ENV =
  'SARA_C15_TRUSTED_PRODUCER_REGISTRY_PATH' as const
export const ATOMIC_UNIT_C15_TRUST_REGISTRY_HASH_ENV =
  'SARA_C15_TRUSTED_PRODUCER_REGISTRY_SHA256' as const

export const ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES = [
  'direct_reader',
  'direct_writer',
  'export',
  'deletion',
  'dashboard',
  'failure_injection',
  'fallback_restore',
] as const satisfies readonly AtomicUnitLegacyInventoryKind[]

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)
const evidenceClassSchema = z.enum(ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES)

const evidenceArtifactSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_C15_EVIDENCE_SCHEMA),
    evidence_class: evidenceClassSchema,
    tenant_id: z.string().uuid(),
    object_family: bounded(160),
    retirement_revision: z.number().int().positive(),
    retirement_scope_hash: hashSchema,
    build_identity_hash: hashSchema,
    captured_at: z.string().datetime(),
    fresh_until: z.string().datetime(),
    validity: z.literal('valid'),
    superseded_by: z.null(),
    result: z
      .object({
        passed: z.literal(true),
        inventory_id: bounded(200),
        owner: bounded(240),
        path: bounded(1_000),
        status: z.literal('migrated'),
        direct_access_count: z.literal(0),
        parity: z.literal('passed'),
        restoration_available: z.boolean(),
      })
      .strict(),
  })
  .strict()

const evidenceProvenanceSchema = z
  .object({
    schema: z.literal('sara.atomic-unit-c15-evidence-provenance.v1'),
    producer_id: bounded(200),
    key_id: bounded(200),
    signature_algorithm: z.literal('ed25519'),
    signature_base64: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict()

const trustedProducerRegistrySchema = z
  .object({
    schema: z.literal('sara.atomic-unit-c15-trusted-producers.v1'),
    build_identity_hash: hashSchema,
    producers: z
      .array(
        z
          .object({
            producer_id: bounded(200),
            key_id: bounded(200),
            public_key_pem: bounded(8_192),
            tenant_ids: z.array(z.string().uuid()).min(1).max(1_000),
            valid_from: z.string().datetime(),
            valid_until: z.string().datetime(),
            enabled: z.literal(true),
          })
          .strict()
      )
      .min(1)
      .max(1_000),
  })
  .strict()

export interface AtomicUnitC15EvidenceArtifactRow {
  readonly id: string
  readonly tenantId: string
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly artifactKind: string
  readonly schemaVersion: string
  readonly artifactHash: string
  readonly artifactJson: unknown
  readonly provenanceJson: unknown
  readonly createdAt: Date
}

export interface AtomicUnitC15EvidenceStore {
  loadByRefs(input: {
    readonly tenantId: string
    readonly evidenceRefs: readonly string[]
  }): Promise<readonly AtomicUnitC15EvidenceArtifactRow[]>
}

export class KyselyAtomicUnitC15EvidenceStore implements AtomicUnitC15EvidenceStore {
  constructor(private readonly db: Kysely<Database>) {}

  async loadByRefs(input: {
    readonly tenantId: string
    readonly evidenceRefs: readonly string[]
  }): Promise<readonly AtomicUnitC15EvidenceArtifactRow[]> {
    if (!input.evidenceRefs.length) return []
    const rows = await this.db
      .selectFrom('tool_broker_evaluation_artifact')
      .select([
        'id',
        'tenant_id',
        'capability_id',
        'capability_version',
        'artifact_kind',
        'schema_version',
        'artifact_hash',
        'artifact_json',
        'provenance_json',
        'created_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', 'in', [...input.evidenceRefs])
      .execute()
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      capabilityId: row.capability_id,
      capabilityVersion: row.capability_version,
      artifactKind: row.artifact_kind,
      schemaVersion: row.schema_version,
      artifactHash: row.artifact_hash,
      artifactJson: row.artifact_json,
      provenanceJson: row.provenance_json,
      createdAt: row.created_at,
    }))
  }
}

const verifiedRegistry = Symbol('verifiedAtomicUnitC15TrustedProducerRegistry')
type TrustedProducerRegistry = z.infer<typeof trustedProducerRegistrySchema>

export type VerifiedAtomicUnitC15TrustedProducerRegistry = Readonly<{
  registry: TrustedProducerRegistry
  registryHash: string
  readonly [verifiedRegistry]: true
}>

export interface AtomicUnitC15TrustRegistryProvider {
  load(): Promise<VerifiedAtomicUnitC15TrustedProducerRegistry>
}

export function verifyAtomicUnitC15TrustRegistry(input: {
  readonly value: unknown
  readonly expectedHash: string
}): VerifiedAtomicUnitC15TrustedProducerRegistry {
  if (!/^[a-f0-9]{64}$/.test(input.expectedHash)) {
    throw new Error('C15 trusted-producer registry requires a pinned SHA-256 hash.')
  }
  const registry = trustedProducerRegistrySchema.parse(input.value)
  const producerKeys = registry.producers.map(
    (producer) => `${producer.producer_id}\u001f${producer.key_id}`
  )
  if (new Set(producerKeys).size !== producerKeys.length) {
    throw new Error('C15 trusted-producer registry contains an ambiguous producer key.')
  }
  const registryHash = atomicUnitC15TrustRegistryHash(registry)
  if (registryHash !== input.expectedHash) {
    throw new Error('C15 trusted-producer registry does not match its operator-pinned hash.')
  }
  const result = { registry, registryHash } as {
    registry: TrustedProducerRegistry
    registryHash: string
    [verifiedRegistry]: true
  }
  Object.defineProperty(result, verifiedRegistry, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  })
  return deepFreeze(result)
}

export function atomicUnitC15TrustRegistryHash(value: unknown): string {
  return sha256(trustedProducerRegistrySchema.parse(value))
}

export class FileAtomicUnitC15TrustRegistryProvider implements AtomicUnitC15TrustRegistryProvider {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async load(): Promise<VerifiedAtomicUnitC15TrustedProducerRegistry> {
    const path = this.env[ATOMIC_UNIT_C15_TRUST_REGISTRY_PATH_ENV]?.trim()
    const expectedHash = this.env[ATOMIC_UNIT_C15_TRUST_REGISTRY_HASH_ENV]?.trim()
    if (!path || !expectedHash) {
      throw new Error('C15 operator-controlled trust registry is unavailable.')
    }
    const bytes = await readFile(resolve(path))
    if (bytes.byteLength > 256 * 1_024) {
      throw new Error('C15 trusted-producer registry exceeds its bounded size.')
    }
    return verifyAtomicUnitC15TrustRegistry({
      value: JSON.parse(bytes.toString('utf8')),
      expectedHash,
    })
  }
}

export interface VerifiedAtomicUnitC15EvidencePacket {
  readonly inventory: readonly AtomicUnitLegacyInventoryEntry[]
  readonly evidencePacketHash: string
  readonly buildIdentityHash: string
  readonly retirementRevision: number
}

export interface AtomicUnitLegacyRetirementEvidenceVerifier {
  verify(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly retirementRevision: number
    readonly evidenceRefs: readonly string[]
    readonly now: Date
  }): Promise<VerifiedAtomicUnitC15EvidencePacket>
}

export class DurableAtomicUnitLegacyRetirementEvidenceVerifier implements AtomicUnitLegacyRetirementEvidenceVerifier {
  constructor(
    private readonly store: AtomicUnitC15EvidenceStore,
    private readonly trust: AtomicUnitC15TrustRegistryProvider,
    private readonly buildIdentity: () => string = currentAtomicUnitC15BuildIdentityHash
  ) {}

  async verify(input: {
    readonly scope: AtomicUnitAu7Scope
    readonly retirementRevision: number
    readonly evidenceRefs: readonly string[]
    readonly now: Date
  }): Promise<VerifiedAtomicUnitC15EvidencePacket> {
    const refs = [...new Set(input.evidenceRefs)]
    if (
      refs.length !== ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES.length ||
      refs.some((ref) => !z.string().uuid().safeParse(ref).success)
    ) {
      throw new Error('C15 requires exactly seven unique durable evidence artifact references.')
    }
    const buildIdentityHash = this.buildIdentity()
    if (!/^[a-f0-9]{64}$/.test(buildIdentityHash)) {
      throw new Error('C15 immutable runtime build identity is unavailable.')
    }
    const trusted = await this.trust.load()
    if (
      !(verifiedRegistry in trusted) ||
      trusted.registry.build_identity_hash !== buildIdentityHash
    ) {
      throw new Error('C15 operator trust is missing or bound to another build.')
    }
    const rows = await this.store.loadByRefs({
      tenantId: input.scope.tenantId,
      evidenceRefs: refs,
    })
    if (rows.length !== refs.length || rows.some((row) => !refs.includes(row.id))) {
      throw new Error('C15 durable evidence is missing, fake, or ambiguous.')
    }
    const scopeHash = stableHash('atomic-unit-c15-retirement-scope-v1', input.scope)
    const byClass = new Map<AtomicUnitLegacyInventoryKind, AtomicUnitLegacyInventoryEntry>()
    const verifiedArtifacts: { id: string; kind: AtomicUnitLegacyInventoryKind; hash: string }[] =
      []
    const nowMs = input.now.getTime()

    for (const row of rows) {
      if (
        row.tenantId !== input.scope.tenantId ||
        row.capabilityId !== input.scope.capabilityId ||
        row.capabilityVersion !== input.scope.capabilityVersion ||
        row.artifactKind !== ATOMIC_UNIT_C15_EVIDENCE_ARTIFACT_KIND ||
        row.schemaVersion !== ATOMIC_UNIT_C15_EVIDENCE_SCHEMA ||
        row.artifactHash !== atomicUnitC15EvidenceArtifactHash(row.artifactJson)
      ) {
        throw new Error('C15 durable evidence hash or capability binding is invalid.')
      }
      const artifact = evidenceArtifactSchema.parse(row.artifactJson)
      const provenance = evidenceProvenanceSchema.parse(row.provenanceJson)
      const capturedAt = Date.parse(artifact.captured_at)
      const freshUntil = Date.parse(artifact.fresh_until)
      const createdAt = row.createdAt.getTime()
      if (
        !Number.isFinite(capturedAt) ||
        !Number.isFinite(freshUntil) ||
        !Number.isFinite(createdAt) ||
        artifact.tenant_id !== input.scope.tenantId ||
        artifact.object_family !== input.scope.objectFamily ||
        artifact.retirement_revision !== input.retirementRevision ||
        artifact.retirement_scope_hash !== scopeHash ||
        artifact.build_identity_hash !== buildIdentityHash
      ) {
        throw new Error(
          'C15 durable evidence does not match tenant, family, revision, scope, or build.'
        )
      }
      if (
        capturedAt > nowMs ||
        createdAt > nowMs ||
        capturedAt > createdAt ||
        nowMs - capturedAt > ATOMIC_UNIT_C15_EVIDENCE_MAX_AGE_MS ||
        freshUntil < nowMs ||
        freshUntil < capturedAt ||
        freshUntil - capturedAt > ATOMIC_UNIT_C15_EVIDENCE_MAX_AGE_MS
      ) {
        throw new Error(
          'C15 durable evidence is future-dated, stale, or outside its freshness window.'
        )
      }
      const producer = trusted.registry.producers.find(
        (candidate) =>
          candidate.producer_id === provenance.producer_id &&
          candidate.key_id === provenance.key_id &&
          candidate.tenant_ids.includes(input.scope.tenantId)
      )
      if (
        !producer ||
        !producerSignatureIsValid(producer, provenance, row.artifactHash, capturedAt)
      ) {
        throw new Error('C15 durable evidence producer or signature is untrusted.')
      }
      if (byClass.has(artifact.evidence_class)) {
        throw new Error('C15 durable evidence contains an ambiguous duplicate class.')
      }
      if (
        (artifact.evidence_class === 'fallback_restore') !==
        artifact.result.restoration_available
      ) {
        throw new Error('C15 durable evidence failed its class-specific pass contract.')
      }
      byClass.set(artifact.evidence_class, {
        id: artifact.result.inventory_id,
        kind: artifact.evidence_class,
        owner: artifact.result.owner,
        path: artifact.result.path,
        status: artifact.result.status,
        directAccessCount: artifact.result.direct_access_count,
        parity: artifact.result.parity,
        evidenceRef: row.id,
        verifiedAt: new Date(capturedAt),
        restorationAvailable: artifact.result.restoration_available,
      })
      verifiedArtifacts.push({ id: row.id, kind: artifact.evidence_class, hash: row.artifactHash })
    }

    const inventory = ATOMIC_UNIT_C15_REQUIRED_EVIDENCE_CLASSES.map((kind) => byClass.get(kind))
    if (inventory.some((entry) => !entry)) {
      throw new Error('C15 durable evidence is missing a required class-specific pass.')
    }
    return {
      inventory: inventory as AtomicUnitLegacyInventoryEntry[],
      evidencePacketHash: stableHash(
        'atomic-unit-c15-evidence-packet-v1',
        verifiedArtifacts.sort((left, right) => left.kind.localeCompare(right.kind))
      ),
      buildIdentityHash,
      retirementRevision: input.retirementRevision,
    }
  }
}

export function atomicUnitC15EvidenceArtifactHash(value: unknown): string {
  return sha256(value)
}

export function currentAtomicUnitC15BuildIdentityHash(): string {
  const build = getRuntimeBuildMetadata()
  if (
    build.metadata_source !== 'bundle_manifest' ||
    build.build_dirty !== false ||
    !build.build_time ||
    /^(dev|local|unknown|unset|none)$/i.test(build.build_commit)
  ) {
    throw new Error('C15 retirement requires a clean immutable runtime build manifest.')
  }
  return stableHash('atomic-unit-c15-runtime-build-v1', build)
}

function producerSignatureIsValid(
  producer: TrustedProducerRegistry['producers'][number],
  provenance: z.infer<typeof evidenceProvenanceSchema>,
  artifactHash: string,
  capturedAt: number
): boolean {
  if (
    capturedAt < Date.parse(producer.valid_from) ||
    capturedAt > Date.parse(producer.valid_until)
  ) {
    return false
  }
  try {
    const publicKey = createPublicKey(producer.public_key_pem)
    if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') return false
    return verify(
      null,
      Buffer.from(artifactHash, 'hex'),
      publicKey,
      Buffer.from(provenance.signature_base64, 'base64')
    )
  } catch {
    return false
  }
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}
