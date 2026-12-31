import {
  MAX_LOG_BYTES_PER_ATTEMPT,
  serializedJsonBytes,
  type CapabilityRpcParamsV1For,
  type JsonValue,
} from '@sara/plugin-contracts'
import type { CapabilityClient } from './capabilities'
import { PluginSdkError, sanitizeText } from './errors'

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error'

const SECRET_KEY = /(?:authorization|cookie|credential|password|private.?key|secret|token)/i

const redact = (value: unknown, seen = new WeakSet<object>()): JsonValue => {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return sanitizeText(value, 4000)
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') {
    return `[${typeof value}]`
  }
  if (value instanceof Error) return { name: sanitizeText(value.name), message: '[REDACTED]' }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    return value.map((child) => redact(child, seen))
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    const output: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redact(child, seen)
    }
    return output
  }
  return String(value)
}

export class PluginLogger {
  readonly #capabilities: CapabilityClient
  readonly #signal: AbortSignal
  readonly #deadlineAt: number
  #bytes = 0

  constructor(capabilities: CapabilityClient, signal: AbortSignal, deadlineAt: number) {
    this.#capabilities = capabilities
    this.#signal = signal
    this.#deadlineAt = deadlineAt
  }

  get bytesEmitted(): number {
    return this.#bytes
  }

  async write(level: PluginLogLevel, message: string, metadata?: unknown): Promise<void> {
    const params: CapabilityRpcParamsV1For<'runtime.log.v1'> =
      metadata === undefined
        ? { level, message: sanitizeText(message, 4000) }
        : { level, message: sanitizeText(message, 4000), metadata: redact(metadata) }
    const bytes = serializedJsonBytes(params)
    if (this.#bytes + bytes > MAX_LOG_BYTES_PER_ATTEMPT) {
      throw new PluginSdkError('PLUGIN_RESULT_LIMIT_EXCEEDED', 'Plugin log byte limit exceeded.')
    }
    this.#bytes += bytes
    await this.#capabilities.call('runtime.log.v1', params, {
      signal: this.#signal,
      deadlineAt: this.#deadlineAt,
    })
  }

  debug(message: string, metadata?: unknown): Promise<void> {
    return this.write('debug', message, metadata)
  }

  info(message: string, metadata?: unknown): Promise<void> {
    return this.write('info', message, metadata)
  }

  warn(message: string, metadata?: unknown): Promise<void> {
    return this.write('warn', message, metadata)
  }

  error(message: string, metadata?: unknown): Promise<void> {
    return this.write('error', message, metadata)
  }
}

export const redactLogValue = (value: unknown): JsonValue => redact(value)
