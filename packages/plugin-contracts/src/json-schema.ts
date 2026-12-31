import { z } from 'zod'
import type { JsonValue } from './common'
import { canonicalizeJson } from './canonical-json'
import { BundleContentTreeV1Schema, DetachedBundleSignatureV1Schema } from './bundle-integrity'
import {
  CapabilityRpcRequestV1Schema,
  CapabilityRpcResponseSchema,
  SecretReferenceV1Schema,
} from './capability-rpc'
import { PluginRuntimeVersionSetV1Schema } from './compatibility'
import { PluginEventFilterV1Schema } from './event-filter'
import { PluginEventEnvelopeSchema } from './events'
import { HostProtocolMessageSchema } from './host-protocol'
import {
  CoreReleaseVerificationAttestationSchema,
  PLUGIN_MANIFEST_SEMANTIC_RULES,
  PluginManifestStructuralSchema,
  StructurallyReleaseEligibleSchema,
} from './manifest'
import { RunnerLaunchAuthorizationSchema } from './runtime'
import { PluginTriggerInputV1Schema } from './triggers'

const MANIFEST_SEMANTIC_VALIDATOR = {
  package: '@sara/plugin-contracts',
  export: 'validatePluginManifestForActivation',
  required_for_activation: true,
  rule_ids: Object.values(PLUGIN_MANIFEST_SEMANTIC_RULES),
} as const

export interface GeneratedJsonSchemaArtifact {
  readonly filename: string
  readonly id: string
  readonly title: string
  readonly schema: z.ZodType
  readonly comment?: string
  readonly semanticValidator?: Readonly<Record<string, JsonValue>>
}

export const JSON_SCHEMA_ARTIFACTS: readonly GeneratedJsonSchemaArtifact[] = [
  {
    filename: 'plugin-manifest.schema.json',
    id: 'https://getsara.pro/schemas/plugin-manifest.schema.json',
    title: 'SARA Plugin Manifest v1',
    schema: PluginManifestStructuralSchema,
    semanticValidator: MANIFEST_SEMANTIC_VALIDATOR,
  },
  {
    filename: 'plugin-event-envelope.schema.json',
    id: 'https://getsara.pro/schemas/plugin-event-envelope.schema.json',
    title: 'SARA Plugin Event Envelope v1',
    schema: PluginEventEnvelopeSchema,
  },
  {
    filename: 'dev-host-protocol.schema.json',
    id: 'https://getsara.pro/schemas/dev-host-protocol.schema.json',
    title: 'SARA Dev Control Host Protocol v1',
    schema: HostProtocolMessageSchema,
  },
  {
    filename: 'plugin-runtime-versions-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-runtime-versions-v1.schema.json',
    title: 'SARA Plugin Runtime Version Set v1',
    schema: PluginRuntimeVersionSetV1Schema,
  },
  {
    filename: 'plugin-capability-rpc-request-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-capability-rpc-request-v1.schema.json',
    title: 'SARA Plugin Capability RPC Request v1',
    schema: CapabilityRpcRequestV1Schema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'validateCapabilityRpcRequestV1',
      required_for_acceptance: true,
      allowed_secret_reference_positions: [
        'network.fetch.v1.params.authorization.secret_reference',
      ],
      canonical_handle_literals_forbidden_outside_allowed_positions: true,
      encoded_or_transformed_strings_are_ordinary_non_resolvable_data: true,
      plaintext_dlp_guarantee: false,
    },
  },
  {
    filename: 'plugin-capability-rpc-response-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-capability-rpc-response-v1.schema.json',
    title: 'SARA Plugin Capability RPC Response v1',
    schema: CapabilityRpcResponseSchema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'validateCapabilityRpcResponseV1',
      required_for_acceptance: true,
      requires_request: true,
      secrets_get_result: 'opaque_secret_reference_v1',
    },
  },
  {
    filename: 'plugin-secret-reference-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-secret-reference-v1.schema.json',
    title: 'SARA Plugin Opaque Secret Reference v1',
    schema: SecretReferenceV1Schema,
    comment:
      'Structural schema validation and context-shape matching do not establish issuance or resolution authority. Resolution requires a broker-private runtime-nominal per-attempt issuance registry; this package exports no registry or mint.',
    semanticValidator: {
      package: '@sara/plugin-contracts',
      schema_validation_does_not_prove_issuance: true,
      context_shape_matching_does_not_prove_issuance: true,
      non_authoritative_context_helper: 'secretReferenceV1MatchesContextShape',
      broker_private_nominal_issuance_registry_required: true,
      public_issuance_registry_or_mint_available: false,
    },
  },
  {
    filename: 'plugin-event-filter-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-event-filter-v1.schema.json',
    title: 'SARA Plugin Event Filter v1',
    schema: PluginEventFilterV1Schema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'validatePluginEventFilterV1',
      required_for_acceptance: true,
    },
  },
  {
    filename: 'plugin-trigger-input-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-trigger-input-v1.schema.json',
    title: 'SARA Plugin Trigger Input v1',
    schema: PluginTriggerInputV1Schema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'validatePluginTriggerInputV1',
      required_for_acceptance: true,
    },
  },
  {
    filename: 'plugin-content-tree-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-content-tree-v1.schema.json',
    title: 'SARA Plugin Bundle Content Tree v1',
    schema: BundleContentTreeV1Schema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'sha256BundleContentTreeV1',
      required_for_acceptance: true,
    },
  },
  {
    filename: 'plugin-detached-bundle-signature-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-detached-bundle-signature-v1.schema.json',
    title: 'SARA Plugin Detached Bundle Signature v1',
    schema: DetachedBundleSignatureV1Schema,
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'verifyDetachedBundleSignatureV1',
      required_for_acceptance: true,
      required_trusted_inputs: ['public_key_base64', 'expected_verification_context'],
      public_key_must_be_trusted: true,
    },
  },
  {
    filename: 'plugin-core-release-verification-attestation-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-core-release-verification-attestation-v1.schema.json',
    title: 'SARA Core Plugin Release Verification Attestation v1',
    schema: CoreReleaseVerificationAttestationSchema,
    comment:
      'This JSON Schema validates shape only; it does not enforce the canonical Zod cross-field identity, digest, publication, or timestamp rules. Structural acceptance requires the validator named by x-sara-semantic-validator. These structural checks do not establish Core provenance or release authority; authenticated Core transport, runtime-nominal Core authority, and publisher trust verification remain mandatory.',
    semanticValidator: {
      package: '@sara/plugin-contracts',
      json_schema_shape_only: true,
      required_for_structural_acceptance: true,
      non_authoritative_manifest_identity_helper:
        'coreReleaseAttestationV1MatchesManifestIdentityShape',
      canonical_digest_export: 'sha256CoreReleaseVerificationAttestationV1',
      strict_cross_field_schema_export: 'CoreReleaseVerificationAttestationSchema',
      schema_validation_does_not_prove_core_provenance: true,
      identity_shape_comparison_does_not_prove_core_provenance: true,
      authenticated_core_transport_required: true,
      runtime_nominal_core_authority_required: true,
      publisher_key_trust_and_detached_signature_verification_required: true,
    },
  },
  {
    filename: 'plugin-structural-release-eligibility-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-structural-release-eligibility-v1.schema.json',
    title: 'SARA Plugin Structural Release Eligibility v1',
    schema: StructurallyReleaseEligibleSchema,
    comment:
      'This JSON Schema validates shape only; it does not enforce release-to-attestation identity equality. Structural acceptance requires the validator named by x-sara-semantic-validator. That semantic validation remains non-authoritative and does not establish release eligibility without authenticated Core transport and runtime-nominal Core authority.',
    semanticValidator: {
      package: '@sara/plugin-contracts',
      export: 'hasStructurallyValidReleaseEligibility',
      json_schema_shape_only: true,
      required_for_structural_acceptance: true,
      structural_only: true,
      semantic_validation_does_not_prove_release_authority: true,
      authenticated_core_transport_required: true,
      runtime_nominal_core_authority_required: true,
    },
  },
  {
    filename: 'plugin-runner-launch-authorization-v1.schema.json',
    id: 'https://getsara.pro/schemas/plugin-runner-launch-authorization-v1.schema.json',
    title: 'SARA Plugin Runner Launch Authorization v1',
    schema: RunnerLaunchAuthorizationSchema,
    comment:
      'This JSON Schema validates shape only; it does not enforce the canonical Zod lifetime rule or equality with an external release attestation. Structural acceptance requires the validators named by x-sara-semantic-validator. Those semantic checks do not establish launch authority; authenticated Core transport, runtime-nominal Core authority, and the exact externally authenticated release attestation remain mandatory.',
    semanticValidator: {
      package: '@sara/plugin-contracts',
      json_schema_shape_only: true,
      required_for_structural_acceptance: true,
      strict_cross_field_schema_export: 'RunnerLaunchAuthorizationSchema',
      non_authoritative_release_binding_helper:
        'runnerLaunchAuthorizationV1MatchesReleaseAttestationShape',
      schema_validation_does_not_prove_launch_authority: true,
      release_shape_comparison_does_not_prove_launch_authority: true,
      authenticated_core_transport_required: true,
      runtime_nominal_core_authority_required: true,
      exact_release_attestation_digest_required: true,
    },
  },
] as const

const sortJsonValue = (value: JsonValue): JsonValue =>
  JSON.parse(canonicalizeJson(value)) as JsonValue

export const generateJsonSchemas = (): Readonly<Record<string, Record<string, JsonValue>>> => {
  const entries = JSON_SCHEMA_ARTIFACTS.map((artifact): [string, Record<string, JsonValue>] => {
    const converted = z.toJSONSchema(artifact.schema, {
      target: 'draft-2020-12',
      io: 'input',
      reused: 'ref',
    }) as Record<string, JsonValue>
    const document = {
      ...converted,
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: artifact.id,
      title: artifact.title,
      ...(artifact.semanticValidator
        ? {
            $comment:
              artifact.comment ??
              (artifact.filename === 'plugin-manifest.schema.json'
                ? 'Structural validation only. Activation requires the canonical two-phase semantic validator identified by x-sara-semantic-validator.'
                : 'Structural validation only. Acceptance requires the canonical semantic validator identified by x-sara-semantic-validator.'),
            'x-sara-semantic-validator': artifact.semanticValidator,
          }
        : {}),
    } satisfies Record<string, JsonValue>
    return [artifact.filename, sortJsonValue(document) as Record<string, JsonValue>]
  })
  return Object.fromEntries(entries)
}

export const serializeGeneratedJsonSchema = (schema: Record<string, JsonValue>): string =>
  `${JSON.stringify(schema, null, 2)}\n`
