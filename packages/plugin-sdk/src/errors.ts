import {
  PluginErrorCodeSchema,
  PluginErrorSchema,
  type PluginError,
  type PluginErrorCode,
} from '@sara/plugin-contracts'

const SENSITIVE_TEXT = [
  /\bBearer\s+[^\s,;]+/gi,
  /\b(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s,;]+/gi,
]

export const sanitizeText = (value: string, maximumBytes = 1000): string => {
  let sanitized = value
  for (const pattern of SENSITIVE_TEXT) sanitized = sanitized.replace(pattern, '[REDACTED]')
  if (Buffer.byteLength(sanitized, 'utf8') <= maximumBytes) return sanitized

  let output = ''
  for (const character of sanitized) {
    if (Buffer.byteLength(output + character, 'utf8') > maximumBytes) break
    output += character
  }
  return output || 'Plugin operation failed.'
}

export class PluginSdkError extends Error {
  readonly code: PluginErrorCode
  readonly retryable: boolean

  constructor(code: PluginErrorCode, message: string, retryable = false) {
    super(sanitizeText(message))
    this.name = 'PluginSdkError'
    const parsedCode = PluginErrorCodeSchema.safeParse(code)
    this.code = parsedCode.success ? parsedCode.data : 'PLUGIN_RUNNER_CRASH'
    this.retryable = retryable
  }

  toPluginError(): PluginError {
    return { code: this.code, message: this.message, retryable: this.retryable }
  }
}

export const toSafePluginError = (error: unknown): PluginError => {
  if (error instanceof PluginSdkError) {
    try {
      const parsed = PluginErrorSchema.safeParse({
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      })
      if (parsed.success) return parsed.data
    } catch {
      // Fall through to the canonical opaque failure.
    }
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return {
      code: 'PLUGIN_DISPATCH_CANCELLED',
      message: 'Plugin invocation was cancelled.',
      retryable: false,
    }
  }
  return {
    code: 'PLUGIN_RUNNER_CRASH',
    message: 'Plugin handler failed.',
    retryable: false,
  }
}

export const abortError = (message = 'Plugin operation was cancelled.'): PluginSdkError =>
  new PluginSdkError('PLUGIN_DISPATCH_CANCELLED', message)
