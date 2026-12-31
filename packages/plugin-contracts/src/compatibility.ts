import { z } from 'zod'

export const PLUGIN_CONTRACT_VERSION_VALUES = Object.freeze([1] as const)
export const PLUGIN_RUNTIME_API_VERSION_VALUES = Object.freeze([1] as const)
export const PLUGIN_CAPABILITY_RPC_VERSION_VALUES = Object.freeze([1] as const)
export const PLUGIN_EVENT_SPECVERSION_VALUES = Object.freeze(['1.0'] as const)
export const PLUGIN_TRIGGER_INPUT_VERSION_VALUES = Object.freeze([1] as const)
export const PLUGIN_BUNDLE_SIGNATURE_PAYLOAD_VERSION_VALUES = Object.freeze([1] as const)

export const PluginContractVersionV1Schema = z.literal(1)
export const PluginRuntimeApiVersionV1Schema = z.literal(1)
export const PluginCapabilityRpcVersionV1Schema = z.literal(1)
export const PluginEventSpecversionV1Schema = z.literal('1.0')
export const PluginTriggerInputVersionV1Schema = z.literal(1)
export const PluginBundleSignaturePayloadVersionV1Schema = z.literal(1)

export const PluginRuntimeVersionSetCandidateSchema = z
  .object({
    contracts_version: z.number().int().positive(),
    runtime_api_version: z.number().int().positive(),
    capability_rpc_version: z.number().int().positive(),
    event_specversion: z.string().min(1).max(20),
    trigger_input_version: z.number().int().positive(),
    bundle_signature_payload_version: z.number().int().positive(),
  })
  .strict()
  .readonly()
export type PluginRuntimeVersionSetCandidate = z.infer<
  typeof PluginRuntimeVersionSetCandidateSchema
>

export const PluginRuntimeVersionSetV1Schema = z
  .object({
    contracts_version: PluginContractVersionV1Schema,
    runtime_api_version: PluginRuntimeApiVersionV1Schema,
    capability_rpc_version: PluginCapabilityRpcVersionV1Schema,
    event_specversion: PluginEventSpecversionV1Schema,
    trigger_input_version: PluginTriggerInputVersionV1Schema,
    bundle_signature_payload_version: PluginBundleSignaturePayloadVersionV1Schema,
  })
  .strict()
  .readonly()
export type PluginRuntimeVersionSetV1 = z.infer<typeof PluginRuntimeVersionSetV1Schema>

export const PLUGIN_RUNTIME_VERSION_SET_V1 = Object.freeze({
  contracts_version: 1,
  runtime_api_version: 1,
  capability_rpc_version: 1,
  event_specversion: '1.0',
  trigger_input_version: 1,
  bundle_signature_payload_version: 1,
}) satisfies PluginRuntimeVersionSetV1

export const PluginCompatibilityDimensionSchema = z.enum([
  'contracts_version',
  'runtime_api_version',
  'capability_rpc_version',
  'event_specversion',
  'trigger_input_version',
  'bundle_signature_payload_version',
])
export type PluginCompatibilityDimension = z.infer<typeof PluginCompatibilityDimensionSchema>

export type PluginRuntimeCompatibilityDecision =
  | {
      readonly compatible: true
      readonly versions: PluginRuntimeVersionSetV1
    }
  | {
      readonly compatible: false
      readonly code: 'PLUGIN_PROTOCOL_UNSUPPORTED'
      readonly reason: 'malformed_version_set' | 'unsupported_version'
      readonly dimension: PluginCompatibilityDimension | null
      readonly offered: string | number | null
      readonly supported: readonly (string | number)[]
    }

const VERSION_DIMENSIONS = Object.freeze([
  Object.freeze(['contracts_version', PLUGIN_CONTRACT_VERSION_VALUES] as const),
  Object.freeze(['runtime_api_version', PLUGIN_RUNTIME_API_VERSION_VALUES] as const),
  Object.freeze(['capability_rpc_version', PLUGIN_CAPABILITY_RPC_VERSION_VALUES] as const),
  Object.freeze(['event_specversion', PLUGIN_EVENT_SPECVERSION_VALUES] as const),
  Object.freeze(['trigger_input_version', PLUGIN_TRIGGER_INPUT_VERSION_VALUES] as const),
  Object.freeze([
    'bundle_signature_payload_version',
    PLUGIN_BUNDLE_SIGNATURE_PAYLOAD_VERSION_VALUES,
  ] as const),
] as const)

const selectedV1Versions = (): PluginRuntimeVersionSetV1 =>
  Object.freeze({ ...PLUGIN_RUNTIME_VERSION_SET_V1 })

/** Exact-v1 negotiation: unknown or malformed versions fail closed without coercion or fallback. */
export const decidePluginRuntimeCompatibility = (
  value: unknown
): PluginRuntimeCompatibilityDecision => {
  const candidate = PluginRuntimeVersionSetCandidateSchema.safeParse(value)
  if (!candidate.success) {
    return Object.freeze({
      compatible: false,
      code: 'PLUGIN_PROTOCOL_UNSUPPORTED',
      reason: 'malformed_version_set',
      dimension: null,
      offered: null,
      supported: Object.freeze([]),
    })
  }

  for (const [dimension, supported] of VERSION_DIMENSIONS) {
    const offered = candidate.data[dimension]
    if (!(supported as readonly (string | number)[]).includes(offered)) {
      return Object.freeze({
        compatible: false,
        code: 'PLUGIN_PROTOCOL_UNSUPPORTED',
        reason: 'unsupported_version',
        dimension,
        offered,
        supported,
      })
    }
  }

  return Object.freeze({ compatible: true, versions: selectedV1Versions() })
}
