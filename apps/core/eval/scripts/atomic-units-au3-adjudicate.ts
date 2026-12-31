import { createPublicKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { z } from 'zod'

import { redactSensitiveErrorMessage } from '../../src/services/logging/SensitiveLogRedaction'
import {
  exportRepresentativeAdjudicationPacket,
  representativeAdjudicationPacketSchema,
  representativeJudgeBundleSchema,
  representativeProducerBundleSchema,
  representativeReviewPolicySchema,
  signedRepresentativeDispositionSchema,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import {
  exportRepresentativeAdjudicationV2,
  representativeBlindReviewPacketSchemaV2,
  representativeInternalPacketSchemaV2,
  representativeJudgeBundleSchemaV2,
  representativeProducerBundleSchemaV2,
  signedRepresentativeDispositionSchemaV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import { writeImmutableRepresentativeArtifact } from '../atomic-units/RepresentativeEvidenceArtifactStore'
import {
  materializeAdjudicatedRepresentativeCorpora,
  materializeAdjudicatedRepresentativeCorporaV2,
} from '../atomic-units/RepresentativeEvidenceCorpusAdapter'
import {
  hashRepresentativeEvidence,
  representativeSourceManifestArtifactAnySchema,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { loadOperatorTrustedReviewerRegistry } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceReviewerTrust'

const MAX_JSON_BYTES = 32 * 1024 * 1024
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function requiredOption(name: string): string {
  const value = option(name)
  if (!value) throw new Error(`${name} is required.`)
  return value
}

async function boundedJson(path: string): Promise<unknown> {
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > MAX_JSON_BYTES) throw new Error(`Input exceeds ${MAX_JSON_BYTES} bytes.`)
  return JSON.parse(bytes.toString('utf8'))
}

function assertTenantScope(tenantId: string, tenantScopeHash: string): void {
  if (hashRepresentativeEvidence(tenantId) !== tenantScopeHash) {
    throw new Error('Adjudication artifact does not match the requested tenant scope.')
  }
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage:',
      '  pnpm atomic-units:au3:adjudicate export --tenant-id ID --manifest PATH --producer PATH --judge PATH --review-policy PATH --audit-seed VALUE --output PATH [--reviewer-output PATH]',
      '    v2 manifests require --reviewer-output; v1 uses only --output.',
      '  pnpm atomic-units:au3:adjudicate import --tenant-id ID --packet PATH [--reviewer-packet PATH] --disposition PATH --review-policy PATH --public-key PATH --build-identity-hash SHA256 --au3-pack-hash SHA256 --m11-pack-hash SHA256 --output PATH [--au3-output PATH] [--m11-output PATH]',
      '    v2 packets require --reviewer-packet and materialize the same AU3/M11 corpus contract as v1.',
      '',
      'Import requires the operator-controlled SARA_AU3_TRUSTED_REVIEWER_REGISTRY_PATH and SARA_AU3_TRUSTED_REVIEWER_REGISTRY_SHA256 environment variables.',
    ].join('\n') + '\n'
  )
}

async function exportPacket(): Promise<void> {
  const tenantId = requiredOption('--tenant-id')
  const manifestArtifact = representativeSourceManifestArtifactAnySchema.parse(
    await boundedJson(requiredOption('--manifest'))
  )
  assertTenantScope(tenantId, manifestArtifact.manifest.tenant_scope_hash)
  const reviewPolicy = representativeReviewPolicySchema.parse(
    await boundedJson(requiredOption('--review-policy'))
  )
  if (manifestArtifact.manifest.schema === 'sara.atomic-unit.representative-source-manifest.v2') {
    const exported = exportRepresentativeAdjudicationV2({
      manifest: manifestArtifact.manifest,
      producer: representativeProducerBundleSchemaV2.parse(
        await boundedJson(requiredOption('--producer'))
      ),
      judge: representativeJudgeBundleSchemaV2.parse(await boundedJson(requiredOption('--judge'))),
      reviewPolicy,
    })
    const internalArtifact = await writeImmutableRepresentativeArtifact({
      path: requiredOption('--output'),
      value: exported.internal_packet,
    })
    const reviewerArtifact = await writeImmutableRepresentativeArtifact({
      path: requiredOption('--reviewer-output'),
      value: exported.reviewer_packet,
    })
    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.atomic-unit.au3-adjudication-export-result.v2',
        status: 'blind_packets_exported',
        internal_packet_hash: exported.internal_packet.packet_hash,
        reviewer_packet_hash: exported.reviewer_packet.reviewer_packet_hash,
        adjudication_method: 'blind_human',
        producer_and_judge_withheld_from_reviewer: true,
        human_review_certified: false,
        internal_artifact_path: internalArtifact.path,
        reviewer_artifact_path: reviewerArtifact.path,
      })}\n`
    )
    return
  }
  const packet = exportRepresentativeAdjudicationPacket({
    manifest: manifestArtifact.manifest,
    producer: representativeProducerBundleSchema.parse(
      await boundedJson(requiredOption('--producer'))
    ),
    judge: representativeJudgeBundleSchema.parse(await boundedJson(requiredOption('--judge'))),
    review_policy: reviewPolicy,
    audit_seed: requiredOption('--audit-seed'),
  })
  const artifact = await writeImmutableRepresentativeArtifact({
    path: requiredOption('--output'),
    value: packet,
  })
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.atomic-unit.au3-adjudication-export-result.v1',
      status: 'packet_exported',
      packet_hash: packet.packet_hash,
      adjudication_method: packet.adjudication_method,
      review_protocol_hash: packet.review_protocol_hash,
      audit_required_count: packet.items.filter((item) => item.audit_required).length,
      human_review_certified: false,
      artifact_path: artifact.path,
    })}\n`
  )
}

async function importDisposition(): Promise<void> {
  const tenantId = requiredOption('--tenant-id')
  const packetValue = await boundedJson(requiredOption('--packet'))
  const publicKey = createPublicKey(await readFile(resolve(requiredOption('--public-key')), 'utf8'))
  const reviewPolicy = representativeReviewPolicySchema.parse(
    await boundedJson(requiredOption('--review-policy'))
  )
  const expectedBuildIdentityHash = hashSchema.parse(requiredOption('--build-identity-hash'))
  const trustedReviewerRegistry = await loadOperatorTrustedReviewerRegistry({
    expectedTenantId: tenantId,
    expectedBuildIdentityHash,
  })
  if (
    typeof packetValue === 'object' &&
    packetValue !== null &&
    'schema' in packetValue &&
    packetValue.schema === 'sara.atomic-unit.representative-internal-adjudication-packet.v2'
  ) {
    const packet = representativeInternalPacketSchemaV2.parse(packetValue)
    assertTenantScope(tenantId, packet.manifest.tenant_scope_hash)
    const au3PackHash = hashSchema.parse(requiredOption('--au3-pack-hash'))
    const m11PackHash = hashSchema.parse(requiredOption('--m11-pack-hash'))
    if (
      packet.evaluation_identity.au3_pack_hash !== au3PackHash ||
      packet.evaluation_identity.m11_pack_hash !== m11PackHash
    ) {
      throw new Error('V2 adjudication packet does not match the current locked fixture packs.')
    }
    const result = materializeAdjudicatedRepresentativeCorporaV2({
      internalPacket: packet,
      reviewerPacket: representativeBlindReviewPacketSchemaV2.parse(
        await boundedJson(requiredOption('--reviewer-packet'))
      ),
      disposition: signedRepresentativeDispositionSchemaV2.parse(
        await boundedJson(requiredOption('--disposition'))
      ),
      publicKey,
      reviewPolicy,
      trustedReviewerRegistry,
      expectedTenantId: tenantId,
      expectedBuildIdentityHash,
      au3PackHash,
      m11PackHash,
    })
    const artifact = await writeImmutableRepresentativeArtifact({
      path: requiredOption('--output'),
      value: result,
    })
    const au3Output = option('--au3-output')
    const m11Output = option('--m11-output')
    if (result.au3 && au3Output) {
      await writeImmutableRepresentativeArtifact({ path: au3Output, value: result.au3.corpus })
    }
    if (result.m11 && m11Output) {
      await writeImmutableRepresentativeArtifact({ path: m11Output, value: result.m11.corpus })
    }
    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.atomic-unit.au3-adjudication-import-result.v2',
        status: 'signed_independent_disposition_imported',
        packet_hash: result.packet_hash,
        disposition_hash: result.disposition_hash,
        required_observation_count: result.adjudication_denominator.required_observation_count,
        evaluated_observation_count: result.adjudication_denominator.evaluated_observation_count,
        retained_error_or_exclusion_count: result.adjudication_denominator.retained_exclusion_count,
        evaluation_ready: result.adjudication_denominator.evaluation_ready,
        au3_observation_count: result.au3?.corpus.observations.length ?? 0,
        m11_observation_count: result.m11?.corpus.observations.length ?? 0,
        human_review_verified: true,
        consumer_promotion_allowed: false,
        artifact_path: artifact.path,
      })}\n`
    )
    return
  }
  const packet = representativeAdjudicationPacketSchema.parse(packetValue)
  assertTenantScope(tenantId, packet.manifest.tenant_scope_hash)
  const disposition = signedRepresentativeDispositionSchema.parse(
    await boundedJson(requiredOption('--disposition'))
  )
  const result = materializeAdjudicatedRepresentativeCorpora({
    packet,
    disposition,
    publicKey,
    au3PackHash: hashSchema.parse(requiredOption('--au3-pack-hash')),
    m11PackHash: hashSchema.parse(requiredOption('--m11-pack-hash')),
    reviewPolicy,
    trustedReviewerRegistry,
    expectedTenantId: tenantId,
    expectedBuildIdentityHash,
  })
  const artifact = await writeImmutableRepresentativeArtifact({
    path: requiredOption('--output'),
    value: result,
  })
  const au3Output = option('--au3-output')
  const m11Output = option('--m11-output')
  if (result.au3 && au3Output) {
    await writeImmutableRepresentativeArtifact({ path: au3Output, value: result.au3.corpus })
  }
  if (result.m11 && m11Output) {
    await writeImmutableRepresentativeArtifact({ path: m11Output, value: result.m11.corpus })
  }
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.atomic-unit.au3-adjudication-import-result.v1',
      status: 'signed_disposition_imported',
      packet_hash: result.packet_hash,
      disposition_hash: result.disposition_hash,
      adjudication_method: result.adjudication_method,
      review_protocol_hash: result.review_protocol_hash,
      trusted_reviewer_registry_hash: result.trusted_reviewer_registry_hash,
      au3_observation_count: result.au3?.corpus.observations.length ?? 0,
      m11_observation_count: result.m11?.corpus.observations.length ?? 0,
      human_review_verified: true,
      consumer_promotion_allowed: false,
      artifact_path: artifact.path,
    })}\n`
  )
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }
  const command = process.argv[2]
  if (command === 'export') return exportPacket()
  if (command === 'import') return importDisposition()
  throw new Error('Expected adjudication command export or import.')
}

void main().catch((error) => {
  process.stderr.write(`${redactSensitiveErrorMessage(error)}\n`)
  process.exitCode = 1
})
