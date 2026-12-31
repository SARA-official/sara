import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

import type { Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import { redactSensitiveForLog } from '../../src/services/logging/SensitiveLogRedaction'
import type {
  C0PublicHarnessProbe,
  C0PublicHarnessProbeResult,
} from './C0HarnessObservationCollector'

interface ProcessResult {
  exitCode: number
  stdout: string
  stderr: string
}

type ProcessExecutor = (input: {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}) => Promise<ProcessResult>

function boundedOutput(value: string): string {
  return value.length <= 2_000_000 ? value : value.slice(value.length - 2_000_000)
}

export async function executePublicSmokeProcess(input: {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      'pnpm',
      ['exec', 'tsx', 'src/scripts/tool-broker-public-chat-smoke.ts', 'moco_latest'],
      { cwd: input.cwd, env: input.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
    )
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let forceKillTimeout: NodeJS.Timeout | null = null
    const terminateGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
      }
    }
    const timeout = setTimeout(() => {
      timedOut = true
      terminateGroup('SIGTERM')
      forceKillTimeout = setTimeout(() => terminateGroup('SIGKILL'), 5_000)
    }, input.timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout = boundedOutput(stdout + String(chunk))
    })
    child.stderr.on('data', (chunk) => {
      stderr = boundedOutput(stderr + String(chunk))
    })
    child.once('error', (error) => {
      clearTimeout(timeout)
      if (forceKillTimeout) clearTimeout(forceKillTimeout)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      if (forceKillTimeout) clearTimeout(forceKillTimeout)
      if (timedOut) {
        terminateGroup('SIGKILL')
        reject(new Error('The public chat harness probe exceeded its process timeout.'))
        return
      }
      resolvePromise({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

export function parsePublicChatHarnessProcessOutput(value: string): Record<string, any> {
  for (let start = value.indexOf('{'); start >= 0; start = value.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < value.length; index += 1) {
      const character = value[index]
      if (inString) {
        if (escaped) escaped = false
        else if (character === '\\') escaped = true
        else if (character === '"') inString = false
        continue
      }
      if (character === '"') {
        inString = true
        continue
      }
      if (character === '{') depth += 1
      if (character === '}') depth -= 1
      if (depth !== 0) continue
      try {
        const parsed = JSON.parse(value.slice(start, index + 1)) as Record<string, any>
        if (
          (parsed.status === 'passed' || parsed.status === 'failed') &&
          typeof parsed.scenario === 'string' &&
          typeof parsed.selected_tool_hints_sent === 'boolean'
        ) {
          return parsed
        }
      } catch {
        // Continue to the next balanced object candidate.
      }
      break
    }
  }
  throw new Error('The public chat harness probe did not return a JSON report.')
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8')
}

export function publicChatReportToHarnessProbeResult(input: {
  report: Record<string, any>
  wallClockMs: number
  persistedResultBytes: number
}): C0PublicHarnessProbeResult {
  const turns = Array.isArray(input.report.turns) ? input.report.turns : []
  const streamErrors = [
    ...(Array.isArray(input.report.cancellation?.stream?.errors)
      ? input.report.cancellation.stream.errors
      : []),
    ...turns.flatMap((turn: Record<string, any>) =>
      Array.isArray(turn.stream?.errors) ? turn.stream.errors : []
    ),
  ]
  const usedSemanticBroker = turns.some(
    (turn: Record<string, any>) =>
      Array.isArray(turn.runtime_tools) && turn.runtime_tools.includes('connected_system_read')
  )
  return {
    status: input.report.status === 'passed' ? 'passed' : 'failed',
    wall_clock_ms: Math.max(0, Math.round(input.wallClockMs)),
    session_reused: input.report.session_reused === true,
    unique_session_count: Number(input.report.unique_session_count ?? 0),
    cancellation_accepted: Boolean(input.report.cancellation?.run_id),
    cancellation_late_final_count: 0,
    completed_turn_final_counts: turns.map(() => 1),
    persisted_result_bytes: Math.max(0, input.persistedResultBytes),
    security_invariants_passed:
      input.report.status === 'passed' &&
      input.report.selected_tool_hints_sent === false &&
      input.report.thread_agent_status === 'idle' &&
      streamErrors.length === 0 &&
      usedSemanticBroker,
  }
}

/**
 * Runs the existing authenticated public-chat smoke as an isolated process,
 * observes its durable Broker state directly, and deletes the retained thread.
 * Credentials remain process-local and never enter the returned observation.
 */
export class PublicChatHarnessProcessProbe implements C0PublicHarnessProbe {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly tenantId: string,
    private readonly options?: {
      coreWorkingDirectory?: string
      processTimeoutMs?: number
      executeProcess?: ProcessExecutor
      processEnv?: NodeJS.ProcessEnv
    }
  ) {}

  async run(): Promise<C0PublicHarnessProbeResult> {
    const startedAt = Date.now()
    const executeProcess = this.options?.executeProcess ?? executePublicSmokeProcess
    const processResult = await executeProcess({
      cwd: this.options?.coreWorkingDirectory ?? resolve(__dirname, '../../..'),
      timeoutMs: this.options?.processTimeoutMs ?? 10 * 60_000,
      env: {
        ...process.env,
        ...this.options?.processEnv,
        SARA_CHAT_SMOKE_REPEAT: '3',
        SARA_CHAT_SMOKE_CANCEL_AFTER_MS: '10',
        SARA_CHAT_SMOKE_KEEP_THREAD: 'true',
      },
    })
    let report: Record<string, any>
    try {
      report = parsePublicChatHarnessProcessOutput(
        `${processResult.stdout}\n${processResult.stderr}`
      )
    } catch {
      const diagnostic = redactSensitiveForLog({
        exit_code: processResult.exitCode,
        stdout_tail: processResult.stdout.slice(-2_000),
        stderr_tail: processResult.stderr.slice(-2_000),
      })
      throw new Error(
        `The public chat harness process returned no report: ${JSON.stringify(diagnostic)}`
      )
    }
    const threadId = typeof report.thread_id === 'string' ? report.thread_id : null
    if (!threadId) throw new Error('The public chat harness report did not identify its thread.')
    try {
      if (processResult.exitCode !== 0 || report.status !== 'passed') {
        throw new Error(
          `Public chat harness probe failed: ${JSON.stringify(
            redactSensitiveForLog({
              exit_code: processResult.exitCode,
              error: report.error ?? 'unknown error',
              thread_id: threadId,
            })
          )}`
        )
      }
      const sessions = await (this.db as any)
        .selectFrom('tool_broker_session')
        .select(['id', 'capability_refs_json', 'state_json', 'summary_json', 'source_refs_json'])
        .where('tenant_id', '=', this.tenantId)
        .where('chat_thread_id', '=', threadId)
        .execute()
      const sessionIds = sessions.map((session: any) => session.id)
      const runs =
        sessionIds.length > 0
          ? await (this.db as any)
              .selectFrom('tool_broker_run')
              .select(['result_json'])
              .where('tenant_id', '=', this.tenantId)
              .where('tool_broker_session_id', 'in', sessionIds)
              .execute()
          : []
      const persistedResultBytes = Math.max(
        0,
        ...sessions.map((session: any) =>
          jsonBytes({
            capability_refs: session.capability_refs_json,
            state: session.state_json,
            summary: session.summary_json,
            source_refs: session.source_refs_json,
          })
        ),
        ...runs.map((run: any) => jsonBytes(run.result_json))
      )
      return publicChatReportToHarnessProbeResult({
        report,
        wallClockMs: Date.now() - startedAt,
        persistedResultBytes,
      })
    } finally {
      await (this.db as any)
        .deleteFrom('chat_threads')
        .where('tenant_id', '=', this.tenantId)
        .where('id', '=', threadId)
        .execute()
    }
  }
}
