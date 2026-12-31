import { CHAT_TURN_DATABASE_CONNECTIONS } from '../config/chatRuntimeLimits'
import { isWithheldPage, withheldPageText } from '../ai-employees/canonical/runtime/failureText'
import { UNKNOWN_CHAT_PATH } from '../ai-employees/canonical/tools/executor/chatPaths'
export const playgroundJavaScriptLimits = {
  sourceBytes: 64 * 1024,
  requestBytes: 64 * 1024,
  responseBytes: 4 * 1024 * 1024,
  bridgeBytes: 16 * 1024 * 1024,
  maxCalls: 300,
  maxConcurrentCalls: 8,
  wallMs: 30_000,
  engineCpuMs: 1000,
  engineMemoryBytes: 48 * 1024 * 1024,
  engineStackBytes: 512 * 1024,
  maxJobs: 10_000,
} as const

export const playgroundSdkConcurrentCalls = CHAT_TURN_DATABASE_CONNECTIONS

export type JavaScriptLimitReason =
  | 'source_byte_limit'
  | 'request_byte_limit'
  | 'response_byte_limit'
  | 'result_byte_limit'
  | 'exchange_byte_limit'
  | 'call_limit'
  | 'concurrent_call_limit'
  | 'promise_job_limit'
  | 'stack_limit'
  | 'cpu_time_limit'
  | 'memory_limit'
  | 'wall_time_limit'

export type JavaScriptReadBudget = {
  wall?: { startedAt: number; deadline: number }
  signal: AbortSignal
  maxResponseBytes: number
  reserveResponseBytes?: (bytes: number) => boolean
}

/** A bounded reader may supply a cursor that includes the first omitted item. */
export class JavaScriptReadLimitError extends Error {
  readonly nextCursor?: string

  constructor(nextCursor?: string) {
    super('The authorized read exceeded its response byte budget.')
    this.nextCursor = nextCursor
  }
}

export type JavaScriptWorkerRequest = {
  source: string
  bindings: string
  sdkTools?: readonly string[]
  chatWorkspaceReads?: boolean
  proof?: true
  limits: Omit<typeof playgroundJavaScriptLimits, 'maxConcurrentCalls'> & { maxConcurrentCalls: number }
}
export type JavaScriptWorkerMessage =
  | { type: 'call'; id: number; tool: string; args: string }
  | { type: 'limit'; reason: JavaScriptLimitReason; message: string }
  | { type: 'result'; value: string }
  /** `thrown` is set when the program itself failed, not the sandbox around it. */
  | { type: 'error'; message: string; thrown?: { name?: string; line?: number } }

/** Why a program ended without a result. `text` can carry what the program had read, so it needs the
 * same source check as a returned result before anybody reads it. The other fields never carry data. */
export type JavaScriptFailure = { text: string; name?: string; line?: number; missing?: string[] }

export type JavaScriptHostReply = { id: number; response: string }

export function boundedJavaScriptJson(value: unknown, maxBytes: number): string {
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) > maxBytes) {
    throw new Error('Value is not JSON within the JavaScript sandbox byte limit.')
  }
  return json
}

export function javaScriptToolError(error: unknown): { code: string; message: string } {
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'UNKNOWN_FIELD' ||
      error.code === 'UPSTREAM_RATE_LIMIT' ||
      error.code === 'UPSTREAM_TIMEOUT')
  ) {
    return { code: error.code, message: error.message.slice(0, 1500) }
  }
  if (error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED')
    return { code: error.message, message: 'The result was withheld. Coverage is unknown. Use authorized sibling results and report the gap. Do not repeat this read.' }
  if (error instanceof Error && isWithheldPage(error.message))
    return { code: error.message, message: withheldPageText(error.message) }
  if (error instanceof Error && error.message === 'SDK_WRITE_NOT_STARTED')
    return { code: error.message, message: 'No write was made. A read requested before this program did not succeed.' }
  if (error instanceof Error && error.message === 'SDK_INVALID_MAIL_ARGUMENTS')
    return { code: error.message, message: 'Use sara.mail.latest({from:"Alex",view:"original"}) or view:"headers" for dates. Do not combine headers with include_latest_body. Continue with the same selection and nextCursor.' }
  if (error instanceof Error && error.message === 'SDK_UNKNOWN_CHAT_PATH')
    return { code: error.message, message: UNKNOWN_CHAT_PATH }
  if (error instanceof Error && error.message === 'SDK_PROOF_ARGUMENTS_INVALID')
    return { code: error.message, message: ('correction' in error ? error.correction + ' ' : '') + 'Invalid SDK fields. Use sara.workspace_read({read: selector}) or {reads: [selector, ...]}. Continue each selector separately with its nextCursor. Check the operation schema for other functions.' }
  const field = error instanceof Error && /^SDK_COLLECTION_([A-Z]+)_INVALID$/.exec(error.message)?.[1]?.toLowerCase()
  if (field) return { code: (error as Error).message, message: `The read was not run: ${field} is not accepted here. In sara.data.query status "open" and assignee "me" go with entity task, status "active" with initiative, query replaces a filter on text, and limit is 1 to 100 without page.` }
  if (error instanceof Error && error.message === 'SDK_INVALID_CONTINUATION')
    return { code: error.message, message: 'The continuation was not run. Repeat the original selectors with a nextCursor issued by this operation in the current turn. If no page is open, start the read again without nextCursor.' }
  return { code: 'TOOL_CALL_FAILED', message: 'The authorized read failed.' }
}
