import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { spawn } from 'child_process'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { capabilityArtifactRoot } from './utils'
import type { SandboxExecutionResult, StaticAnalysisResult } from './types'

const FORBIDDEN_PYTHON_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\bimport\s+(socket|requests|httpx|urllib|subprocess|multiprocessing)\b/,
    reason: 'forbidden_import',
  },
  {
    pattern: /\bfrom\s+(socket|requests|httpx|urllib|subprocess|multiprocessing)\b/,
    reason: 'forbidden_import',
  },
  { pattern: /\bos\.system\s*\(/, reason: 'forbidden_shell' },
  { pattern: /\bsubprocess\./, reason: 'forbidden_subprocess' },
  { pattern: /\bopen\s*\(/, reason: 'forbidden_filesystem' },
  { pattern: /\b(eval|exec)\s*\(/, reason: 'forbidden_dynamic_execution' },
]

const MUTATING_SQL_PATTERN =
  /\b(insert|update|delete|alter|drop|create|truncate|grant|revoke|copy|call|do|vacuum)\b/i

const SANDBOX_LOG_REF_PREFIX = 'capability-sandbox-log://'
const SANDBOX_LOG_MAX_STREAM_BYTES = 128 * 1024
const PYTHON_SANDBOX_ROOT = '/opt/sara/python-sandbox'
const PYTHON_SANDBOX_INTERPRETER = `${PYTHON_SANDBOX_ROOT}/bin/python3`
const PYTHON_SANDBOX_MEMORY_MB = 512
const PYTHON_SANDBOX_MEMORY_BYTES = PYTHON_SANDBOX_MEMORY_MB * 1024 * 1024

export interface PythonSandboxInputFile {
  filename: string
  bytes: Uint8Array
}

function safeInputFilename(value: string): string | null {
  const normalized = value.normalize('NFC')
  if (
    normalized.length === 0 ||
    normalized.length > 255 ||
    normalized === '.' ||
    normalized === '..' ||
    basename(normalized) !== normalized ||
    /[\\/\x00-\x1f\x7f]/.test(normalized)
  ) {
    return null
  }
  return normalized
}

function memoryLimitReached(stderr: string): boolean {
  return /(?:MemoryError|cannot allocate memory|out of memory|std::bad_alloc)/i.test(stderr)
}

export interface SandboxLogContent {
  version: '2026-05-14.v1'
  created_at: string
  stdout: string
  stderr: string
  stdout_bytes: number
  stderr_bytes: number
  stdout_truncated: boolean
  stderr_truncated: boolean
  max_stream_bytes: number
}

function sandboxLogPath(id: string): string {
  return join(capabilityArtifactRoot(), 'sandbox-logs', `${id}.json`)
}

function redactLogText(value: string): string {
  return value
    .replace(/\b(bearer\s+)[a-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\b((?:api[_-]?key|token|password|secret)\s*[:=]\s*)["']?[^"'\s,}]+/gi, '$1[REDACTED]')
}

function cappedLogText(value: string, maxBytes = SANDBOX_LOG_MAX_STREAM_BYTES) {
  const redacted = redactLogText(value)
  const buffer = Buffer.from(redacted, 'utf8')
  if (buffer.byteLength <= maxBytes) {
    return {
      text: redacted,
      bytes: buffer.byteLength,
      truncated: false,
    }
  }
  return {
    text: buffer.subarray(0, maxBytes).toString('utf8'),
    bytes: buffer.byteLength,
    truncated: true,
  }
}

export class CapabilitySandboxService {
  private db = getDatabase()

  private async persistSandboxLogs(input: {
    stdout: string
    stderr: string
  }): Promise<string | null> {
    if (!input.stdout && !input.stderr) return null

    const stdout = cappedLogText(input.stdout)
    const stderr = cappedLogText(input.stderr)
    const id = crypto.randomUUID()
    const path = sandboxLogPath(id)
    const payload: SandboxLogContent = {
      version: '2026-05-14.v1',
      created_at: new Date().toISOString(),
      stdout: stdout.text,
      stderr: stderr.text,
      stdout_bytes: stdout.bytes,
      stderr_bytes: stderr.bytes,
      stdout_truncated: stdout.truncated,
      stderr_truncated: stderr.truncated,
      max_stream_bytes: SANDBOX_LOG_MAX_STREAM_BYTES,
    }

    try {
      await mkdir(join(capabilityArtifactRoot(), 'sandbox-logs'), { recursive: true })
      await writeFile(path, JSON.stringify(payload), 'utf8')
      return `${SANDBOX_LOG_REF_PREFIX}${id}`
    } catch {
      return null
    }
  }

  async readSandboxLogs(logsRef: string): Promise<SandboxLogContent | null> {
    if (!logsRef.startsWith(SANDBOX_LOG_REF_PREFIX)) return null
    const id = logsRef.slice(SANDBOX_LOG_REF_PREFIX.length)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return null
    }
    try {
      const raw = await readFile(sandboxLogPath(id), 'utf8')
      const parsed = JSON.parse(raw) as Partial<SandboxLogContent>
      return {
        version: '2026-05-14.v1',
        created_at: typeof parsed.created_at === 'string' ? parsed.created_at : '',
        stdout: typeof parsed.stdout === 'string' ? parsed.stdout : '',
        stderr: typeof parsed.stderr === 'string' ? parsed.stderr : '',
        stdout_bytes: Number(parsed.stdout_bytes || 0),
        stderr_bytes: Number(parsed.stderr_bytes || 0),
        stdout_truncated: parsed.stdout_truncated === true,
        stderr_truncated: parsed.stderr_truncated === true,
        max_stream_bytes: Number(parsed.max_stream_bytes || SANDBOX_LOG_MAX_STREAM_BYTES),
      }
    } catch {
      return null
    }
  }

  analyzePython(content: string): StaticAnalysisResult {
    const issues: string[] = []
    const riskFlags: string[] = []

    for (const rule of FORBIDDEN_PYTHON_PATTERNS) {
      if (rule.pattern.test(content)) {
        issues.push(rule.reason)
      }
    }
    if (!/json\.loads\(sys\.stdin\.read\(\)/.test(content)) {
      issues.push('missing_json_stdin_contract')
    }
    if (!/json\.dumps\(/.test(content)) {
      issues.push('missing_json_stdout_contract')
    }
    if (/network\s*:\s*true/i.test(content)) {
      riskFlags.push('network_claim_detected')
    }

    return {
      passed: issues.length === 0 && riskFlags.length === 0,
      issues,
      risk_flags: riskFlags,
      metadata: {
        analyzer: 'static_python_v1',
        forbidden_pattern_count: FORBIDDEN_PYTHON_PATTERNS.length,
      },
    }
  }

  validateReadonlySql(query: string): StaticAnalysisResult {
    const trimmed = query.trim()
    const issues: string[] = []
    if (!/^(select|with)\b/i.test(trimmed)) {
      issues.push('sql_must_start_with_select_or_with')
    }
    if (MUTATING_SQL_PATTERN.test(trimmed)) {
      issues.push('sql_mutation_keyword_detected')
    }
    if (trimmed.split(';').filter((part) => part.trim()).length > 1) {
      issues.push('sql_multiple_statements_rejected')
    }
    if (!/\btenant_id\b/i.test(trimmed)) {
      issues.push('sql_missing_tenant_scope')
    }
    if (!/\blimit\b/i.test(trimmed)) {
      issues.push('sql_missing_limit')
    }
    return {
      passed: issues.length === 0,
      issues,
      risk_flags: [],
      metadata: { analyzer: 'static_sql_readonly_v1' },
    }
  }

  async runPython(input: {
    content: string
    inputJson: Record<string, unknown>
    input_files?: readonly PythonSandboxInputFile[]
    timeoutMs?: number
    maxOutputBytes?: number
  }): Promise<SandboxExecutionResult> {
    const started = performance.now()
    const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? 30000, 120000))
    const maxOutputBytes = Math.max(1024, Math.min(input.maxOutputBytes ?? 500000, 2_000_000))
    const sandboxRoot = await mkdtemp(join(tmpdir(), 'sara-capability-'))
    const dir = join(sandboxRoot, 'workspace')
    const inputDir = join(sandboxRoot, 'input_files')
    const scriptPath = join(dir, 'main.py')
    try {
      await mkdir(dir)
      await mkdir(inputDir)
      await writeFile(scriptPath, input.content, 'utf8')

      const inputFilenames = new Set<string>()
      for (const file of input.input_files ?? []) {
        const filename = safeInputFilename(file.filename)
        if (!filename || inputFilenames.has(filename)) {
          return {
            success: false,
            output_json: null,
            logs_ref: null,
            duration_ms: Math.round(performance.now() - started),
            error: 'sandbox_input_filename_invalid',
            resource_usage: { sandbox: 'bwrap' },
          }
        }
        inputFilenames.add(filename)
        await writeFile(join(inputDir, filename), file.bytes, { flag: 'wx', mode: 0o400 })
      }
      const sandboxInputJson =
        input.input_files === undefined
          ? input.inputJson
          : {
              ...input.inputJson,
              input_files: [...inputFilenames].map((filename) => `/input_files/${filename}`),
            }

      return await new Promise<SandboxExecutionResult>((resolve) => {
        let stdout = ''
        let stderr = ''
        const resolveWithLogs = async (
          result: Omit<SandboxExecutionResult, 'logs_ref'>
        ): Promise<void> => {
          const logsRef = await this.persistSandboxLogs({ stdout, stderr })
          resolve({
            ...result,
            logs_ref: logsRef,
            resource_usage: {
              ...result.resource_usage,
              ...(logsRef ? { sandbox_logs: 'persisted' } : {}),
            },
          })
        }
        const args = [
          '--unshare-net',
          '--unshare-pid',
          '--unshare-ipc',
          '--die-with-parent',
          '--ro-bind',
          '/usr',
          '/usr',
          '--ro-bind',
          '/bin',
          '/bin',
          '--ro-bind',
          '/lib',
          '/lib',
          '--ro-bind',
          '/lib64',
          '/lib64',
          '--ro-bind',
          PYTHON_SANDBOX_ROOT,
          PYTHON_SANDBOX_ROOT,
          '--ro-bind',
          inputDir,
          '/input_files',
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--tmpfs',
          '/tmp',
          '--bind',
          dir,
          '/workspace',
          '--chdir',
          '/workspace',
          '/usr/bin/prlimit',
          `--as=${PYTHON_SANDBOX_MEMORY_BYTES}`,
          '--',
          PYTHON_SANDBOX_INTERPRETER,
          'main.py',
        ]
        const child = spawn('bwrap', args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: `${PYTHON_SANDBOX_ROOT}/bin:/usr/bin:/bin`,
            VIRTUAL_ENV: PYTHON_SANDBOX_ROOT,
            PYTHONNOUSERSITE: '1',
            PYTHONDONTWRITEBYTECODE: '1',
            OPENBLAS_NUM_THREADS: '1',
            OMP_NUM_THREADS: '1',
          },
        })

        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, timeoutMs)

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8')
          if (Buffer.byteLength(stdout, 'utf8') > maxOutputBytes) {
            child.kill('SIGKILL')
          }
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', (error) => {
          clearTimeout(timer)
          void resolveWithLogs({
            success: false,
            output_json: null,
            duration_ms: Math.round(performance.now() - started),
            error: error.message,
            resource_usage: { sandbox: 'bwrap' },
          })
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          const duration = Math.round(performance.now() - started)
          if (timedOut) {
            void resolveWithLogs({
              success: false,
              output_json: null,
              duration_ms: duration,
              error: 'sandbox_timeout',
              resource_usage: { sandbox: 'bwrap', timeout_ms: timeoutMs },
            })
            return
          }
          if (Buffer.byteLength(stdout, 'utf8') > maxOutputBytes) {
            void resolveWithLogs({
              success: false,
              output_json: null,
              duration_ms: duration,
              error: 'sandbox_output_limit_exceeded',
              resource_usage: { sandbox: 'bwrap', max_output_bytes: maxOutputBytes },
            })
            return
          }
          if (code !== 0) {
            void resolveWithLogs({
              success: false,
              output_json: null,
              duration_ms: duration,
              error: memoryLimitReached(stderr)
                ? `Auswertung zu groß für die Sandbox (Grenze ${PYTHON_SANDBOX_MEMORY_MB} MB)`
                : stderr || `sandbox_exit_${code}`,
              resource_usage: {
                sandbox: 'bwrap',
                memory_limit_mb: PYTHON_SANDBOX_MEMORY_MB,
              },
            })
            return
          }
          try {
            const parsed = JSON.parse(stdout.trim() || '{}')
            void resolveWithLogs({
              success: true,
              output_json:
                parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { value: parsed },
              duration_ms: duration,
              error: null,
              resource_usage: {
                sandbox: 'bwrap',
                memory_limit_mb: PYTHON_SANDBOX_MEMORY_MB,
                input_file_count: inputFilenames.size,
              },
            })
          } catch (error) {
            void resolveWithLogs({
              success: false,
              output_json: null,
              duration_ms: duration,
              error: error instanceof Error ? error.message : String(error),
              resource_usage: { sandbox: 'bwrap', stdout_preview: stdout.slice(0, 500) },
            })
          }
        })

        child.stdin.end(JSON.stringify(sandboxInputJson))
      })
    } finally {
      await rm(sandboxRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async runSqlReadonly(input: {
    query: string
    params?: unknown[]
    tenantId: string
    timeoutMs?: number
    rowLimit?: number
  }): Promise<SandboxExecutionResult> {
    const staticResult = this.validateReadonlySql(input.query)
    if (!staticResult.passed) {
      return {
        success: false,
        output_json: null,
        logs_ref: null,
        duration_ms: 0,
        error: staticResult.issues.join(','),
        resource_usage: { analyzer: 'static_sql_readonly_v1' },
      }
    }

    const started = performance.now()
    const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? 10000, 60000))
    try {
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = ${timeoutMs}`.execute(trx)
        await sql`SET TRANSACTION READ ONLY`.execute(trx)
        return trx.executeQuery({
          sql: input.query,
          parameters: input.params ?? [input.tenantId, input.rowLimit ?? 1000],
        })
      })
      return {
        success: true,
        output_json: {
          rows: result.rows,
          row_count: result.rows.length,
        },
        logs_ref: null,
        duration_ms: Math.round(performance.now() - started),
        error: null,
        resource_usage: { sql_hash: 'not_recorded_v1' },
      }
    } catch (error) {
      return {
        success: false,
        output_json: null,
        logs_ref: null,
        duration_ms: Math.round(performance.now() - started),
        error: error instanceof Error ? error.message : String(error),
        resource_usage: { sql_runtime: 'readonly_v1' },
      }
    }
  }

  async readArtifact(path: string): Promise<string> {
    return readFile(path, 'utf8')
  }
}

export const capabilitySandboxService = new CapabilitySandboxService()
