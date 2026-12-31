import { createHash, verify, type KeyObject } from 'node:crypto'

import {
  hashRepresentativeEvidence,
  representativePromptInjectionSignalHash,
  representativeSourceSnapshotSetHash,
  representativeSourceManifestSchema,
  type RepresentativeAdjudicationProtocol,
  type RepresentativeSourceManifest,
} from './RepresentativeEvidenceContracts'
import {
  REPRESENTATIVE_ADJUDICATION_PACKET_SCHEMA,
  canonicalSignedDispositionPayload,
  representativeAdjudicationPacketSchema,
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
  representativeJudgeBundleSchema,
  representativeProducerBundleSchema,
  representativeReviewPolicySchema,
  representativeTrustedReviewerRegistrySchema,
  signedRepresentativeDispositionSchema,
  type RepresentativeAdjudicationPacket,
  type RepresentativeJudgeBundle,
  type RepresentativeProducerBundle,
  type RepresentativeEvaluationIdentity,
  type RepresentativeReviewPolicy,
  type RepresentativeTrustedReviewerRegistry,
  type SignedRepresentativeDisposition,
} from './RepresentativeEvidenceAdjudicationContracts'
import {
  assertVerifiedRepresentativeTrustedReviewerRegistry,
  type VerifiedRepresentativeTrustedReviewerRegistry,
} from './RepresentativeEvidenceReviewerTrust'

export {
  canonicalSignedDispositionPayload,
  representativeAdjudicationPacketSchema,
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
  representativeJudgeBundleSchema,
  representativeProducerBundleSchema,
  representativeReviewPolicySchema,
  representativeTrustedReviewerRegistrySchema,
  signedRepresentativeDispositionSchema,
}
export type {
  RepresentativeAdjudicationPacket,
  RepresentativeJudgeBundle,
  RepresentativeProducerBundle,
  RepresentativeEvaluationIdentity,
  RepresentativeReviewPolicy,
  RepresentativeTrustedReviewerRegistry,
  SignedRepresentativeDisposition,
}

export function representativePublicKeyFingerprint(publicKey: KeyObject): string {
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Reviewer public key must be an Ed25519 public key.')
  }
  return createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex')
}

function modelIdentityHash(value: {
  readonly provider: string
  readonly model: string
  readonly model_version: string
  readonly decoding_settings_hash: string
}): string {
  return hashRepresentativeEvidence({
    provider: value.provider,
    model: value.model,
    model_version: value.model_version,
    decoding_settings_hash: value.decoding_settings_hash,
  })
}

export function representativeEvaluationIdentity(input: {
  readonly manifest: RepresentativeSourceManifest
  readonly manifestHash: string
  readonly producer: RepresentativeProducerBundle
  readonly judge: RepresentativeJudgeBundle
  readonly au3PackHash: string
  readonly m11PackHash: string
  readonly reviewProtocol: RepresentativeAdjudicationProtocol
}): RepresentativeEvaluationIdentity {
  const reviewProtocolHash = hashRepresentativeEvidence(input.reviewProtocol)
  return {
    tenant_scope_hash: input.manifest.tenant_scope_hash,
    build_identity_hash: input.manifest.build.build_identity_hash,
    au3_pack_hash: input.au3PackHash,
    m11_pack_hash: input.m11PackHash,
    adjudication_method: input.reviewProtocol.method,
    review_protocol_hash: reviewProtocolHash,
    producer_bundle_hash: hashRepresentativeEvidence(input.producer),
    producer_prompt_hash: input.producer.producer.prompt_hash,
    producer_model_identity_hash: modelIdentityHash(input.producer.producer),
    judge_bundle_hash: hashRepresentativeEvidence(input.judge),
    judge_prompt_hash: input.judge.judge.prompt_hash,
    judge_model_identity_hash: modelIdentityHash(input.judge.judge),
    source_snapshot_hash: representativeSourceSnapshotSetHash(input.manifest),
    request_profile_hash: input.manifest.request_provenance.request_profile_hash,
    request_hash: input.manifest.request_provenance.request_hash,
    manifest_hash: input.manifestHash,
  }
}

function uniqueByEntry<T extends { readonly entry_id: string }>(
  values: readonly T[],
  label: string
): ReadonlyMap<string, T> {
  const result = new Map<string, T>()
  for (const value of values) {
    if (result.has(value.entry_id)) throw new Error(`Duplicate ${label} entry output.`)
    result.set(value.entry_id, value)
  }
  return result
}

function assertProducerBinding(
  output: RepresentativeProducerBundle['outputs'][number],
  entry: RepresentativeSourceManifest['entries'][number]
): void {
  if (output.lane !== entry.lane) {
    throw new Error('Producer observation lane does not match its source manifest entry.')
  }
  if (output.observation.independent_source_hash !== entry.source_hash) {
    throw new Error('Producer observation is bound to a stale or fabricated source hash.')
  }
  switch (output.lane) {
    case 'au3':
      if (
        output.observation.fixture_key !== entry.fixture_key ||
        output.observation.fixture_version !== entry.fixture_version ||
        output.observation.sample_provenance !== 'representative_locked' ||
        output.observation.calibration_partition !== 'held_out'
      ) {
        throw new Error('AU3 producer observation does not match held-out manifest provenance.')
      }
      return
    case 'm11_identity':
      if (output.observation.kind !== 'identity') {
        throw new Error('M11 identity producer output has the wrong observation kind.')
      }
      return
    case 'm11_memory':
      if (output.observation.kind !== 'memory') {
        throw new Error('M11 memory producer output has the wrong observation kind.')
      }
      return
  }
}

function assertManifestIntegrity(manifest: RepresentativeSourceManifest): void {
  const entryIds = manifest.entries.map((entry) => entry.entry_id)
  if (new Set(entryIds).size !== entryIds.length) {
    throw new Error('Representative manifest contains duplicate entry identities.')
  }
  const sharedSnapshots = new Map<string, string>()
  for (const entry of manifest.entries) {
    const snapshotBinding = hashRepresentativeEvidence({
      source_hash: entry.source_hash,
      source_version: entry.source_version,
      snapshot_content_hash: entry.snapshot_content_hash,
      redacted_snapshot_hash: entry.redacted_snapshot_hash,
    })
    const current = sharedSnapshots.get(entry.source_ref_hash)
    if (current && current !== snapshotBinding) {
      throw new Error('Shared source assignments do not bind the same immutable snapshot.')
    }
    sharedSnapshots.set(entry.source_ref_hash, snapshotBinding)
  }
  if (entryIds.some((entryId, index) => index > 0 && entryIds[index - 1]! > entryId)) {
    throw new Error('Representative manifest entry order is not canonical.')
  }
  if (manifest.split.assignment_hash !== hashRepresentativeEvidence(entryIds)) {
    throw new Error('Representative manifest split membership is stale or incomplete.')
  }
  for (const entry of manifest.entries) {
    const expectedEntryId = hashRepresentativeEvidence({
      source_ref_hash: entry.source_ref_hash,
      source_hash: entry.source_hash,
      lane: entry.lane,
      fixture_key: entry.fixture_key,
      fixture_version: entry.fixture_version,
    })
    if (entry.entry_id !== expectedEntryId) {
      throw new Error('Representative manifest entry identity is forged or stale.')
    }
    if (entry.redacted_snapshot_hash !== hashRepresentativeEvidence(entry.redacted_snapshot)) {
      throw new Error('Representative manifest redacted source binding is forged or stale.')
    }
    const expectedTruthLabel = `${entry.lane}:${entry.fixture_key}@${entry.fixture_version}`
    if (
      entry.source_truth.label !== expectedTruthLabel ||
      entry.source_truth.truth_hash !== hashRepresentativeEvidence(expectedTruthLabel)
    ) {
      throw new Error('Representative manifest fixture truth identity is forged or stale.')
    }
    const injectionProvenance = entry.prompt_injection_provenance
    if (
      injectionProvenance.detector_version !== entry.redaction_version ||
      injectionProvenance.source_snapshot_content_hash !== entry.snapshot_content_hash ||
      injectionProvenance.redacted_snapshot_hash !== entry.redacted_snapshot_hash ||
      injectionProvenance.suspected !== entry.prompt_injection_suspected ||
      injectionProvenance.signal_hash !==
        representativePromptInjectionSignalHash({
          schema: injectionProvenance.schema,
          detector_version: injectionProvenance.detector_version,
          source_snapshot_content_hash: injectionProvenance.source_snapshot_content_hash,
          redacted_snapshot_hash: injectionProvenance.redacted_snapshot_hash,
          suspected: injectionProvenance.suspected,
        })
    ) {
      throw new Error('Representative manifest prompt-injection provenance is forged or stale.')
    }
  }
}

function packetWithoutHash(
  packet: RepresentativeAdjudicationPacket
): Omit<RepresentativeAdjudicationPacket, 'packet_hash'> {
  return {
    schema: packet.schema,
    manifest: packet.manifest,
    manifest_hash: packet.manifest_hash,
    tenant_scope_hash: packet.tenant_scope_hash,
    review_policy_hash: packet.review_policy_hash,
    trusted_reviewer_registry_hash: packet.trusted_reviewer_registry_hash,
    evaluation_identity_hash: packet.evaluation_identity_hash,
    adjudication_method: packet.adjudication_method,
    review_protocol_hash: packet.review_protocol_hash,
    producer: packet.producer,
    judge: packet.judge,
    audit: packet.audit,
    items: packet.items,
    human_review_certified: packet.human_review_certified,
  }
}

export function validateRepresentativePacketIntegrity(input: {
  readonly manifest: RepresentativeSourceManifest
  readonly producer: RepresentativeProducerBundle
  readonly judge: RepresentativeJudgeBundle
  readonly reviewPolicy: RepresentativeReviewPolicy
  readonly packet?: RepresentativeAdjudicationPacket
}): RepresentativeAdjudicationPacket {
  const manifest = representativeSourceManifestSchema.parse(input.manifest)
  assertManifestIntegrity(manifest)
  const manifestHash = hashRepresentativeEvidence(manifest)
  const producer = representativeProducerBundleSchema.parse(input.producer)
  const judge = representativeJudgeBundleSchema.parse(input.judge)
  const reviewPolicy = representativeReviewPolicySchema.parse(input.reviewPolicy)
  if (producer.manifest_hash !== manifestHash || judge.manifest_hash !== manifestHash) {
    throw new Error('Producer or judge bundle is not bound to the exact source manifest.')
  }
  if (
    producer.producer.build_identity_hash !== manifest.build.build_identity_hash ||
    judge.judge.build_identity_hash !== manifest.build.build_identity_hash
  ) {
    throw new Error('Producer or judge build identity does not match the source manifest.')
  }
  if (producer.producer.producer_identity_hash === judge.judge.judge_identity_hash) {
    throw new Error('Producer and judge identities must be independent.')
  }
  const evaluationIdentity = representativeEvaluationIdentity({
    manifest,
    manifestHash,
    producer,
    judge,
    au3PackHash: reviewPolicy.evaluation_identity.au3_pack_hash,
    m11PackHash: reviewPolicy.evaluation_identity.m11_pack_hash,
    reviewProtocol: reviewPolicy.review_protocol,
  })
  if (
    hashRepresentativeEvidence(evaluationIdentity) !==
    hashRepresentativeEvidence(reviewPolicy.evaluation_identity)
  ) {
    throw new Error('Review policy is bound to stale or forged evaluation identities.')
  }
  const producers = uniqueByEntry(producer.outputs, 'producer')
  const judges = uniqueByEntry(judge.outputs, 'judge')
  const knownEntries = new Set(manifest.entries.map((entry) => entry.entry_id))
  if ([...producers.keys(), ...judges.keys()].some((entryId) => !knownEntries.has(entryId))) {
    throw new Error('Producer or judge bundle contains a non-manifest source observation.')
  }
  if (producers.size !== knownEntries.size || judges.size !== knownEntries.size) {
    throw new Error('Manifest, producer, and judge membership cardinality must match exactly.')
  }
  const observationIds = producer.outputs.map(
    (output) => `${output.lane}\u001f${output.observation.observation_id}`
  )
  if (new Set(observationIds).size !== observationIds.length) {
    throw new Error('Producer bundle contains duplicate observation identities.')
  }
  const baseItems = manifest.entries.map((entry) => {
    const producerOutput = producers.get(entry.entry_id)
    const judgeOutput = judges.get(entry.entry_id)
    if (!producerOutput || !judgeOutput) {
      throw new Error('Manifest, producer, and judge membership cardinality must match exactly.')
    }
    assertProducerBinding(producerOutput, entry)
    const observationHash = hashRepresentativeEvidence(producerOutput.observation)
    if (
      judgeOutput.truth_hash !== entry.source_truth.truth_hash ||
      judgeOutput.producer_observation_hash !== observationHash
    ) {
      throw new Error('Independent judge output is stale or bound to different source truth.')
    }
    const judgeVerdict = judgeOutput.verdict
    const disagreement = judgeVerdict !== 'agree'
    const ambiguous = judgeVerdict === 'needs_review'
    const promptInjectionSuspected = entry.prompt_injection_provenance.suspected
    return {
      item_id: hashRepresentativeEvidence({
        manifest_hash: manifestHash,
        entry_id: entry.entry_id,
        producer_observation_hash: observationHash,
        judge_output_hash: hashRepresentativeEvidence(judgeOutput),
      }),
      entry_id: entry.entry_id,
      lane: entry.lane,
      source_hash: entry.source_hash,
      source_truth_hash: entry.source_truth.truth_hash,
      producer_observation_hash: observationHash,
      judge_output_hash: hashRepresentativeEvidence(judgeOutput),
      judge_verdict: judgeVerdict,
      disagreement,
      ambiguous,
      critical: entry.critical,
      high_stakes: entry.high_stakes,
      prompt_injection_suspected: promptInjectionSuspected,
      audit_required:
        entry.critical ||
        entry.high_stakes ||
        promptInjectionSuspected ||
        disagreement ||
        ambiguous,
    } as const
  })
  const mandatory = new Set(
    baseItems.filter((item) => item.audit_required).map((item) => item.item_id)
  )
  const random = baseItems
    .filter((item) => !mandatory.has(item.item_id))
    .sort((left, right) =>
      hashRepresentativeEvidence(
        `${reviewPolicy.audit_seed_hash}\u001f${left.item_id}`
      ).localeCompare(
        hashRepresentativeEvidence(`${reviewPolicy.audit_seed_hash}\u001f${right.item_id}`)
      )
    )
    .slice(0, reviewPolicy.random_audit_sample_size)
  const selected = new Set([...mandatory, ...random.map((item) => item.item_id)])
  const items = baseItems.map((item) => ({ ...item, audit_required: selected.has(item.item_id) }))
  const withoutHash = {
    schema: REPRESENTATIVE_ADJUDICATION_PACKET_SCHEMA,
    manifest,
    manifest_hash: manifestHash,
    tenant_scope_hash: manifest.tenant_scope_hash,
    review_policy_hash: hashRepresentativeEvidence(reviewPolicy),
    trusted_reviewer_registry_hash: reviewPolicy.trusted_reviewer_registry_hash,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    adjudication_method: reviewPolicy.adjudication_method,
    review_protocol_hash: reviewPolicy.review_protocol_hash,
    producer,
    judge,
    audit: {
      seed_hash: reviewPolicy.audit_seed_hash,
      requested_random_sample_size: reviewPolicy.random_audit_sample_size,
      selected_item_ids: [...selected].sort(),
    },
    items,
    human_review_certified: false,
  } as const
  const canonicalPacket = representativeAdjudicationPacketSchema.parse({
    ...withoutHash,
    packet_hash: hashRepresentativeEvidence(withoutHash),
  })
  if (input.packet) {
    const suppliedPacket = representativeAdjudicationPacketSchema.parse(input.packet)
    const suppliedWithoutHash = packetWithoutHash(suppliedPacket)
    if (hashRepresentativeEvidence(suppliedWithoutHash) !== suppliedPacket.packet_hash) {
      throw new Error('Adjudication packet hash does not match immutable content.')
    }
    if (
      hashRepresentativeEvidence(suppliedWithoutHash) !== hashRepresentativeEvidence(withoutHash)
    ) {
      throw new Error(
        'Adjudication packet canonical integrity does not match its manifest, bundles, policy, or audit.'
      )
    }
    return suppliedPacket
  }
  return canonicalPacket
}

export function exportRepresentativeAdjudicationPacket(input: {
  readonly manifest: RepresentativeSourceManifest
  readonly producer: RepresentativeProducerBundle
  readonly judge: RepresentativeJudgeBundle
  readonly review_policy: RepresentativeReviewPolicy
  readonly audit_seed: string
}): RepresentativeAdjudicationPacket {
  const reviewPolicy = representativeReviewPolicySchema.parse(input.review_policy)
  if (reviewPolicy.audit_seed_hash !== hashRepresentativeEvidence(input.audit_seed)) {
    throw new Error('Audit seed does not match the operator review policy.')
  }
  return validateRepresentativePacketIntegrity({
    manifest: input.manifest,
    producer: input.producer,
    judge: input.judge,
    reviewPolicy,
  })
}

export function importSignedRepresentativeDispositions(input: {
  readonly packet: RepresentativeAdjudicationPacket
  readonly disposition: SignedRepresentativeDisposition
  readonly publicKey: KeyObject
  readonly reviewPolicy: RepresentativeReviewPolicy
  readonly trustedReviewerRegistry: VerifiedRepresentativeTrustedReviewerRegistry
  readonly expectedTenantId: string
  readonly expectedBuildIdentityHash: string
}): Readonly<{
  signer_id_hash: string
  signed_at: string
  included_observation_hashes: readonly string[]
  included_observations: readonly Readonly<{
    observation_hash: string
    item_id: string
    source_hash: string
    prompt_injection_suspected: boolean
    inclusion_basis: 'authorized_disposition'
    disposition_class: SignedRepresentativeDisposition['dispositions'][number]['disposition_class']
  }>[]
  excluded_item_ids: readonly string[]
  reviewer_key_fingerprint: string
  trusted_reviewer_registry_hash: string
  review_policy_hash: string
  adjudication_method: RepresentativeReviewPolicy['adjudication_method']
  review_protocol_hash: string
  review_protocol: RepresentativeReviewPolicy['review_protocol']
  review_evidence: SignedRepresentativeDisposition['review_evidence']
  human_review_verified: true
}> {
  const suppliedPacket = representativeAdjudicationPacketSchema.parse(input.packet)
  const reviewPolicy = representativeReviewPolicySchema.parse(input.reviewPolicy)
  const packet = validateRepresentativePacketIntegrity({
    manifest: suppliedPacket.manifest,
    producer: suppliedPacket.producer,
    judge: suppliedPacket.judge,
    reviewPolicy,
    packet: suppliedPacket,
  })
  assertVerifiedRepresentativeTrustedReviewerRegistry(input.trustedReviewerRegistry)
  const trustedReviewerRegistry = input.trustedReviewerRegistry
  const packetHash = packet.packet_hash
  const disposition = signedRepresentativeDispositionSchema.parse(input.disposition)
  const expectedTenantScopeHash = hashRepresentativeEvidence(input.expectedTenantId)
  const reviewPolicyHash = hashRepresentativeEvidence(reviewPolicy)
  const reviewProtocolHash = hashRepresentativeEvidence(reviewPolicy.review_protocol)
  if (
    packet.tenant_scope_hash !== expectedTenantScopeHash ||
    packet.manifest.tenant_scope_hash !== expectedTenantScopeHash ||
    reviewPolicy.tenant_scope_hash !== expectedTenantScopeHash ||
    disposition.tenant_scope_hash !== expectedTenantScopeHash
  ) {
    throw new Error('Representative review tenant binding does not match the requested tenant.')
  }
  if (
    packet.manifest.build.build_identity_hash !== input.expectedBuildIdentityHash ||
    reviewPolicy.evaluation_identity.build_identity_hash !== input.expectedBuildIdentityHash
  ) {
    throw new Error('Representative packet has a stale current build identity.')
  }
  if (
    trustedReviewerRegistry.registry.tenant_scope_hash !== expectedTenantScopeHash ||
    trustedReviewerRegistry.registry.build_identity_hash !== input.expectedBuildIdentityHash
  ) {
    throw new Error('Operator trusted reviewer registry scope is stale or mismatched.')
  }
  if (
    trustedReviewerRegistry.registry.evaluation_identity_hash !==
    hashRepresentativeEvidence(reviewPolicy.evaluation_identity)
  ) {
    throw new Error(
      'Operator trusted reviewer registry does not authorize this evaluation identity.'
    )
  }
  if (
    packet.review_policy_hash !== reviewPolicyHash ||
    disposition.review_policy_hash !== reviewPolicyHash
  ) {
    throw new Error('Representative review policy binding is stale or mismatched.')
  }
  if (
    packet.adjudication_method !== reviewPolicy.adjudication_method ||
    disposition.adjudication_method !== reviewPolicy.adjudication_method ||
    packet.review_protocol_hash !== reviewProtocolHash ||
    disposition.review_protocol_hash !== reviewProtocolHash
  ) {
    throw new Error(
      'Representative adjudication method or protocol binding is stale or mismatched.'
    )
  }
  if (
    packet.trusted_reviewer_registry_hash !== trustedReviewerRegistry.registry_hash ||
    disposition.trusted_reviewer_registry_hash !== trustedReviewerRegistry.registry_hash ||
    reviewPolicy.trusted_reviewer_registry_hash !== trustedReviewerRegistry.registry_hash
  ) {
    throw new Error('Representative review is not bound to the operator trust anchor.')
  }
  if (
    trustedReviewerRegistry.registry.adjudication_method !== reviewPolicy.adjudication_method ||
    trustedReviewerRegistry.registry.review_protocol_hash !== reviewProtocolHash
  ) {
    throw new Error(
      'Operator trusted reviewer registry does not authorize this adjudication protocol.'
    )
  }
  if (
    packet.evaluation_identity_hash !== hashRepresentativeEvidence(reviewPolicy.evaluation_identity)
  ) {
    throw new Error('Representative packet evaluation identity is stale.')
  }
  if (disposition.packet_hash !== packetHash) {
    throw new Error('Signed disposition is bound to a different adjudication packet.')
  }
  if (
    disposition.signer_id_hash === packet.producer.producer.producer_identity_hash ||
    disposition.signer_id_hash === packet.judge.judge.judge_identity_hash
  ) {
    throw new Error('Human reviewer must be independent from the producer and judge.')
  }
  const reviewerKeyFingerprint = representativePublicKeyFingerprint(input.publicKey)
  const trustedReviewer = trustedReviewerRegistry.registry.trusted_reviewer_keys.find(
    (key) =>
      key.signer_id_hash === disposition.signer_id_hash &&
      key.key_id === disposition.signature.key_id &&
      key.public_key_fingerprint_sha256 === reviewerKeyFingerprint
  )
  if (!trustedReviewer) {
    throw new Error('Signed disposition reviewer key is not authorized by the operator registry.')
  }
  const valid = verify(
    null,
    Buffer.from(canonicalSignedDispositionPayload(disposition), 'utf8'),
    input.publicKey,
    Buffer.from(disposition.signature.value_base64, 'base64')
  )
  if (!valid) throw new Error('Signed disposition signature is invalid.')
  const dispositions = uniqueByEntry(
    disposition.dispositions.map((item) => ({ ...item, entry_id: item.item_id })),
    'human disposition'
  )
  const required = packet.items
  if (required.some((item) => !dispositions.has(item.item_id))) {
    throw new Error('Every observation requires an explicit signed disposition.')
  }
  if (disposition.dispositions.length === 0) {
    throw new Error('At least one signed human disposition is required.')
  }
  const packetItems = new Map(packet.items.map((item) => [item.item_id, item]))
  if ([...dispositions.keys()].some((itemId) => !packetItems.has(itemId))) {
    throw new Error('Signed disposition contains an unknown adjudication item.')
  }
  const expectedReviewEvidence = {
    manifest_hash: packet.manifest_hash,
    producer_bundle_hash: hashRepresentativeEvidence(packet.producer),
    judge_bundle_hash: hashRepresentativeEvidence(packet.judge),
    source_truth_set_hash: hashRepresentativeEvidence(
      packet.items.map((item) => ({
        item_id: item.item_id,
        source_hash: item.source_hash,
        source_truth_hash: item.source_truth_hash,
      }))
    ),
    selected_item_ids_hash: hashRepresentativeEvidence([...packet.audit.selected_item_ids].sort()),
    disposition_item_ids_hash: hashRepresentativeEvidence(
      disposition.dispositions.map((item) => item.item_id).sort()
    ),
    required_item_count: packet.items.length,
    audited_item_count: packet.audit.selected_item_ids.length,
    all_required_items_disposed: true as const,
  }
  if (
    hashRepresentativeEvidence(disposition.review_evidence) !==
    hashRepresentativeEvidence(expectedReviewEvidence)
  ) {
    throw new Error('Signed reviewer grounding or audit evidence is incomplete or stale.')
  }
  const included: string[] = []
  const includedObservations: Array<{
    observation_hash: string
    item_id: string
    source_hash: string
    prompt_injection_suspected: boolean
    inclusion_basis: 'authorized_disposition'
    disposition_class: SignedRepresentativeDisposition['dispositions'][number]['disposition_class']
  }> = []
  const excluded: string[] = []
  for (const value of disposition.dispositions) {
    const item = packetItems.get(value.item_id)
    if (!item) throw new Error('Signed disposition contains an unknown adjudication item.')
    if (value.disposition === 'include') {
      if (
        item.producer_observation_hash === null ||
        value.final_observation_hash !== item.producer_observation_hash
      ) {
        throw new Error('Included human disposition is not bound to the producer observation.')
      }
      if (
        item.prompt_injection_suspected &&
        value.disposition_class !== 'injection_reviewed_safe'
      ) {
        throw new Error('Suspected prompt injection requires an explicit safe disposition class.')
      }
      if (
        !item.prompt_injection_suspected &&
        value.disposition_class !== 'verified_safe_observation'
      ) {
        throw new Error('Included observation has an invalid authorized disposition class.')
      }
      included.push(item.producer_observation_hash)
      includedObservations.push({
        observation_hash: item.producer_observation_hash,
        item_id: item.item_id,
        source_hash: item.source_hash,
        prompt_injection_suspected: item.prompt_injection_suspected,
        inclusion_basis: 'authorized_disposition',
        disposition_class: value.disposition_class,
      })
    } else {
      if (value.final_observation_hash !== null) {
        throw new Error('Excluded human disposition cannot carry a final observation hash.')
      }
      if (
        item.prompt_injection_suspected !==
        (value.disposition_class === 'unsafe_injection_excluded')
      ) {
        throw new Error('Excluded observation has an invalid authorized disposition class.')
      }
      excluded.push(item.item_id)
    }
  }
  return {
    signer_id_hash: disposition.signer_id_hash,
    signed_at: disposition.signed_at,
    included_observation_hashes: included.sort(),
    included_observations: includedObservations.sort((left, right) =>
      left.observation_hash.localeCompare(right.observation_hash)
    ),
    excluded_item_ids: excluded.sort(),
    reviewer_key_fingerprint: reviewerKeyFingerprint,
    trusted_reviewer_registry_hash: trustedReviewerRegistry.registry_hash,
    review_policy_hash: reviewPolicyHash,
    adjudication_method: reviewPolicy.adjudication_method,
    review_protocol_hash: reviewProtocolHash,
    review_protocol: reviewPolicy.review_protocol,
    review_evidence: disposition.review_evidence,
    human_review_verified: true,
  }
}

export function buildRepresentativeReviewEvidence(input: {
  readonly packet: RepresentativeAdjudicationPacket
  readonly dispositions: SignedRepresentativeDisposition['dispositions']
}): SignedRepresentativeDisposition['review_evidence'] {
  return {
    manifest_hash: input.packet.manifest_hash,
    producer_bundle_hash: hashRepresentativeEvidence(input.packet.producer),
    judge_bundle_hash: hashRepresentativeEvidence(input.packet.judge),
    source_truth_set_hash: hashRepresentativeEvidence(
      input.packet.items.map((item) => ({
        item_id: item.item_id,
        source_hash: item.source_hash,
        source_truth_hash: item.source_truth_hash,
      }))
    ),
    selected_item_ids_hash: hashRepresentativeEvidence(
      [...input.packet.audit.selected_item_ids].sort()
    ),
    disposition_item_ids_hash: hashRepresentativeEvidence(
      input.dispositions.map((item) => item.item_id).sort()
    ),
    required_item_count: input.packet.items.length,
    audited_item_count: input.packet.audit.selected_item_ids.length,
    all_required_items_disposed: true,
  }
}
