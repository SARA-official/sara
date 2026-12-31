import { spawn, type ChildProcess } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { finished } from 'node:stream/promises'

import type {
  ChildExit,
  ChildInputPort,
  ChildOutputPort,
  ChildProcessHandle,
  ChildSpawnRequest,
  ProcessPort,
  ProcessTerminationSignal,
} from './ports'

const writablePort = (stream: Writable): ChildInputPort => ({
  write: (bytes) =>
    new Promise<void>((resolve, reject) => {
      stream.write(bytes, (error) => (error ? reject(error) : resolve()))
    }),
  end: () =>
    new Promise<void>((resolve, reject) => {
      stream.end((error?: Error | null) => (error ? reject(error) : resolve()))
    }),
  abort: (reason) => stream.destroy(reason),
})

const readablePort = (stream: Readable): ChildOutputPort => ({
  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
  close: async () => {
    if (!stream.destroyed) stream.destroy()
    try {
      await finished(stream, { cleanup: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ABORT_ERR' && code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
    }
  },
})

const normalizeSignal = (signal: NodeJS.Signals | null): ChildExit['signal'] => {
  if (
    signal === 'SIGTERM' ||
    signal === 'SIGKILL' ||
    signal === 'SIGINT' ||
    signal === 'SIGQUIT' ||
    signal === 'SIGABRT' ||
    signal === 'SIGSEGV'
  ) {
    return signal
  }
  return null
}

/** Exported for the kernel-contained process port only; the package root does not re-export it. */
export class NodeChildHandle implements ChildProcessHandle {
  readonly pid: number
  readonly input: ChildInputPort
  readonly resultOutput: ChildOutputPort
  readonly logOutput: ChildOutputPort
  readonly capabilityRequests: ChildOutputPort
  readonly capabilityResponses: ChildInputPort
  private readonly exited: Promise<ChildExit>

  constructor(private readonly child: ChildProcess) {
    if (child.pid === undefined) throw new Error('Child process did not receive a pid')
    const [input, resultOutput, logOutput, capabilityRequests, capabilityResponses] = child.stdio
    if (!input || !resultOutput || !logOutput || !capabilityRequests || !capabilityResponses) {
      throw new Error('Child process did not expose the required five stdio channels')
    }
    this.pid = child.pid
    this.input = writablePort(input as Writable)
    this.resultOutput = readablePort(resultOutput as Readable)
    this.logOutput = readablePort(logOutput as Readable)
    this.capabilityRequests = readablePort(capabilityRequests as Readable)
    this.capabilityResponses = writablePort(capabilityResponses as Writable)
    this.exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal: normalizeSignal(signal) }))
    })
  }

  wait(): Promise<ChildExit> {
    return this.exited
  }

  killProcessGroup(signal: ProcessTerminationSignal): void {
    try {
      process.kill(-this.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

export class DetachedNodeProcess implements ProcessPort {
  constructor(private readonly executable: string) {
    if (!isAbsoluteExecutable(executable)) throw new Error('Node executable must be absolute')
  }

  spawn(request: ChildSpawnRequest): ChildProcessHandle {
    if (request.executable !== this.executable) throw new Error('Executable is not allowlisted')
    const child = spawn(request.executable, [...request.arguments], {
      cwd: request.cwd,
      detached: true,
      env: { ...request.environment },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return new NodeChildHandle(child)
  }
}

const isAbsoluteExecutable = (path: string): boolean => path.startsWith('/')
