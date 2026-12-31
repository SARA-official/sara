import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { describe, expect, it } from 'vitest'
import {
  CapabilityRpcRequestFrameSession,
  CapabilityRpcResponseFrameSession,
  LegacyCapabilityRpcRequestFrameSession,
  LfTerminatedJsonSession,
  LengthPrefixedJsonFrameSession,
  MAX_UINT32_BE_FRAME_PAYLOAD_BYTES,
  PluginResultLineSession,
  PluginWireProtocolError,
  UINT32_BE_FRAME_PREFIX_BYTES,
  decodeCapabilityRpcRequestFrame,
  decodeCapabilityRpcResponseFrame,
  decodeLengthPrefixedJsonFrame,
  decodePluginResultLine,
  encodeCapabilityRpcRequestFrame,
  encodeCapabilityRpcResponseFrame,
  encodeLengthPrefixedJsonFrame,
  encodeLfTerminatedJson,
  encodePluginResultLine,
} from './framing'

const DISPATCH_ID = '00000000-0000-4000-8000-000000000001'
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000002'

const capabilityRequest = {
  v: 1,
  id: 'rpc_golden01',
  method: 'runtime.log.v1',
  params: { level: 'info', message: 'golden runtime log' },
} as const

const pluginResult = {
  schema_version: 1,
  runtime_api_version: 1,
  dispatch_id: DISPATCH_ID,
  attempt_id: ATTEMPT_ID,
  ok: true,
  result: { status: 'ok' },
} as const

const readGoldenHex = (filename: string): Buffer =>
  Buffer.from(
    readFileSync(resolve(__dirname, '../fixtures/framing', filename), 'utf8').trim(),
    'hex'
  )

const rawFrame = (payload: Uint8Array): Buffer => {
  const frame = Buffer.alloc(UINT32_BE_FRAME_PREFIX_BYTES + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  Buffer.from(payload).copy(frame, UINT32_BE_FRAME_PREFIX_BYTES)
  return frame
}

const expectViolation = (operation: () => unknown, violation: string): void => {
  try {
    operation()
    throw new Error('Expected a wire protocol violation.')
  } catch (error) {
    expect(error).toBeInstanceOf(PluginWireProtocolError)
    expect(error).toMatchObject({ violation, fatal: true })
  }
}

describe('uint32-BE JSON framing', () => {
  it('matches the checked-in capability request golden bytes', () => {
    const encoded = Buffer.from(encodeCapabilityRpcRequestFrame(capabilityRequest))
    expect(encoded).toEqual(readGoldenHex('capability-request-v1.hex'))
    expect(UINT32_BE_FRAME_PREFIX_BYTES).toBe(4)
    expect(MAX_UINT32_BE_FRAME_PAYLOAD_BYTES).toBe(0xffff_ffff)
    expect(encoded.readUInt32BE(0)).toBe(encoded.byteLength - UINT32_BE_FRAME_PREFIX_BYTES)
    expect(decodeCapabilityRpcRequestFrame(encoded)).toEqual(capabilityRequest)
  })

  it('accepts every fragmentation boundary, including a split prefix', () => {
    const frame = Buffer.from(encodeCapabilityRpcRequestFrame(capabilityRequest))
    for (let split = 0; split <= frame.byteLength; split += 1) {
      const session = new CapabilityRpcRequestFrameSession()
      const values = [...session.push(frame.subarray(0, split))]
      values.push(...session.push(frame.subarray(split)))
      session.finish()
      expect(values, `split at byte ${split}`).toEqual([capabilityRequest])
    }
  })

  it('accepts coalesced frames and preserves their order', () => {
    const second = { ...capabilityRequest, id: 'rpc_golden02' }
    const session = new CapabilityRpcRequestFrameSession()
    const values = session.push(
      Buffer.concat([
        Buffer.from(encodeCapabilityRpcRequestFrame(capabilityRequest)),
        Buffer.from(encodeCapabilityRpcRequestFrame(second)),
      ])
    )
    session.finish()
    expect(values).toEqual([capabilityRequest, second])
  })

  it('accepts the exact configured payload limit and rejects the next byte', () => {
    const options = { schema: z.string(), maximumPayloadBytes: 4, label: 'Bounded frame' } as const
    expect(Buffer.from(encodeLengthPrefixedJsonFrame('ab', options)).readUInt32BE(0)).toBe(4)
    expectViolation(() => encodeLengthPrefixedJsonFrame('abc', options), 'OVERSIZED_FRAME')
    expectViolation(
      () => new LengthPrefixedJsonFrameSession(options).push(Buffer.from([0, 0, 0, 5])),
      'OVERSIZED_FRAME'
    )
  })

  it('rejects empty, partial-prefix, and partial-payload frames at deterministic boundaries', () => {
    const options = { schema: z.unknown(), maximumPayloadBytes: 32, label: 'Test frame' } as const
    expectViolation(
      () => new LengthPrefixedJsonFrameSession(options).push(Buffer.from([0, 0, 0, 0])),
      'EMPTY_FRAME'
    )

    const prefixOnly = new LengthPrefixedJsonFrameSession(options)
    prefixOnly.push(Buffer.from([0, 0, 0]))
    expectViolation(() => prefixOnly.finish(), 'TRUNCATED_FRAME')

    const partialPayload = new LengthPrefixedJsonFrameSession(options)
    partialPayload.push(Buffer.from([0, 0, 0, 2, 0x7b]))
    expectViolation(() => partialPayload.finish(), 'TRUNCATED_FRAME')
  })

  it('rejects invalid UTF-8 and malformed JSON as distinct fatal violations', () => {
    const options = { schema: z.unknown(), maximumPayloadBytes: 32, label: 'Test frame' } as const
    expectViolation(
      () => decodeLengthPrefixedJsonFrame(rawFrame(Buffer.from([0xff])), options),
      'INVALID_UTF8'
    )
    expectViolation(
      () => decodeLengthPrefixedJsonFrame(rawFrame(Buffer.from('{', 'utf8')), options),
      'INVALID_JSON'
    )
  })

  it('rejects valid JSON that is not a strict capability envelope', () => {
    const unknownMethod = rawFrame(
      Buffer.from(JSON.stringify({ ...capabilityRequest, method: 'runtime.unknown.v1' }), 'utf8')
    )
    const extraField = rawFrame(
      Buffer.from(JSON.stringify({ ...capabilityRequest, unsigned_extra: true }), 'utf8')
    )
    expectViolation(() => decodeCapabilityRpcRequestFrame(unknownMethod), 'INVALID_ENVELOPE')
    expectViolation(() => decodeCapabilityRpcRequestFrame(extraField), 'INVALID_ENVELOPE')
    expectViolation(
      () => encodeCapabilityRpcRequestFrame({ ...capabilityRequest, unsigned_extra: true }),
      'INVALID_ENVELOPE'
    )
    expectViolation(
      () => encodeCapabilityRpcRequestFrame({ ...capabilityRequest, params: {} }),
      'INVALID_ENVELOPE'
    )

    const legacy = new LegacyCapabilityRpcRequestFrameSession()
    expect(
      legacy.push(rawFrame(Buffer.from(JSON.stringify({ ...capabilityRequest, params: {} }))))
    ).toEqual([{ ...capabilityRequest, params: {} }])
  })

  it('binds strict response frames to the originating request method and id', () => {
    const response = { v: 1, id: capabilityRequest.id, ok: true, result: null } as const
    const encoded = encodeCapabilityRpcResponseFrame(capabilityRequest, response)
    expect(decodeCapabilityRpcResponseFrame(capabilityRequest, encoded)).toEqual(response)

    expectViolation(
      () =>
        encodeCapabilityRpcResponseFrame(
          {
            v: 1,
            id: 'rpc_storage01',
            method: 'storage.query.v1',
            params: { sql: 'select 1' },
          },
          { v: 1, id: 'rpc_storage01', ok: true, result: null }
        ),
      'INVALID_ENVELOPE'
    )
    expectViolation(
      () =>
        new CapabilityRpcResponseFrameSession(capabilityRequest).push(
          rawFrame(Buffer.from(JSON.stringify({ ...response, id: 'rpc_mismatch01' })))
        ),
      'INVALID_ENVELOPE'
    )
  })

  it('never admits a plaintext secrets.get result through strict response framing', () => {
    const request = {
      v: 1,
      id: 'rpc_secret001',
      method: 'secrets.get.v1',
      params: { key: 'API_TOKEN' },
    } as const
    expectViolation(
      () =>
        encodeCapabilityRpcResponseFrame(request, {
          v: 1,
          id: request.id,
          ok: true,
          result: { value: 'plaintext-secret' },
        }),
      'INVALID_ENVELOPE'
    )
    const opaque = {
      v: 1,
      id: request.id,
      ok: true,
      result: {
        reference_version: 1,
        kind: 'secret_handle',
        handle_id: 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
        issued_for_rpc_id: request.id,
        tenant_id: '00000000-0000-4000-8000-000000000003',
        installation_id: '00000000-0000-4000-8000-000000000004',
        attempt_id: ATTEMPT_ID,
        permission_epoch: 3,
      },
    } as const
    expect(
      decodeCapabilityRpcResponseFrame(request, encodeCapabilityRpcResponseFrame(request, opaque))
    ).toEqual(opaque)
  })

  it('makes a session terminal after EOF or a fatal violation', () => {
    const complete = new CapabilityRpcRequestFrameSession()
    complete.push(encodeCapabilityRpcRequestFrame(capabilityRequest))
    complete.finish()
    expectViolation(() => complete.push(new Uint8Array()), 'SESSION_FINISHED')

    const failed = new CapabilityRpcRequestFrameSession()
    expectViolation(() => failed.push(Buffer.from([0, 0, 0, 0])), 'EMPTY_FRAME')
    expectViolation(() => failed.push(new Uint8Array()), 'SESSION_FINISHED')
  })
})

describe('exact LF/EOF JSON-line framing', () => {
  it('matches the checked-in result-line golden bytes', () => {
    const encoded = Buffer.from(encodePluginResultLine(pluginResult))
    expect(encoded).toEqual(readGoldenHex('plugin-result-v1-line.hex'))
    expect(encoded[encoded.byteLength - 1]).toBe(0x0a)
    expect(decodePluginResultLine(encoded)).toEqual(pluginResult)
  })

  it('accepts every fragmentation boundary but requires an explicit EOF finish', () => {
    const line = Buffer.from(encodePluginResultLine(pluginResult))
    for (let split = 0; split <= line.byteLength; split += 1) {
      const session = new PluginResultLineSession()
      expect(session.push(line.subarray(0, split)), `first push at byte ${split}`).toEqual([])
      expect(session.push(line.subarray(split)), `second push at byte ${split}`).toEqual([])
      expect(session.finish(), `finish at byte ${split}`).toEqual(pluginResult)
    }
  })

  it('rejects EOF without LF, CRLF, a second line, and delayed trailing bytes', () => {
    const line = Buffer.from(encodePluginResultLine(pluginResult))
    const missingLf = new PluginResultLineSession()
    missingLf.push(line.subarray(0, -1))
    expectViolation(() => missingLf.finish(), 'MISSING_LF_TERMINATOR')

    expectViolation(
      () =>
        new PluginResultLineSession().push(
          Buffer.concat([line.subarray(0, -1), Buffer.from('\r\n')])
        ),
      'CR_NOT_ALLOWED'
    )
    expectViolation(
      () => new PluginResultLineSession().push(Buffer.concat([line, line])),
      'TRAILING_BYTES'
    )

    const delayed = new PluginResultLineSession()
    expect(delayed.push(line)).toEqual([])
    expectViolation(() => delayed.push(Buffer.from('x')), 'TRAILING_BYTES')

    const delayedSecondLine = new PluginResultLineSession()
    expect(delayedSecondLine.push(line)).toEqual([])
    expectViolation(() => delayedSecondLine.push(line), 'TRAILING_BYTES')
  })

  it('enforces the exact UTF-8 payload cap independently of the LF byte', () => {
    const options = { schema: z.string(), maximumPayloadBytes: 4, label: 'Bounded line' } as const
    expect(Buffer.from(encodeLfTerminatedJson('ab', options))).toEqual(Buffer.from('"ab"\n'))
    expectViolation(() => encodeLfTerminatedJson('abc', options), 'OVERSIZED_FRAME')

    const oversized = new LfTerminatedJsonSession(options)
    expectViolation(() => oversized.push(Buffer.from('"abc"')), 'OVERSIZED_FRAME')
  })

  it('rejects fatal UTF-8, malformed JSON, and valid JSON with an invalid result envelope', () => {
    expectViolation(
      () => new PluginResultLineSession().push(Buffer.from([0xff, 0x0a])),
      'INVALID_UTF8'
    )
    expectViolation(() => new PluginResultLineSession().push(Buffer.from('{\n')), 'INVALID_JSON')
    expectViolation(
      () =>
        decodePluginResultLine(
          Buffer.from(`${JSON.stringify({ ...pluginResult, unsigned_extra: true })}\n`)
        ),
      'INVALID_ENVELOPE'
    )
  })
})
