import { existsSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import {
  boundedJavaScriptJson,
  JavaScriptReadLimitError,
  javaScriptToolError,
  playgroundJavaScriptLimits as limits,
  playgroundSdkConcurrentCalls,
  type JavaScriptFailure,
  type JavaScriptHostReply,
  type JavaScriptLimitReason,
  type JavaScriptReadBudget,
  type JavaScriptWorkerMessage,
  type JavaScriptWorkerRequest,
} from './javascriptContract'

type ReadHost = {
  tools: readonly string[]
  call: (tool: string, args: unknown, signal: AbortSignal, budget?: JavaScriptReadBudget) => unknown
  prepareReadArguments?: (tool: string, args: unknown) => unknown
  sdk?: boolean
  proof?: true
  boundReadResponses?: true
  mutationTools?: readonly string[]
  /** Work that must finish before the program's writes. Its duration is not program time. */
  predecessorsSettled?: Promise<unknown>
}

type ReadReceipt = {
  call: number
  operation: string
  complete: boolean
  nextCursor: unknown
  scope?: Record<string, unknown>
}

/** QuickJS executes in a disposable worker. Only bounded JSON from named tenant reads crosses it. */
export async function executePlaygroundJavaScript(
  source: string,
  host: ReadHost,
  bindings: { state?: unknown; judgment?: unknown } = {},
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted()
  const sourceBytes = Buffer.byteLength(source)
  if ((host.proof || host.boundReadResponses) && sourceBytes > limits.sourceBytes)
    return { incomplete: true, reasons: ['source_byte_limit'], reads: [] }
  if (!source.trim() || sourceBytes > limits.sourceBytes) {
    throw new Error('Invalid source size for the JavaScript sandbox.')
  }

  const payload: JavaScriptWorkerRequest = {
    source,
    bindings: boundedJavaScriptJson(bindings, limits.responseBytes),
    ...(host.sdk ? { sdkTools: host.tools } : {}),
    chatWorkspaceReads: host.boundReadResponses && host.tools.includes('workspace_read'),
    proof: host.proof,
    limits: host.sdk ? { ...limits, maxConcurrentCalls: playgroundSdkConcurrentCalls } : limits,
  }
  const sourceEntry = path.join(__dirname, 'javascript.worker.ts')
  const isSource = existsSync(sourceEntry)
  // tsup emits the sandbox at dist/ for both dist/index.js and dist/workers/cli.js.
  const bundleDir = path.basename(__dirname) === 'workers' ? path.dirname(__dirname) : __dirname
  const entry = isSource ? sourceEntry : path.join(bundleDir, 'playground-js-worker.js')
  let deadline = performance.now() + limits.wallMs
  let waiting = Boolean(host.predecessorsSettled)
  const worker = new Worker(entry, {
    env: {},
    // Demo's Node directly strips this entry's types without loading the full tsx toolchain.
    execArgv: isSource && !process.features.typescript ? ['--import', 'tsx'] : [],
    workerData: payload,
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
  })

  const operations = new Set(host.tools)
  const seen = new Set<number>()
  const pending = new Set<Promise<void>>()
  const abort = new AbortController()
  let exchanged = Buffer.byteLength(payload.bindings)
  let sdkResponseBytes = 0
  let reservedResponseBytes = 0
  const reads: ReadReceipt[] = []
  // Fixed host guidance, also for a rejection the program caught. A guest exception never enters here:
  // it leaves as `failure`, which the chat shows only after its source check.
  const readHints = new Set<string>()
  const followedCursors = new Set<string>()
  const readScopes = new Map<number, string>()
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined

  let onAbort: (() => void) | undefined
  try {
    return await new Promise<unknown>((resolve, reject) => {
      function incomplete(reason: string) {
        finish(null, { incomplete: true, reasons: [reason], reads })
        abort.abort(new Error(reason))
      }

      function stopAtLimit(reason: JavaScriptLimitReason, message: string) {
        if (host.sdk) incomplete(reason)
        else finish(new Error(message))
      }

      function finish(error: Error | null, result?: unknown) {
        if (finished) return
        finished = true
        if (error) reject(error)
        else resolve(result)
      }

      onAbort = () => {
        abort.abort(signal?.reason)
        const error = new Error('The JavaScript execution was aborted.')
        error.name = 'AbortError'
        finish(error)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }

      function failureOf({ message: text, thrown }: JavaScriptWorkerMessage & { type: 'error' }): JavaScriptFailure {
        // The engine only says "not a function". Its source names the method SARA expected.
        const missing = thrown?.name === 'TypeError' && /not a function/.test(text)
          ? [...new Set([...source.matchAll(/\bsara\.([\w.]+)\s*\(/g)].map(call => call[1]!))].filter(name => !host.tools.includes(name)) : []
        return { text, ...thrown, ...(missing.length ? { missing } : {}) }
      }

      async function complete(message: JavaScriptWorkerMessage & { type: 'error' | 'result' }) {
        if (message.type === 'error' && host.boundReadResponses) {
          finish(null, { incomplete: true, reasons: ['code_run_failed'], reads,
            ...(readHints.size && { readHints: [...readHints] }), failure: failureOf(message) })
          abort.abort(new Error('code_run_failed'))
          return
        }
        const unawaited = pending.size > 0
        if (unawaited) await Promise.allSettled(pending)
        if (finished) return
        if (message.type === 'error') {
          if (host.sdk && /limit|too large|out of memory|interrupted/i.test(message.message)) {
            incomplete(/engine time|interrupted/i.test(message.message) ? 'cpu_time_limit'
              : /memory/i.test(message.message) ? 'memory_limit' : 'sandbox_limit')
          } else {
            const error = new Error(message.message)
            if (host.sdk) Object.assign(error, { code: 'SANDBOX_EXECUTION_ERROR' })
            finish(error)
          }
          return
        }
        if (unawaited) {
          if (host.sdk) incomplete('unawaited_read')
          else finish(new Error('The program returned while a host read was still in progress.'))
          return
        }
        try {
          const bytes = Buffer.byteLength(message.value)
          if (bytes > limits.responseBytes || (host.sdk && sdkResponseBytes + bytes > limits.responseBytes)) {
            stopAtLimit('result_byte_limit', 'JavaScript result is too large.')
            return
          }
          if (exchanged + bytes > limits.bridgeBytes) {
            stopAtLimit('exchange_byte_limit', 'JavaScript sandbox exceeded its total JSON exchange limit.')
            return
          }
          const result: unknown = JSON.parse(message.value)
          if (host.sdk) {
            const open = reads.some(read => !read.complete && (typeof read.nextCursor !== 'string' || !followedCursors.has(JSON.stringify([read.operation, readScopes.get(read.call), read.nextCursor]))))
            finish(null, { result, incomplete: open, ...(open ? { reasons: ['incomplete_read'] } : {}), reads,
              ...(readHints.size && { readHints: [...readHints] }) })
          } else finish(null, result)
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Invalid JavaScript result.'))
        }
      }

      async function call(message: JavaScriptWorkerMessage & { type: 'call' }, budget?: JavaScriptReadBudget) {
        if (!operations.has(message.tool)) {
          if (host.sdk) reads.push({ call: message.id, operation: message.tool, complete: false, nextCursor: null })
          return {
            reply: { error: { code: 'TOOL_UNAVAILABLE', message: 'Tool is unavailable in this run.' } },
          }
        }
        try {
          const rawArgs: unknown = JSON.parse(message.args)
          const args = host.prepareReadArguments ? host.prepareReadArguments(message.tool, rawArgs) : rawArgs
          const argObject = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
          const { cursor: directCursor, nextCursor, ...scope } = argObject
          const page = scope.page && typeof scope.page === 'object' && !Array.isArray(scope.page)
            ? scope.page as Record<string, unknown> : null
          const tableFrom = message.tool === 'table.rows' ? scope.from : undefined
          if (message.tool === 'table.rows') delete scope.from
          const cursor = directCursor ?? nextCursor ?? page?.cursor ?? (tableFrom == null ? undefined : String(tableFrom))
          if (page && 'cursor' in page) {
            const { cursor: _cursor, ...pageScope } = page
            scope.page = pageScope
          }
          const scopeKey = JSON.stringify(scope)
          const read: ReadReceipt = { call: message.id, operation: message.tool, complete: false, nextCursor: cursor ?? null }
          if (host.boundReadResponses && ['data.query', 'tasks.list', 'projects.list'].includes(message.tool)) {
            const entity = message.tool === 'tasks.list' ? 'task' : message.tool === 'projects.list' ? 'initiative' : scope.entity
            if (entity === 'task' || entity === 'initiative') {
              const { filter, status, assignee, query, fields, select } = scope
              read.scope = { entity, filter, status, assignee, query, fields, select }
            }
          }
          if (host.sdk && !host.mutationTools?.includes(message.tool)) {
            readScopes.set(message.id, scopeKey)
            reads.push(read)
          }
          try {
            const value = await host.call(message.tool, args, abort.signal, budget)
            return { reply: { value }, read, cursor, scopeKey }
          } catch (error) {
            if (error instanceof JavaScriptReadLimitError && budget) {
              return { limit: error, read }
            }
            const safe = javaScriptToolError(error)
            if (/^SDK_(?:INVALID_MAIL_ARGUMENTS|UNKNOWN_CHAT_PATH|PROOF_ARGUMENTS_INVALID|INVALID_CONTINUATION|COLLECTION_[A-Z]+_INVALID)$/.test(safe.code))
              readHints.add(safe.message)
            return { reply: { error: safe } }
          }
        } catch (error) {
          return { reply: { error: javaScriptToolError(error) } }
        }
      }

      let receivedOutcome = false
      worker.on('message', (message: JavaScriptWorkerMessage) => {
        if (finished || receivedOutcome) return
        if (message.type === 'limit') {
          stopAtLimit(message.reason, message.message)
          return
        }
        if (message.type === 'error' || message.type === 'result') {
          receivedOutcome = true
          void complete(message)
          return
        }
        const requestBytes = typeof message.args === 'string' ? Buffer.byteLength(message.args) : Infinity
        if (
          message.type !== 'call' ||
          !Number.isSafeInteger(message.id) ||
          seen.has(message.id) ||
          seen.size >= limits.maxCalls ||
          pending.size >= payload.limits.maxConcurrentCalls ||
          requestBytes > limits.requestBytes
        ) {
          if (host.sdk) incomplete('call_or_request_limit')
          else finish(new Error('JavaScript sandbox exceeded its read RPC limits.'))
          return
        }
        if (exchanged + reservedResponseBytes + requestBytes > limits.bridgeBytes) {
          stopAtLimit('exchange_byte_limit', 'JavaScript sandbox exceeded its total JSON exchange limit.')
          return
        }
        exchanged += requestBytes
        seen.add(message.id)

        const exchangeRemaining = limits.bridgeBytes - exchanged - reservedResponseBytes
        const responseRemaining = limits.responseBytes - sdkResponseBytes - reservedResponseBytes
        const readLimit = exchangeRemaining < responseRemaining ? 'exchange_byte_limit' : 'response_byte_limit'
        const maxResponseBytes = Math.min(exchangeRemaining, responseRemaining)
        const readBudgetEnabled = host.proof || host.boundReadResponses
        const expired = readBudgetEnabled && !waiting && performance.now() >= deadline
        // While predecessors run, a read gets a full wall from its own start.
        const wallDeadline = waiting ? performance.now() + limits.wallMs : deadline
        if (expired || (readBudgetEnabled && maxResponseBytes <= 0)) {
          incomplete(expired ? 'wall_time_limit' : readLimit)
          return
        }
        let reservation = 0
        const available = () => Math.min(limits.bridgeBytes - exchanged, limits.responseBytes - sdkResponseBytes) -
          reservedResponseBytes + reservation
        const releaseReservation = () => {
          reservedResponseBytes -= reservation
          reservation = 0
        }
        // A Broker page can commit its cursor only after its response has room on the bridge.
        // Concurrent calls share the existing budget, including replies awaiting delivery.
        const budget: JavaScriptReadBudget | undefined = host.boundReadResponses ? {
          signal: abort.signal,
          wall: { startedAt: wallDeadline - limits.wallMs, deadline: wallDeadline },
          get maxResponseBytes() { return available() },
          reserveResponseBytes(bytes) {
            if (abort.signal.aborted || bytes > available()) return false
            reservedResponseBytes += bytes - reservation
            reservation = bytes
            return true
          },
        } : host.proof ? { signal: abort.signal, maxResponseBytes } : undefined

        const operation: Promise<void> = call(message, budget)
          .then((outcome) => {
            releaseReservation()
            if (finished || receivedOutcome) return
            if (outcome.limit) {
              outcome.read.nextCursor = outcome.limit.nextCursor ?? outcome.read.nextCursor
              incomplete(readLimit)
              return
            }
            const response = host.boundReadResponses ? JSON.stringify(outcome.reply)
              : boundedJavaScriptJson(outcome.reply, limits.responseBytes)
            if (response === undefined) throw new Error('JavaScript host reply was not JSON.')
            const responseBytes = Buffer.byteLength(response)
            if (responseBytes > limits.responseBytes ||
                (host.sdk && sdkResponseBytes + reservedResponseBytes + responseBytes > limits.responseBytes)) {
              stopAtLimit('response_byte_limit', 'JavaScript host response exceeded its byte limit.')
              return
            }
            if (exchanged + reservedResponseBytes + responseBytes > limits.bridgeBytes) {
              stopAtLimit('exchange_byte_limit', 'JavaScript sandbox exceeded its total JSON exchange limit.')
              return
            }
            exchanged += responseBytes
            if (host.sdk) sdkResponseBytes += responseBytes
            const reply: JavaScriptHostReply = { id: message.id, response }
            worker.postMessage(reply)
            const read = outcome.read
            if (host.sdk && read && outcome.reply && 'value' in outcome.reply) {
              const value = outcome.reply.value
              if (value && typeof value === 'object' && !Array.isArray(value)) {
                const envelope = value as Record<string, unknown>
                read.complete = envelope.complete === true || envelope.completeness === 'complete'
                const next = envelope.next && typeof envelope.next === 'object' && !Array.isArray(envelope.next)
                  ? (envelope.next as Record<string, unknown>).cursor : null
                read.nextCursor = envelope.nextCursor ?? next ?? null
                if (typeof outcome.cursor === 'string' && !('error_code' in envelope))
                  followedCursors.add(JSON.stringify([message.tool, outcome.scopeKey, outcome.cursor]))
              }
            }
          })
          .catch((error: unknown) => {
            if (finished) return
            if (host.boundReadResponses) incomplete('code_run_failed')
            else if (host.sdk) incomplete('response_byte_limit')
            else finish(error instanceof Error ? error : new Error('JavaScript host exchange failed.'))
          })
          .finally(() => {
            releaseReservation()
            pending.delete(operation)
          })
        pending.add(operation)
      })
      worker.once('error', (error) => {
        const code =
          error instanceof Error && 'code' in error && typeof error.code === 'string'
            ? error.code.match(/^ERR_[A-Z0-9_]+$/)?.[0]
            : undefined
        const suffix = code ? ` (${code})` : ''
        if (host.sdk && code === 'ERR_WORKER_OUT_OF_MEMORY') incomplete('memory_limit')
        else if (host.boundReadResponses) incomplete('code_run_failed')
        else finish(new Error(`The JavaScript worker could not run${suffix}.`))
      })
      worker.once('exit', () => {
        if (receivedOutcome) return
        if (host.boundReadResponses) incomplete('code_run_failed')
        else finish(new Error('The JavaScript worker exited without an answer.'))
      })
      const armWallTimer = () => {
        timer = setTimeout(
          () => host.sdk ? incomplete('wall_time_limit') : finish(new Error('The JavaScript sandbox reached its time limit.')),
          Math.max(0, deadline - performance.now())
        )
      }
      if (host.predecessorsSettled) {
        const restart = () => {
          if (finished) return
          waiting = false
          deadline = performance.now() + limits.wallMs
          armWallTimer()
        }
        void host.predecessorsSettled.then(restart, restart)
      } else armWallTimer()
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    abort.abort()
    await worker.terminate()
  }
}
