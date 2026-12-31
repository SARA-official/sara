import { integrationError } from './integration-request-error'

export interface AIRuntimeSaveWarning {
  code: string
  message: string
}
export interface AIRuntimeSaveResponse {
  data?: unknown
  runtime_profile_warnings?: AIRuntimeSaveWarning[]
}
export function formatAIRuntimeSaveWarnings(warnings: AIRuntimeSaveWarning[], t: (key: string) => string): string {
  return warnings.map(warning => integrationError(t, warning)).join(' ')
}
