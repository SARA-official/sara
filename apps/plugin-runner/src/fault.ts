import type { PluginError, PluginErrorCode } from '@sara/plugin-contracts'

const SENSITIVE_TEXT = [
  /\bBearer\s+[^\s,;]+/giu,
  /\b(?:api[_-]?key|authorization|cookie|credential|password|private.?key|secret|token)\s*[:=]\s*[^\s,;]+/giu,
]

export const sanitizeHostText = (value: string, maximumBytes = 1000): string => {
  let sanitized = value
  for (const pattern of SENSITIVE_TEXT) sanitized = sanitized.replace(pattern, '[REDACTED]')
  if (Buffer.byteLength(sanitized, 'utf8') <= maximumBytes) return sanitized
  let output = ''
  for (const character of sanitized) {
    if (Buffer.byteLength(output + character, 'utf8') > maximumBytes) break
    output += character
  }
  return output || 'Runner operation failed.'
}

export class RunnerFault extends Error {
  readonly pluginError: PluginError

  constructor(code: PluginErrorCode, message: string, retryable: boolean) {
    const safeMessage = sanitizeHostText(message)
    super(safeMessage)
    this.name = 'RunnerFault'
    this.pluginError = { code, message: safeMessage, retryable }
  }
}

export const sanitizePluginError = (error: PluginError): PluginError => ({
  code: error.code,
  message: sanitizeHostText(error.message),
  retryable: error.retryable,
})

export const asPluginError = (error: unknown): PluginError => {
  if (error instanceof RunnerFault) return error.pluginError
  return {
    code: 'PLUGIN_RUNNER_CRASH',
    message: 'Runner operation failed.',
    retryable: true,
  }
}
