import releaseSync from '@jitl/quickjs-wasmfile-release-sync'
import { parentPort, workerData } from 'node:worker_threads'
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core'

import type {
  JavaScriptHostReply,
  JavaScriptLimitReason,
  JavaScriptWorkerMessage,
  JavaScriptWorkerRequest,
} from './javascriptContract'

// Split guest batches before dispatch. Each leaf retains the normal RPC call,
// byte reservation, read slot, authorization, coverage and continuation checks.
const setupProgram = (maxConcurrentCalls: number, chatWorkspaceReads: boolean) => `
  ((program, dispatch, bindings, sdkTools) => {
    const parse = JSON.parse;
    const stringify = JSON.stringify;
    const GuestError = Error;
    const call = async (tool, args = {}, site) => {
      const result = parse(await dispatch(tool, stringify(args)));
      if (!result.error) return result.value;
      const error = new GuestError(result.error.message);
      error.code = result.error.code;
      // A rejection arrives after the await. The line is the one that asked.
      if (site) error.stack = site;
      throw error;
    };
    const { state, judgment } = parse(bindings);
    let active = 0;
    const waiting = [];
    const sdkCall = async (tool, args, site) => {
      if (active >= ${maxConcurrentCalls}) await new Promise(resolve => waiting.push(resolve));
      else active++;
      try { return await call(tool, args, site); }
      finally { if (waiting.length) waiting.shift()(); else active--; }
    };
    const sara = Object.create(null);
    for (const name of parse(sdkTools)) {
      const parts = name.split('.');
      let parent = sara;
      for (const part of parts.slice(0, -1)) parent = parent[part] ||= Object.create(null);
      parent[parts[parts.length - 1]] = (args = {}, options = {}) => {
        if (${chatWorkspaceReads} && name === 'workspace_read' && args && typeof args === 'object') {
          const many = Array.isArray(args.reads) && Object.keys(args).length === 1;
          const entries = many ? args.reads : [args.read && Object.keys(args).length === 1 ? args.read : args];
          const reads = entries.flatMap(read => {
            if (read?.domain !== 'knowledge' || read.read_mode !== 'detail' || 'record_ref' in read ||
                !Array.isArray(read.record_refs) || !read.record_refs.length || 'nextCursor' in read) return [read];
            const {record_refs, ...selection} = read;
            return record_refs.map(record_ref => ({...selection, record_ref}));
          });
          if (reads.length !== entries.length || reads.some((read, i) => read !== entries[i]))
            args = {reads};
        }
        if (${chatWorkspaceReads} && name === 'workspace_read' && args && Array.isArray(args.reads) &&
            args.reads.length > 1 && Object.keys(args).length === 1 && Object.hasOwn(args, 'reads')) {
          return Promise.all(Array.from(args.reads, read => sdkCall(name, {read}).then(
            value => ({status: 'fulfilled', value}),
            error => ({status: 'rejected', reason: {code: error.code, message: error.message}})
          )));
        }
        return sdkCall(name, name === 'table.open' ? { assetRef: args } : name === 'table.rows' ? { ...options, tableId: args } : args, new GuestError().stack);
      };
    }
    return program(call, state, judgment, sara);
  })
`

class SandboxLimit extends Error {
  readonly reason: JavaScriptLimitReason

  constructor(reason: JavaScriptLimitReason, message: string) {
    super(message)
    this.reason = reason
  }
}

type Thrown = { name?: string; line?: number }
/** What ended the program, with the kind and the line of its own error. The host decides who may read the text. */
class ProgramError extends Error {
  readonly thrown: Thrown

  constructor(message: string, thrown: Thrown) {
    super(message)
    this.thrown = thrown
  }
}

// The engine puts the parameter list, the brace and "use strict" before the first line of the program.
const linesBefore = 3
/** Name and stack belong to the program, which can write anything into them. Only a kind and a line come out. */
function thrownBy(source: string, name: unknown, stack: unknown): Thrown {
  const lines = source.split('\n').length
  // JSON.parse adds a bare frame that counts the lines of its text. Only a program that does not compile has no other.
  const found = (frame: RegExp) => typeof stack !== 'string' ? undefined : [...stack.matchAll(frame)]
    .map(match => Number(match[1]) - linesBefore).find(number => number >= 1 && number <= lines)
  const line = found(/^ *at \S+ \(<input>:(\d{1,6}):\d+\)$/gm) ?? found(/^ *at <input>:(\d{1,6}):\d+$/gm)
  return { ...(typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? { name } : {}), ...(line ? { line } : {}) }
}

// QuickJS's consume() disposes only when the callback returns successfully.
function useHandle<T>(handle: QuickJSHandle, read: (handle: QuickJSHandle) => T): T {
  try {
    return read(handle)
  } finally {
    handle.dispose()
  }
}

async function run() {
  const port = parentPort
  if (!port) throw new Error('The sandbox needs a private worker channel.')
  const send = (message: JavaScriptWorkerMessage) => port.postMessage(message)
  const input = workerData as JavaScriptWorkerRequest
  const { limits } = input
  const module = await newQuickJSWASMModuleFromVariant(releaseSync)
  const runtime = module.newRuntime()
  runtime.setMemoryLimit(limits.engineMemoryBytes)
  runtime.setMaxStackSize(limits.engineStackBytes)

  const pending = new Map<number, QuickJSDeferredPromise>()
  const context = runtime.newContext()
  let programResult: QuickJSHandle | undefined
  let stringifyResult: QuickJSHandle | undefined
  let bridgeLimit: SandboxLimit | undefined
  let finished = false
  let nextCall = 0
  let remainingJobs: number = limits.maxJobs
  let remainingEngineTime: number = limits.engineCpuMs
  let interruptAt = Infinity
  runtime.setInterruptHandler(() => performance.now() >= interruptAt)

  function engineLimit() {
    return new SandboxLimit('cpu_time_limit', 'JavaScript engine time limit exceeded.')
  }

  function withinEngineTime<T>(callback: () => T): T {
    const start = performance.now()
    if (remainingEngineTime <= 0) throw engineLimit()
    interruptAt = start + remainingEngineTime
    try {
      return callback()
    } finally {
      remainingEngineTime -= performance.now() - start
      interruptAt = Infinity
    }
  }

  function finish(message: JavaScriptWorkerMessage & { type: 'error' | 'result' | 'limit' }) {
    if (finished) return
    finished = true
    try {
      for (const promise of pending.values()) promise.dispose()
      programResult?.dispose()
      stringifyResult?.dispose()
      context.dispose()
      runtime.dispose()
      send(message)
    } catch {
      // Teardown failure must not replace a limit that already stopped the program.
      send(message.type === 'limit' ? message : { type: 'error', message: 'The JavaScript sandbox could not close safely.' })
    } finally {
      port?.close()
    }
  }

  function fail(error: unknown) {
    const message = error instanceof Error ? error.message : 'JavaScript execution failed.'
    if (error instanceof SandboxLimit) {
      finish({ type: 'limit', reason: error.reason, message })
      return
    }
    if (input.sdkTools) {
      const reason = /out of memory/i.test(message) ? 'memory_limit'
        : /stack overflow/i.test(message) ? 'stack_limit' : undefined
      if (reason) {
        finish({ type: 'limit', reason, message })
        return
      }
    }
    // A program that does not compile fails before it runs. The engine keeps its error as the cause.
    const cause = error instanceof Error && error.cause && typeof error.cause === 'object' ? error.cause as Record<string, unknown> : undefined
    const thrown = error instanceof ProgramError ? error.thrown : cause ? thrownBy(input.source, cause.name, cause.stack) : undefined
    finish({ type: 'error', message: message.length > 1500 ? message.slice(0, 1500) + ' … (cut)' : message, ...(thrown ? { thrown } : {}) })
  }

  function advance() {
    while (programResult) {
      const result = context.getPromiseState(programResult)
      if (result.type === 'rejected') {
        const [message, name, stack] = useHandle(result.error, (error) =>
          withinEngineTime(() => {
            if (context.typeof(error) === 'string') return [context.getString(error)]
            return ['message', 'name', 'stack'].map(key => useHandle(context.getProp(error, key), (value) =>
              context.typeof(value) === 'string' ? context.getString(value) : undefined))
          })
        )
        if (remainingEngineTime <= 0) throw engineLimit()
        throw new ProgramError(message || 'JavaScript execution failed.', thrownBy(input.source, name, stack))
      }
      if (result.type === 'fulfilled') {
        const resultLimit = new SandboxLimit('result_byte_limit', 'JavaScript result is too large.')
        const json = useHandle(result.value, (value) => {
          if (result.notAPromise) programResult = undefined
          const stringify = stringifyResult
          if (!stringify) throw new Error('JavaScript result serializer is unavailable.')
          // Serializing inside the async frame awaiting a large value can leave QuickJS
          // objects alive at runtime teardown. Capture the intrinsic before the guest starts.
          const serialized = context.unwrapResult(
            withinEngineTime(() => context.callFunction(stringify, context.undefined, value))
          )
          return useHandle(serialized, (encoded) => {
            if (input.proof && remainingEngineTime <= 0) throw engineLimit()
            if (context.typeof(encoded) !== 'string') throw new Error('The program must return JSON.')
            // A string with too many UTF-16 code units cannot fit the UTF-8 byte budget.
            const length = useHandle(context.getProp(encoded, 'length'), handle => context.getNumber(handle))
            if (length > limits.responseBytes) throw resultLimit
            return context.getString(encoded)
          })
        })
        if (Buffer.byteLength(json) > limits.responseBytes) throw resultLimit
        return finish({ type: 'result', value: json })
      }
      if (!runtime.hasPendingJob()) {
        if (pending.size === 0) throw new Error('The program is awaiting an unsettled promise.')
        return
      }
      if (remainingJobs <= 0)
        throw new SandboxLimit('promise_job_limit', 'The JavaScript promise job limit was exceeded.')
      const limit = Math.min(remainingJobs, 128)
      const executed = withinEngineTime(() => runtime.executePendingJobs(limit))
      if (executed.error) {
        executed.error.dispose()
        if (remainingEngineTime <= 0) throw engineLimit()
        throw new Error('JavaScript promise execution failed.')
      }
      remainingJobs -= executed.value
    }
  }

  try {
    stringifyResult = context.unwrapResult(withinEngineTime(() => context.evalCode('JSON.stringify')))
    // Compiling the body separately prevents guest source from altering the trusted bridge wrapper.
    const ctor = context.unwrapResult(
      withinEngineTime(() => context.evalCode('(async function () {}).constructor'))
    )
    const invoke = context.unwrapResult(withinEngineTime(() => context.evalCode(setupProgram(limits.maxConcurrentCalls, input.chatWorkspaceReads === true), 'bridge')))
    // Reach this fallback only when the submitted body has no explicit return on its path.
    const body = `"use strict";\n${input.source}\n
      if (typeof run === 'function') return run(call, state, judgment, sara);
      if (typeof main === 'function') return main(call, state, judgment, sara);
    `
    const values = ['call', 'state', 'judgment', 'sara', body].map((value) => context.newString(value))
    try {
      const program = context.unwrapResult(
        withinEngineTime(() => context.callFunction(ctor, context.undefined, ...values))
      )
      const bridge = context.newFunction('saraRead', (toolValue, argsValue) => {
        function limit(reason: JavaScriptLimitReason, message: string) {
          bridgeLimit = new SandboxLimit(reason, message)
          send({ type: 'limit', reason, message })
          return { error: context.newError(message) }
        }
        if (bridgeLimit) return { error: context.newError(bridgeLimit.message) }
        if (input.sdkTools && nextCall >= limits.maxCalls) {
          return limit('call_limit', 'JavaScript call limit exceeded.')
        }
        if (input.proof && pending.size >= limits.maxConcurrentCalls) {
          return limit('concurrent_call_limit', 'JavaScript concurrent call limit exceeded.')
        }
        if (
          context.typeof(toolValue) !== 'string' ||
          context.typeof(argsValue) !== 'string' ||
          nextCall >= limits.maxCalls ||
          pending.size >= limits.maxConcurrentCalls
        ) {
          return { error: context.newError('Invalid or excessive JavaScript host calls.') }
        }
        const tool = context.getString(toolValue)
        const args = context.getString(argsValue)
        if (Buffer.byteLength(tool) > 180 || Buffer.byteLength(args) > limits.requestBytes) {
          if (input.sdkTools) return limit('request_byte_limit', 'JavaScript host arguments exceed the size limit.')
          return { error: context.newError('JavaScript host arguments exceed the size limit.') }
        }
        const id = ++nextCall
        const deferred = context.newPromise()
        pending.set(id, deferred)
        send({ type: 'call', id, tool, args })
        return deferred.handle
      })
      const bindings = context.newString(input.bindings)
      const sdkTools = context.newString(JSON.stringify(input.sdkTools ?? []))
      try {
        programResult = context.unwrapResult(
          withinEngineTime(() =>
            context.callFunction(invoke, context.undefined, program, bridge, bindings, sdkTools)
          )
        )
      } finally {
        bindings.dispose()
        sdkTools.dispose()
        bridge.dispose()
        program.dispose()
      }
    } finally {
      for (const handle of values) handle.dispose()
      invoke.dispose()
      ctor.dispose()
    }

    port.on('message', ({ id, response }: JavaScriptHostReply) => {
      const deferred = pending.get(id)
      if (finished || !deferred) return
      pending.delete(id)
      try {
        try {
          useHandle(context.newString(response), (value) => withinEngineTime(() => deferred.resolve(value)))
        } finally {
          deferred.dispose()
        }
        advance()
      } catch (error) {
        fail(error)
      }
    })
    advance()
  } catch (error) {
    fail(error)
  }
}

void run().catch(() => {
  parentPort?.postMessage({ type: 'error', message: 'The JavaScript sandbox could not start.' })
  parentPort?.close()
})
