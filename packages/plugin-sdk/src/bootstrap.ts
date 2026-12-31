import { createReadStream, createWriteStream } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import {
  MAX_INVOCATION_FRAME_BYTES,
  PLUGIN_CAPABILITY_REQUEST_FD,
  PLUGIN_CAPABILITY_RESPONSE_FD,
  PluginInvocationEnvelopeSchema,
  PluginResultEnvelopeSchema,
  serializedJsonBytes,
  type JsonValue,
  type PluginInvocationEnvelope,
  type PluginResultEnvelope,
} from '@sara/plugin-contracts'
import { CapabilityClient } from './capabilities'
import { PluginSdkError, toSafePluginError } from './errors'
import { PluginLogger } from './logging'
import type { PluginDefinition } from './registry'

export interface BootstrapIo {
  readonly stdin: AsyncIterable<Uint8Array>
  readonly stdout: { write(chunk: string): boolean }
  readonly capabilityRequest: Writable
  readonly capabilityResponse: Readable
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  readonly capabilityIdFactory?: () => string
  readonly signal?: AbortSignal
}

type TimerHandle = ReturnType<typeof setTimeout>

const readInvocationLine = async (source: AsyncIterable<Uint8Array>): Promise<unknown> => {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of source) {
    bytes += chunk.byteLength
    if (bytes > MAX_INVOCATION_FRAME_BYTES + 1) {
      throw new PluginSdkError(
        'PLUGIN_PAYLOAD_LIMIT_EXCEEDED',
        'Invocation exceeds the maximum byte size.'
      )
    }
    chunks.push(Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks)
  if (raw.byteLength < 2 || raw[raw.byteLength - 1] !== 0x0a) {
    throw new PluginSdkError(
      'PLUGIN_PROTOCOL_UNSUPPORTED',
      'Invocation must be exactly one newline-terminated JSON line.'
    )
  }
  const payload = raw.subarray(0, -1)
  if (payload.includes(0x0a) || payload.includes(0x0d)) {
    throw new PluginSdkError(
      'PLUGIN_PROTOCOL_UNSUPPORTED',
      'Invocation must be exactly one newline-terminated JSON line.'
    )
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
  } catch {
    throw new PluginSdkError('PLUGIN_PROTOCOL_UNSUPPORTED', 'Invocation is not valid UTF-8.')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'Invocation is not valid JSON.')
  }
}

const successResult = (
  invocation: PluginInvocationEnvelope,
  result: JsonValue
): PluginResultEnvelope => ({
  schema_version: 1,
  runtime_api_version: 1,
  dispatch_id: invocation.dispatch_id,
  attempt_id: invocation.attempt_id,
  ok: true,
  result,
})

const failureResult = (
  invocation: PluginInvocationEnvelope,
  error: unknown
): PluginResultEnvelope => ({
  schema_version: 1,
  runtime_api_version: 1,
  dispatch_id: invocation.dispatch_id,
  attempt_id: invocation.attempt_id,
  ok: false,
  error: toSafePluginError(error),
})

export const invokePlugin = async (
  plugin: PluginDefinition,
  invocation: PluginInvocationEnvelope,
  capabilities: CapabilityClient,
  options: {
    readonly now?: () => number
    readonly setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
    readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
    readonly signal?: AbortSignal
  } = {}
): Promise<PluginResultEnvelope> => {
  const now = options.now ?? Date.now
  const setTimer: (callback: () => void, delay: number) => TimerHandle =
    options.setTimer ?? ((callback, delay) => setTimeout(callback, delay))
  const clearTimer: (timer: TimerHandle) => void =
    options.clearTimer ?? ((timer) => clearTimeout(timer))
  const deadlineAt = Date.parse(invocation.deadline_at)
  const handler = plugin.handlers[invocation.handler_key]
  if (!handler) {
    return failureResult(
      invocation,
      new PluginSdkError('PLUGIN_HANDLER_MISSING', 'Requested plugin handler is not registered.')
    )
  }
  if (deadlineAt <= now()) {
    return failureResult(
      invocation,
      new PluginSdkError('PLUGIN_DISPATCH_TIMEOUT', 'Plugin invocation deadline elapsed.')
    )
  }
  if (options.signal?.aborted) {
    return failureResult(
      invocation,
      new PluginSdkError('PLUGIN_DISPATCH_CANCELLED', 'Plugin invocation was cancelled.')
    )
  }

  const controller = new AbortController()
  let terminalError = new PluginSdkError(
    'PLUGIN_DISPATCH_TIMEOUT',
    'Plugin invocation deadline elapsed.'
  )
  const abortResult = new Promise<PluginSdkError>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(terminalError), { once: true })
  })
  let timer: TimerHandle | undefined
  const scheduleDeadline = (): void => {
    const remaining = deadlineAt - now()
    if (remaining <= 0) {
      controller.abort()
      return
    }
    timer = setTimer(scheduleDeadline, Math.min(remaining, 2_147_483_647))
  }
  const onExternalAbort = (): void => {
    terminalError = new PluginSdkError(
      'PLUGIN_DISPATCH_CANCELLED',
      'Plugin invocation was cancelled.'
    )
    controller.abort()
  }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  scheduleDeadline()
  const logger = new PluginLogger(capabilities, controller.signal, deadlineAt)
  try {
    if (controller.signal.aborted) throw terminalError
    const outcome = await Promise.race([
      Promise.resolve(
        handler(invocation.input, {
          invocation,
          signal: controller.signal,
          capabilities,
          log: logger,
        })
      ).then((result) => ({ completed: true as const, result })),
      abortResult.then((error) => ({ completed: false as const, error })),
    ])
    if (!outcome.completed) throw outcome.error
    const { result } = outcome
    const parsedResult = PluginResultEnvelopeSchema.safeParse(successResult(invocation, result))
    if (!parsedResult.success) {
      const exceeded = parsedResult.error.issues.some(
        (issue) => issue.message === 'PLUGIN_RESULT_LIMIT_EXCEEDED'
      )
      throw new PluginSdkError(
        exceeded ? 'PLUGIN_RESULT_LIMIT_EXCEEDED' : 'PLUGIN_VALIDATION_FAILED',
        exceeded ? 'Plugin result exceeds the maximum byte size.' : 'Plugin result is invalid.'
      )
    }
    return parsedResult.data
  } catch (error) {
    return failureResult(invocation, error)
  } finally {
    if (timer !== undefined) clearTimer(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

export const runPluginBootstrap = async (
  plugin: PluginDefinition,
  io: BootstrapIo
): Promise<PluginResultEnvelope> => {
  const parsed = PluginInvocationEnvelopeSchema.parse(await readInvocationLine(io.stdin))
  const capabilities = new CapabilityClient({
    request: io.capabilityRequest,
    response: io.capabilityResponse,
    idFactory: io.capabilityIdFactory,
    secretReferenceContext: {
      tenant_id: parsed.launch_authorization.tenant_id,
      installation_id: parsed.launch_authorization.installation_id,
      attempt_id: parsed.attempt_id,
      permission_epoch: parsed.permission_snapshot.permission_epoch,
    },
  })
  const result = await invokePlugin(plugin, parsed, capabilities, io)
  const validated = PluginResultEnvelopeSchema.parse(result)
  if (serializedJsonBytes(validated) === Number.POSITIVE_INFINITY) {
    throw new PluginSdkError('PLUGIN_RESULT_LIMIT_EXCEEDED', 'Plugin result is not serializable.')
  }
  io.stdout.write(`${JSON.stringify(validated)}\n`)
  return validated
}

export const runPluginProcess = async (plugin: PluginDefinition): Promise<void> => {
  await runPluginBootstrap(plugin, {
    stdin: process.stdin,
    stdout: process.stdout,
    capabilityRequest: createWriteStream('', {
      fd: PLUGIN_CAPABILITY_REQUEST_FD,
      autoClose: false,
    }),
    capabilityResponse: createReadStream('', {
      fd: PLUGIN_CAPABILITY_RESPONSE_FD,
      autoClose: false,
    }),
  })
}
