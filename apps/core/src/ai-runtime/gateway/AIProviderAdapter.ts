import type {
  BuildProviderRequestInput,
  BuildToolResultContinuationInput,
  CompileToolsInput,
  ParsedProviderResponse,
  ParseProviderResponseInput,
  ProtocolStateValidationResult,
  ProviderRequest,
  ValidateProtocolStateInput,
} from './types'

export interface AIProviderAdapter {
  readonly provider: string
  readonly protocol: string

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest

  parseResponse(input: ParseProviderResponseInput): ParsedProviderResponse

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest

  compileTools(input: CompileToolsInput): unknown[]

  validateProtocolState(input: ValidateProtocolStateInput): ProtocolStateValidationResult
}
