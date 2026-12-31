import {
  MAX_CAPABILITY_FRAME_BYTES,
  encodeCapabilityRpcRequestFrame,
  encodeCapabilityRpcResponseFrame,
  type CapabilityRpcRequestV1,
} from '@sara/plugin-contracts'
import { PluginSdkError } from './errors'

const FRAME_HEADER_BYTES = 4

export const encodeCapabilityFrame = (value: unknown): Buffer => {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new PluginSdkError(
      'PLUGIN_PROTOCOL_UNSUPPORTED',
      'Capability frame is not serializable JSON.'
    )
  }
  const payload = Buffer.from(serialized, 'utf8')
  if (payload.byteLength > MAX_CAPABILITY_FRAME_BYTES) {
    throw new PluginSdkError(
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED',
      'Capability request exceeds the maximum frame size.'
    )
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  payload.copy(frame, FRAME_HEADER_BYTES)
  return frame
}

export const encodeCapabilityRequestFrame = (request: CapabilityRpcRequestV1): Buffer =>
  Buffer.from(encodeCapabilityRpcRequestFrame(request))

export const encodeCapabilityResponseFrame = (
  request: CapabilityRpcRequestV1,
  response: unknown
): Buffer => Buffer.from(encodeCapabilityRpcResponseFrame(request, response))

export class CapabilityFrameDecoder {
  #buffer = Buffer.alloc(0)

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return []
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)])
    const values: unknown[] = []

    while (this.#buffer.byteLength >= FRAME_HEADER_BYTES) {
      const length = this.#buffer.readUInt32BE(0)
      if (length === 0 || length > MAX_CAPABILITY_FRAME_BYTES) {
        throw new PluginSdkError(
          'PLUGIN_PROTOCOL_UNSUPPORTED',
          'Capability frame has an invalid size.'
        )
      }
      if (this.#buffer.byteLength < FRAME_HEADER_BYTES + length) break

      const payload = this.#buffer.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length)
      this.#buffer = this.#buffer.subarray(FRAME_HEADER_BYTES + length)
      try {
        values.push(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)))
      } catch {
        throw new PluginSdkError(
          'PLUGIN_PROTOCOL_UNSUPPORTED',
          'Capability frame is not valid UTF-8 JSON.'
        )
      }
    }
    return values
  }

  finish(): void {
    if (this.#buffer.byteLength !== 0) {
      throw new PluginSdkError(
        'PLUGIN_PROTOCOL_UNSUPPORTED',
        'Capability response ended with an incomplete frame.'
      )
    }
  }
}
