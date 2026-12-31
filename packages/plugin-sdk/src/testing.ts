import { PassThrough } from 'node:stream'
import {
  CapabilityRpcRequestV1Schema,
  type CapabilityRpcRequestV1,
  type SecretReferenceResolutionContextV1,
} from '@sara/plugin-contracts'
import { CapabilityClient } from './capabilities'
import { CapabilityFrameDecoder, encodeCapabilityResponseFrame } from './framing'

export interface MemoryCapabilityHarness {
  readonly client: CapabilityClient
  readonly requests: readonly CapabilityRpcRequestV1[]
  close(): void
}

export const createMemoryCapabilityHarness = (
  respond: (request: CapabilityRpcRequestV1) => unknown | Promise<unknown>,
  options: {
    readonly maximumPending?: number
    readonly secretReferenceContext?: SecretReferenceResolutionContextV1
  } = {}
): MemoryCapabilityHarness => {
  const requestsToBroker = new PassThrough()
  const responsesToClient = new PassThrough()
  const requests: CapabilityRpcRequestV1[] = []
  let sequence = 0
  const client = new CapabilityClient({
    request: requestsToBroker,
    response: responsesToClient,
    idFactory: () => `rpc_memory_${String(++sequence).padStart(8, '0')}`,
    maximumPending: options.maximumPending,
    secretReferenceContext: options.secretReferenceContext,
  })

  void (async () => {
    const decoder = new CapabilityFrameDecoder()
    try {
      for await (const chunk of requestsToBroker) {
        for (const value of decoder.push(chunk)) {
          const request = CapabilityRpcRequestV1Schema.parse(value)
          requests.push(request)
          responsesToClient.write(encodeCapabilityResponseFrame(request, await respond(request)))
        }
      }
      decoder.finish()
      responsesToClient.end()
    } catch (error) {
      responsesToClient.destroy(error instanceof Error ? error : new Error('Memory broker failed.'))
    }
  })()

  return {
    client,
    requests,
    close: () => {
      requestsToBroker.end()
      responsesToClient.end()
      client.close()
    },
  }
}

export const invocationLine = (invocation: unknown): AsyncIterable<Uint8Array> =>
  (async function* () {
    yield Buffer.from(`${JSON.stringify(invocation)}\n`, 'utf8')
  })()
