import { z } from 'zod'
import {
  CapabilityRpcRequestSchema,
  CapabilityRpcRequestV1Schema,
  CapabilityRpcResponseSchema,
  validateCapabilityRpcResponseV1,
} from './capability-rpc'
import { PluginInvocationEnvelopeSchema, PluginResultEnvelopeSchema } from './runtime'
import {
  MAX_CAPABILITY_FRAME_BYTES,
  MAX_INVOCATION_FRAME_BYTES,
  MAX_RESULT_FRAME_BYTES,
  type PluginInvocationEnvelope,
  type PluginResultEnvelope,
} from './runtime'
import type {
  CapabilityRpcRequest,
  CapabilityRpcRequestV1,
  CapabilityRpcResponse,
} from './capability-rpc'

export const UINT32_BE_FRAME_PREFIX_BYTES = 4 as const
export const MAX_UINT32_BE_FRAME_PAYLOAD_BYTES = 0xffff_ffff

export const WireProtocolViolationSchema = z.enum([
  'SESSION_FINISHED',
  'EMPTY_FRAME',
  'OVERSIZED_FRAME',
  'TRUNCATED_FRAME',
  'INVALID_UTF8',
  'INVALID_JSON',
  'INVALID_ENVELOPE',
  'MISSING_LF_TERMINATOR',
  'CR_NOT_ALLOWED',
  'TRAILING_BYTES',
])
export type WireProtocolViolation = z.infer<typeof WireProtocolViolationSchema>

/** A fatal wire violation. A decoder session must never be reused after this error. */
export class PluginWireProtocolError extends Error {
  readonly name = 'PluginWireProtocolError'
  readonly fatal = true as const

  constructor(
    readonly violation: WireProtocolViolation,
    message: string
  ) {
    super(message)
  }
}

export interface JsonWireCodecOptions<T> {
  readonly schema: z.ZodType<T>
  readonly maximumPayloadBytes: number
  readonly label: string
}

const assertMaximumPayloadBytes = (maximumPayloadBytes: number): void => {
  if (
    !Number.isSafeInteger(maximumPayloadBytes) ||
    maximumPayloadBytes < 1 ||
    maximumPayloadBytes > MAX_UINT32_BE_FRAME_PAYLOAD_BYTES
  ) {
    throw new RangeError(
      `maximumPayloadBytes must be an integer between 1 and ${MAX_UINT32_BE_FRAME_PAYLOAD_BYTES}`
    )
  }
}

const protocolError = (violation: WireProtocolViolation, message: string): never => {
  throw new PluginWireProtocolError(violation, message)
}

const parseEnvelope = <T>(value: unknown, options: JsonWireCodecOptions<T>): T => {
  try {
    const parsed = options.schema.safeParse(value)
    if (parsed.success) return parsed.data
  } catch {
    // Cycles and hostile accessors are invalid envelopes, not transport crashes.
  }
  return protocolError('INVALID_ENVELOPE', `${options.label} does not satisfy its public schema.`)
}

const serializeEnvelope = <T>(value: unknown, options: JsonWireCodecOptions<T>): Buffer => {
  const envelope = parseEnvelope(value, options)
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(envelope)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined) {
    return protocolError('INVALID_ENVELOPE', `${options.label} is not serializable JSON.`)
  }
  const payload = Buffer.from(serialized, 'utf8')
  if (payload.byteLength === 0) {
    return protocolError('EMPTY_FRAME', `${options.label} has an empty JSON payload.`)
  }
  if (payload.byteLength > options.maximumPayloadBytes) {
    return protocolError(
      'OVERSIZED_FRAME',
      `${options.label} exceeds ${options.maximumPayloadBytes} UTF-8 bytes.`
    )
  }
  return payload
}

const decodePayload = <T>(payload: Uint8Array, options: JsonWireCodecOptions<T>): T => {
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(payload)
  } catch {
    return protocolError('INVALID_UTF8', `${options.label} is not valid UTF-8.`)
  }

  let value: unknown
  try {
    value = JSON.parse(decoded)
  } catch {
    return protocolError('INVALID_JSON', `${options.label} is not valid JSON.`)
  }
  return parseEnvelope(value, options)
}

/** Encodes one strict JSON envelope with a four-byte unsigned big-endian byte-length prefix. */
export const encodeLengthPrefixedJsonFrame = <T>(
  value: unknown,
  options: JsonWireCodecOptions<T>
): Uint8Array => {
  assertMaximumPayloadBytes(options.maximumPayloadBytes)
  const payload = serializeEnvelope(value, options)
  const frame = Buffer.allocUnsafe(UINT32_BE_FRAME_PREFIX_BYTES + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  payload.copy(frame, UINT32_BE_FRAME_PREFIX_BYTES)
  return frame
}

/**
 * Incrementally decodes zero or more uint32-BE length-prefixed JSON envelopes. Fragmented headers
 * and payloads and coalesced frames are accepted. Every violation is fatal for the session.
 */
export class LengthPrefixedJsonFrameSession<T> {
  readonly #options: JsonWireCodecOptions<T>
  #buffer = Buffer.alloc(0)
  #terminal = false

  constructor(options: JsonWireCodecOptions<T>) {
    assertMaximumPayloadBytes(options.maximumPayloadBytes)
    this.#options = options
  }

  get bufferedBytes(): number {
    return this.#buffer.byteLength
  }

  push(chunk: Uint8Array): readonly T[] {
    this.#assertOpen()
    if (chunk.byteLength === 0) return []
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)])
    const values: T[] = []

    try {
      while (this.#buffer.byteLength >= UINT32_BE_FRAME_PREFIX_BYTES) {
        const length = this.#buffer.readUInt32BE(0)
        if (length === 0) {
          return this.#fail('EMPTY_FRAME', `${this.#options.label} declares an empty frame.`)
        }
        if (length > this.#options.maximumPayloadBytes) {
          return this.#fail(
            'OVERSIZED_FRAME',
            `${this.#options.label} declares ${length} bytes; the maximum is ${this.#options.maximumPayloadBytes}.`
          )
        }
        const frameBytes = UINT32_BE_FRAME_PREFIX_BYTES + length
        if (this.#buffer.byteLength < frameBytes) break
        const payload = this.#buffer.subarray(UINT32_BE_FRAME_PREFIX_BYTES, frameBytes)
        values.push(decodePayload(payload, this.#options))
        this.#buffer = this.#buffer.subarray(frameBytes)
      }
      return values
    } catch (error) {
      this.#terminal = true
      this.#buffer = Buffer.alloc(0)
      throw error
    }
  }

  /** Marks EOF. Any partial prefix or payload is a fatal truncated-frame violation. */
  finish(): void {
    this.#assertOpen()
    this.#terminal = true
    if (this.#buffer.byteLength !== 0) {
      this.#buffer = Buffer.alloc(0)
      return protocolError(
        'TRUNCATED_FRAME',
        `${this.#options.label} transport ended with an incomplete frame.`
      )
    }
  }

  #assertOpen(): void {
    if (this.#terminal) {
      protocolError('SESSION_FINISHED', `${this.#options.label} decoder session is finished.`)
    }
  }

  #fail(violation: WireProtocolViolation, message: string): never {
    this.#terminal = true
    this.#buffer = Buffer.alloc(0)
    return protocolError(violation, message)
  }
}

/** Decodes exactly one complete frame and rejects zero or multiple coalesced frames. */
export const decodeLengthPrefixedJsonFrame = <T>(
  frame: Uint8Array,
  options: JsonWireCodecOptions<T>
): T => {
  const session = new LengthPrefixedJsonFrameSession(options)
  const values = session.push(frame)
  session.finish()
  if (values.length !== 1) {
    return protocolError(
      'INVALID_ENVELOPE',
      `${options.label} input must contain exactly one complete frame.`
    )
  }
  return values[0]!
}

/** Encodes one strict JSON envelope followed by exactly one LF byte. */
export const encodeLfTerminatedJson = <T>(
  value: unknown,
  options: JsonWireCodecOptions<T>
): Uint8Array => {
  assertMaximumPayloadBytes(options.maximumPayloadBytes)
  const payload = serializeEnvelope(value, options)
  return Buffer.concat([payload, Buffer.from([0x0a])])
}

/**
 * Incrementally decodes exactly one LF-terminated JSON envelope. The LF is not part of the payload;
 * CR, a second line, or any other byte after LF is forbidden. Call finish() at EOF to prove that no
 * trailing bytes arrived.
 */
export class LfTerminatedJsonSession<T> {
  readonly #options: JsonWireCodecOptions<T>
  #buffer = Buffer.alloc(0)
  #sawTerminator = false
  #candidate: T | undefined
  #terminal = false

  constructor(options: JsonWireCodecOptions<T>) {
    assertMaximumPayloadBytes(options.maximumPayloadBytes)
    this.#options = options
  }

  get bufferedBytes(): number {
    return this.#buffer.byteLength
  }

  push(chunk: Uint8Array): readonly T[] {
    this.#assertOpen()
    if (chunk.byteLength === 0) return []
    if (this.#sawTerminator) {
      return this.#fail('TRAILING_BYTES', `${this.#options.label} contains bytes after its LF.`)
    }
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)])
    const newline = this.#buffer.indexOf(0x0a)

    if (newline < 0) {
      if (this.#buffer.includes(0x0d)) {
        return this.#fail('CR_NOT_ALLOWED', `${this.#options.label} contains a CR byte.`)
      }
      if (this.#buffer.byteLength > this.#options.maximumPayloadBytes) {
        return this.#fail(
          'OVERSIZED_FRAME',
          `${this.#options.label} exceeds ${this.#options.maximumPayloadBytes} UTF-8 bytes.`
        )
      }
      return []
    }

    if (newline > this.#options.maximumPayloadBytes) {
      return this.#fail(
        'OVERSIZED_FRAME',
        `${this.#options.label} exceeds ${this.#options.maximumPayloadBytes} UTF-8 bytes.`
      )
    }
    if (newline !== this.#buffer.byteLength - 1) {
      return this.#fail(
        'TRAILING_BYTES',
        `${this.#options.label} must contain exactly one LF-terminated line.`
      )
    }
    const payload = this.#buffer.subarray(0, newline)
    if (payload.includes(0x0d)) {
      return this.#fail('CR_NOT_ALLOWED', `${this.#options.label} contains a CR byte.`)
    }

    try {
      const value = decodePayload(payload, this.#options)
      this.#buffer = Buffer.alloc(0)
      this.#sawTerminator = true
      this.#candidate = value
      // A syntactically complete line is not trusted until EOF proves that no trailing bytes exist.
      return []
    } catch (error) {
      this.#terminal = true
      this.#buffer = Buffer.alloc(0)
      throw error
    }
  }

  /** Marks EOF and returns the envelope only after proving that no trailing bytes were received. */
  finish(): T {
    this.#assertOpen()
    this.#terminal = true
    if (!this.#sawTerminator) {
      this.#buffer = Buffer.alloc(0)
      return protocolError(
        'MISSING_LF_TERMINATOR',
        `${this.#options.label} transport ended before its required LF.`
      )
    }
    return this.#candidate!
  }

  #assertOpen(): void {
    if (this.#terminal) {
      protocolError('SESSION_FINISHED', `${this.#options.label} decoder session is finished.`)
    }
  }

  #fail(violation: WireProtocolViolation, message: string): never {
    this.#terminal = true
    this.#buffer = Buffer.alloc(0)
    return protocolError(violation, message)
  }
}

/** Decodes exactly one LF-terminated envelope and treats the supplied byte array as EOF-complete. */
export const decodeLfTerminatedJson = <T>(
  line: Uint8Array,
  options: JsonWireCodecOptions<T>
): T => {
  const session = new LfTerminatedJsonSession(options)
  session.push(line)
  return session.finish()
}

const CAPABILITY_REQUEST_FRAME_OPTIONS = {
  schema: CapabilityRpcRequestV1Schema,
  maximumPayloadBytes: MAX_CAPABILITY_FRAME_BYTES,
  label: 'Capability RPC v1 request frame',
} as const

const LEGACY_CAPABILITY_REQUEST_FRAME_OPTIONS = {
  schema: CapabilityRpcRequestSchema,
  maximumPayloadBytes: MAX_CAPABILITY_FRAME_BYTES,
  label: 'Legacy capability RPC request frame',
} as const

const LEGACY_CAPABILITY_RESPONSE_FRAME_OPTIONS = {
  schema: CapabilityRpcResponseSchema,
  maximumPayloadBytes: MAX_CAPABILITY_FRAME_BYTES,
  label: 'Legacy capability RPC response frame',
} as const

const capabilityResponseFrameOptions = (request: CapabilityRpcRequestV1) => ({
  schema: CapabilityRpcResponseSchema.refine(
    (response) => validateCapabilityRpcResponseV1(request, response).success,
    'Capability RPC v1 response must match the originating request id and method result schema.'
  ),
  maximumPayloadBytes: MAX_CAPABILITY_FRAME_BYTES,
  label: 'Capability RPC v1 response frame',
})

const INVOCATION_LINE_OPTIONS = {
  schema: PluginInvocationEnvelopeSchema,
  maximumPayloadBytes: MAX_INVOCATION_FRAME_BYTES,
  label: 'Plugin invocation line',
} as const

const RESULT_LINE_OPTIONS = {
  schema: PluginResultEnvelopeSchema,
  maximumPayloadBytes: MAX_RESULT_FRAME_BYTES,
  label: 'Plugin result line',
} as const

export const encodeCapabilityRpcRequestFrame = (value: unknown): Uint8Array =>
  encodeLengthPrefixedJsonFrame(value, CAPABILITY_REQUEST_FRAME_OPTIONS)

export const decodeCapabilityRpcRequestFrame = (frame: Uint8Array): CapabilityRpcRequestV1 =>
  decodeLengthPrefixedJsonFrame(frame, CAPABILITY_REQUEST_FRAME_OPTIONS)

export class CapabilityRpcRequestFrameSession extends LengthPrefixedJsonFrameSession<CapabilityRpcRequestV1> {
  constructor() {
    super(CAPABILITY_REQUEST_FRAME_OPTIONS)
  }
}

export const encodeCapabilityRpcResponseFrame = (
  request: CapabilityRpcRequestV1,
  value: unknown
): Uint8Array => encodeLengthPrefixedJsonFrame(value, capabilityResponseFrameOptions(request))

export const decodeCapabilityRpcResponseFrame = (
  request: CapabilityRpcRequestV1,
  frame: Uint8Array
): CapabilityRpcResponse =>
  decodeLengthPrefixedJsonFrame(frame, capabilityResponseFrameOptions(request))

export class CapabilityRpcResponseFrameSession extends LengthPrefixedJsonFrameSession<CapabilityRpcResponse> {
  constructor(request: CapabilityRpcRequestV1) {
    super(capabilityResponseFrameOptions(request))
  }
}

/** Migration-only codec for the original method-permissive capability request envelope. */
export const encodeLegacyCapabilityRpcRequestFrame = (value: unknown): Uint8Array =>
  encodeLengthPrefixedJsonFrame(value, LEGACY_CAPABILITY_REQUEST_FRAME_OPTIONS)

/** Migration-only codec for the original method-permissive capability request envelope. */
export const decodeLegacyCapabilityRpcRequestFrame = (frame: Uint8Array): CapabilityRpcRequest =>
  decodeLengthPrefixedJsonFrame(frame, LEGACY_CAPABILITY_REQUEST_FRAME_OPTIONS)

export class LegacyCapabilityRpcRequestFrameSession extends LengthPrefixedJsonFrameSession<CapabilityRpcRequest> {
  constructor() {
    super(LEGACY_CAPABILITY_REQUEST_FRAME_OPTIONS)
  }
}

/** Migration-only codec for the original method-unbound capability response envelope. */
export const encodeLegacyCapabilityRpcResponseFrame = (value: unknown): Uint8Array =>
  encodeLengthPrefixedJsonFrame(value, LEGACY_CAPABILITY_RESPONSE_FRAME_OPTIONS)

/** Migration-only codec for the original method-unbound capability response envelope. */
export const decodeLegacyCapabilityRpcResponseFrame = (frame: Uint8Array): CapabilityRpcResponse =>
  decodeLengthPrefixedJsonFrame(frame, LEGACY_CAPABILITY_RESPONSE_FRAME_OPTIONS)

export class LegacyCapabilityRpcResponseFrameSession extends LengthPrefixedJsonFrameSession<CapabilityRpcResponse> {
  constructor() {
    super(LEGACY_CAPABILITY_RESPONSE_FRAME_OPTIONS)
  }
}

export const encodePluginInvocationLine = (value: unknown): Uint8Array =>
  encodeLfTerminatedJson(value, INVOCATION_LINE_OPTIONS)

export const decodePluginInvocationLine = (line: Uint8Array): PluginInvocationEnvelope =>
  decodeLfTerminatedJson(line, INVOCATION_LINE_OPTIONS)

export class PluginInvocationLineSession extends LfTerminatedJsonSession<PluginInvocationEnvelope> {
  constructor() {
    super(INVOCATION_LINE_OPTIONS)
  }
}

export const encodePluginResultLine = (value: unknown): Uint8Array =>
  encodeLfTerminatedJson(value, RESULT_LINE_OPTIONS)

export const decodePluginResultLine = (line: Uint8Array): PluginResultEnvelope =>
  decodeLfTerminatedJson(line, RESULT_LINE_OPTIONS)

export class PluginResultLineSession extends LfTerminatedJsonSession<PluginResultEnvelope> {
  constructor() {
    super(RESULT_LINE_OPTIONS)
  }
}
