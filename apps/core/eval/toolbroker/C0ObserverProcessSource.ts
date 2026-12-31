import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'
import type { C0ClosureObservationSource } from './C0ClosureRunner'
import { parseC0ObserverOutput, type C0ObserverKind } from './C0ObserverProtocol'

const MAX_PROCESS_OUTPUT_BYTES = 2_000_000
const FORCE_KILL_DELAY_MS = 5_000

interface C0ObserverProcessResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type C0ObserverProcessExecutor = (input: {
  kind: C0ObserverKind
  script: string
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}) => Promise<C0ObserverProcessResult>

const observerScripts: Record<C0ObserverKind, string> = {
  opportunity: 'eval/scripts/tool-broker-c0-opportunity-observe.ts',
  evidence_dossier_create: 'eval/scripts/tool-broker-c0-case-observe.ts',
  harness: 'eval/scripts/tool-broker-c0-harness-observe.ts',
}

const observerTimeouts: Record<C0ObserverKind, number> = {
  opportunity: 10 * 60_000,
  evidence_dossier_create: 5 * 60_000,
  harness: 15 * 60_000,
}

function terminateProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
  }
}

export async function executeC0ObserverProcess(input: {
  kind: C0ObserverKind
  script: string
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}): Promise<C0ObserverProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('pnpm', ['exec', 'tsx', input.script], {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    let timedOut = false
    let overflowed = false
    let interruptedSignal: NodeJS.Signals | null = null
    let settled = false
    let forceKillTimer: NodeJS.Timeout | null = null

    const scheduleForceKill = () => {
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(
          () => terminateProcessGroup(child, 'SIGKILL'),
          FORCE_KILL_DELAY_MS
        )
      }
    }
    const onSigint = () => {
      interruptedSignal = 'SIGINT'
      terminateProcessGroup(child, 'SIGTERM')
      scheduleForceKill()
    }
    const onSigterm = () => {
      interruptedSignal = 'SIGTERM'
      terminateProcessGroup(child, 'SIGTERM')
      scheduleForceKill()
    }
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
    const cleanup = () => {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      clearTimeout(timeout)
      if (forceKillTimer) clearTimeout(forceKillTimer)
    }

    const settleError = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const timeout = setTimeout(() => {
      timedOut = true
      terminateProcessGroup(child, 'SIGTERM')
      scheduleForceKill()
    }, input.timeoutMs)
    const append = (stream: 'stdout' | 'stderr', chunk: unknown) => {
      const text = String(chunk)
      outputBytes += Buffer.byteLength(text, 'utf8')
      if (outputBytes > MAX_PROCESS_OUTPUT_BYTES) {
        overflowed = true
        terminateProcessGroup(child, 'SIGTERM')
        scheduleForceKill()
        return
      }
      if (stream === 'stdout') stdout += text
      else stderr += text
    }

    child.stdout.on('data', (chunk) => append('stdout', chunk))
    child.stderr.on('data', (chunk) => append('stderr', chunk))
    child.once('error', (error) => {
      cleanup()
      settleError(error)
    })
    child.once('close', (code) => {
      cleanup()
      if (settled) return
      if (interruptedSignal) {
        settleError(
          new Error(`The ${input.kind} C0 observer was interrupted by ${interruptedSignal}.`)
        )
        return
      }
      if (timedOut) {
        terminateProcessGroup(child, 'SIGKILL')
        settleError(new Error(`The ${input.kind} C0 observer exceeded its process timeout.`))
        return
      }
      if (overflowed) {
        terminateProcessGroup(child, 'SIGKILL')
        settleError(new Error(`The ${input.kind} C0 observer exceeded its output budget.`))
        return
      }
      settled = true
      resolvePromise({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

function processFailure(kind: C0ObserverKind, result: C0ObserverProcessResult): Error {
  const diagnostic = redactSensitiveForLog({
    exit_code: result.exitCode,
    stdout_tail: result.stdout.slice(-2_000),
    stderr_tail: result.stderr.slice(-2_000),
  })
  return new Error(`${kind} C0 observer failed: ${JSON.stringify(diagnostic)}`)
}

/** Runs each collection-only observer in an isolated process. */
export class C0ObserverProcessSource implements C0ClosureObservationSource {
  constructor(
    private readonly options: {
      coreWorkingDirectory?: string
      processEnv?: NodeJS.ProcessEnv
      processTimeoutMs?: Partial<Record<C0ObserverKind, number>>
      executeProcess?: C0ObserverProcessExecutor
    } = {}
  ) {}

  private async collect(kind: C0ObserverKind) {
    const execute = this.options.executeProcess ?? executeC0ObserverProcess
    const result = await execute({
      kind,
      script: observerScripts[kind],
      cwd: this.options.coreWorkingDirectory ?? resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        ...this.options.processEnv,
        SARA_C0_EVAL_PERSIST_SHADOW: 'false',
      },
      timeoutMs: this.options.processTimeoutMs?.[kind] ?? observerTimeouts[kind],
    })
    if (result.exitCode !== 0) throw processFailure(kind, result)
    const parsed = parseC0ObserverOutput(result.stdout)
    if (parsed.kind !== kind) {
      throw new Error(`The ${kind} C0 observer returned a ${parsed.kind} result.`)
    }
    return parsed
  }

  async collectOpportunity() {
    const output = await this.collect('opportunity')
    if (output.kind !== 'opportunity') throw new Error('Opportunity observer protocol mismatch.')
    return output.observations
  }

  async collectCaseResearch() {
    const output = await this.collect('evidence_dossier_create')
    if (output.kind !== 'evidence_dossier_create') throw new Error('Case observer protocol mismatch.')
    return output.observations
  }

  async collectHarness() {
    const output = await this.collect('harness')
    if (output.kind !== 'harness') throw new Error('Harness observer protocol mismatch.')
    return {
      observations: output.observations,
      operational_evidence: output.operational_evidence,
    }
  }
}
