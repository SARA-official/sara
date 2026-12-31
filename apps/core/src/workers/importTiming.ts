import { tracingChannel } from 'node:diagnostics_channel'
import { Module } from 'node:module'
import { extname, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'

type LoadFile = (this: NodeJS.Module, filename: string) => void

interface LoadFrame {
  caller: LoadFrame | undefined
  parent: string | undefined
  filename?: string
  startedAt: number
  childrenMs: number
}

interface ModuleTiming {
  frame: LoadFrame
  filename: string
  selfMs: number
  inclusiveMs: number
}

interface ImportCapture {
  hookInstalledMs: number
  modules: ModuleTiming[]
}

function beginCapture(): () => ImportCapture {
  // Observe require boundaries without replacing Node's request resolver or _load.
  const requires = tracingChannel<{ parentFilename?: string }>('module.require')
  const prototype = Module.prototype as NodeJS.Module & { load: LoadFile }
  const loadFile = prototype.load
  if (typeof loadFile !== 'function') throw new Error('CommonJS file timing unavailable')

  const modules: ModuleTiming[] = []
  let active: LoadFrame | undefined
  let captureFailed = false

  function record(frame: LoadFrame, endedAt: number): void {
    const inclusiveMs = endedAt - frame.startedAt
    if (frame.caller) {
      frame.caller.childrenMs += frame.filename ? inclusiveMs : frame.childrenMs
    }
    if (frame.filename) {
      modules.push({
        frame,
        filename: frame.filename,
        selfMs: inclusiveMs - frame.childrenMs,
        inclusiveMs,
      })
    }
  }

  const observer = {
    start({ parentFilename }: { parentFilename?: string }) {
      active = {
        caller: active,
        parent: parentFilename,
        startedAt: performance.now(),
        childrenMs: 0,
      }
    },
    end() {
      const frame = active
      if (!frame) {
        captureFailed = true
        return
      }
      active = frame.caller
      try {
        record(frame, performance.now())
      } catch {
        captureFailed = true
      }
    },
  }

  const timedLoadFile: LoadFile = function (filename) {
    // Node supplies the resolved filename only when it actually loads a file. Cached
    // requires and builtins stay in the importing file's self time.
    if (active && !active.filename) active.filename = filename
    return loadFile.call(this, filename)
  }

  function restoreLoader(): void {
    requires.unsubscribe(observer)
    if (prototype.load === timedLoadFile) prototype.load = loadFile
  }

  let hookInstalledMs: number
  try {
    hookInstalledMs = Math.round(process.uptime() * 1000)
    requires.subscribe(observer)
    prototype.load = timedLoadFile
    if (prototype.load !== timedLoadFile) {
      throw new Error('CommonJS loader hooks could not be installed')
    }
  } catch (error) {
    restoreLoader()
    throw error
  }

  return () => {
    restoreLoader()
    const endedAt = performance.now()
    if (captureFailed) throw new Error('CommonJS import timing capture failed')

    // index.ts stops the capture during evaluation, before its own require returns.
    for (let frame = active; frame; frame = frame.caller) record(frame, endedAt)
    if (!modules.length) throw new Error('No CommonJS file loads observed')
    return { hookInstalledMs, modules }
  }
}

const rootPrefix = resolve(__dirname, '../../../..') + sep
const nodeModules = `${sep}node_modules${sep}`

function displayPath(filename: string): string {
  if (filename.startsWith(rootPrefix)) return filename.slice(rootPrefix.length)
  const dependencyStart = filename.indexOf(nodeModules)
  return dependencyStart === -1 ? filename : filename.slice(dependencyStart + 1)
}

function packageRoot(filename: string): string | undefined {
  const dependencyStart = filename.lastIndexOf(nodeModules)
  if (dependencyStart === -1) return
  const nameStart = dependencyStart + nodeModules.length
  let nameEnd = filename.indexOf(sep, nameStart)
  if (filename[nameStart] === '@') nameEnd = filename.indexOf(sep, nameEnd + 1)
  return nameEnd === -1 ? filename : filename.slice(0, nameEnd)
}

function chainFromEntry(frame: LoadFrame): string[] {
  const chain: string[] = []
  for (let current: LoadFrame | undefined = frame; current; current = current.caller) {
    if (current.filename) chain.push(displayPath(current.filename))
    if (!current.caller && current.parent) chain.push(displayPath(current.parent))
  }
  return chain.reverse()
}

function packageTimings(modules: readonly ModuleTiming[]) {
  const timings = new Map<string, { selfMs: number; inclusiveMs: number; parents: Set<string> }>()
  for (const timing of modules) {
    const root = packageRoot(timing.filename)
    if (!root) continue
    const entry = timings.get(root) ?? { selfMs: 0, inclusiveMs: 0, parents: new Set<string>() }
    entry.selfMs += timing.selfMs

    // Count each package's entry subtree once even when it requires its own files.
    let ancestor = timing.frame.caller
    while (ancestor && (!ancestor.filename || packageRoot(ancestor.filename) !== root)) {
      ancestor = ancestor.caller
    }
    if (!ancestor) {
      entry.inclusiveMs += timing.inclusiveMs
      if (timing.frame.parent) entry.parents.add(displayPath(timing.frame.parent))
    }
    timings.set(root, entry)
  }
  return Array.from(timings, ([root, entry]) => ({ root, ...entry }))
    .sort((a, b) => b.selfMs - a.selfMs)
}

const roundMs = (ms: number) => Math.round(ms * 1000) / 1000
let stopCapture: (() => ImportCapture) | undefined
let captured: ImportCapture | undefined
let timingFailed = false

// cli.ts imports this before index.ts. An ordinary index.ts import does not arm the hooks.
if (process.argv[1] && resolve(process.argv[1]) === resolve(__dirname, `cli${extname(__filename)}`)) {
  try {
    stopCapture = beginCapture()
  } catch {
    timingFailed = true
  }
}

export function finishWorkerImportTiming(): void {
  const stop = stopCapture
  stopCapture = undefined
  if (!stop) return
  try {
    captured = stop()
  } catch {
    timingFailed = true
  }
}

export function logWorkerImportTiming(processName: string, importsReadyMs: number): void {
  const capture = captured
  captured = undefined
  if (!capture && !timingFailed) return

  try {
    if (!capture) throw new Error('Worker import timing unavailable')
    const { hookInstalledMs, modules } = capture
    modules.sort((a, b) => b.selfMs - a.selfMs)
    const sumSelfMs = modules.reduce((total, entry) => total + entry.selfMs, 0)
    const measuredSpanMs = importsReadyMs - hookInstalledMs
    const startup = {
      process: processName,
      pid: process.pid,
      imports_ready_ms: importsReadyMs,
      hook_installed_ms: hookInstalledMs,
      measured_span_ms: measuredSpanMs,
      module_count: modules.length,
      sum_self_ms: roundMs(sumSelfMs),
      own_share_of_span: Number((sumSelfMs / measuredSpanMs).toFixed(3)),
    }
    const rows = modules.map(({ frame, filename, selfMs, inclusiveMs }) => ({
      module: displayPath(filename),
      parent: frame.parent ? displayPath(frame.parent) : null,
      self_ms: roundMs(selfMs),
      inclusive_ms: roundMs(inclusiveMs),
    }))
    const top = rows.slice(0, 30).map((row, i) => ({
      ...row,
      chain: chainFromEntry(modules[i].frame),
    }))
    const packages = packageTimings(modules).map(({ root, parents, selfMs, inclusiveMs }) => ({
      package: displayPath(root),
      parents: Array.from(parents).sort(),
      self_ms: roundMs(selfMs),
      inclusive_ms: roundMs(inclusiveMs),
    }))
    const inventory = JSON.stringify({ event: 'worker_startup_imports', ...startup, modules: rows, packages })
    console.info('[Worker startup imports]', JSON.stringify({ ...startup, top }))
    console.info(inventory)
  } catch {
    console.warn('[Worker startup imports] process=%s code=WORKER_IMPORT_TIMING_FAILED', processName)
  } finally {
    timingFailed = false
  }
}
