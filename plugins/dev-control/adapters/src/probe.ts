import type { BridgeCommand, EngineKind } from '@sara/dev-control/bridge'
import { createHash } from 'node:crypto'
import {
  CLAUDE_CAPABILITY_ARGUMENTS,
  CLAUDE_CODE_EXECUTABLE,
  CLAUDE_FIXTURE_EXECUTABLE_SHA256,
  CLAUDE_FIXTURE_HELP_SHA256,
  CLAUDE_FIXTURE_VERSION,
  CLAUDE_FIXTURE_VERSION_OUTPUT_SHA256,
  claudeCodeArguments,
} from './claude-code.js'
import { parseClaudeStructuredStreamV1 } from './claude-events.js'
import {
  CODEX_CAPABILITY_ARGUMENTS,
  CODEX_EXECUTABLE,
  CODEX_FIXTURE_EXECUTABLE_SHA256,
  CODEX_FIXTURE_HELP_SHA256,
  CODEX_FIXTURE_VERSION,
  CODEX_FIXTURE_VERSION_OUTPUT_SHA256,
  codexArguments,
} from './codex.js'
import { parseCodexExecJsonlV1 } from './codex-events.js'
import type {
  AdapterCapability,
  EngineProfileMatch,
  ProbeFixture,
  ProbeResult,
  RawEngineEvidence,
  UnmatchedEngineProfile,
} from './types.js'

const STRUCTURED_CAPABILITIES = Object.freeze([
  'probe',
  'headless_start',
  'session_message',
  'structured_events',
  'structured_results',
] satisfies AdapterCapability[])

type RecordedEngineStrategy =
  | {
      readonly engine: 'claude_code'
      readonly transport: 'claude_stream_json_v1'
      readonly executable: typeof CLAUDE_CODE_EXECUTABLE
      readonly executableSha256: string
      readonly version: typeof CLAUDE_FIXTURE_VERSION
      readonly versionOutputSha256: string
      readonly helpArguments: readonly string[]
      readonly helpOutputSha256: string
      readonly commandArguments: typeof claudeCodeArguments
      readonly parseStructuredOutput: typeof parseClaudeStructuredStreamV1
    }
  | {
      readonly engine: 'codex'
      readonly transport: 'codex_exec_jsonl_v1'
      readonly executable: typeof CODEX_EXECUTABLE
      readonly executableSha256: string
      readonly version: typeof CODEX_FIXTURE_VERSION
      readonly versionOutputSha256: string
      readonly helpArguments: readonly string[]
      readonly helpOutputSha256: string
      readonly commandArguments: typeof codexArguments
      readonly parseStructuredOutput: typeof parseCodexExecJsonlV1
    }

type RecordedEngineStrategyRegistry = {
  readonly [Engine in EngineKind]: Extract<RecordedEngineStrategy, { readonly engine: Engine }>
}

/**
 * The complete package-private strategy set. Adding an EngineKind is a compile error until its
 * exact executable, version/help evidence, fixed argv, and structured parser are registered here.
 */
export const RECORDED_ENGINE_STRATEGIES = Object.freeze({
  claude_code: Object.freeze({
    engine: 'claude_code',
    transport: 'claude_stream_json_v1',
    executable: CLAUDE_CODE_EXECUTABLE,
    executableSha256: CLAUDE_FIXTURE_EXECUTABLE_SHA256,
    version: CLAUDE_FIXTURE_VERSION,
    versionOutputSha256: CLAUDE_FIXTURE_VERSION_OUTPUT_SHA256,
    helpArguments: CLAUDE_CAPABILITY_ARGUMENTS,
    helpOutputSha256: CLAUDE_FIXTURE_HELP_SHA256,
    commandArguments: claudeCodeArguments,
    parseStructuredOutput: parseClaudeStructuredStreamV1,
  }),
  codex: Object.freeze({
    engine: 'codex',
    transport: 'codex_exec_jsonl_v1',
    executable: CODEX_EXECUTABLE,
    executableSha256: CODEX_FIXTURE_EXECUTABLE_SHA256,
    version: CODEX_FIXTURE_VERSION,
    versionOutputSha256: CODEX_FIXTURE_VERSION_OUTPUT_SHA256,
    helpArguments: CODEX_CAPABILITY_ARGUMENTS,
    helpOutputSha256: CODEX_FIXTURE_HELP_SHA256,
    commandArguments: codexArguments,
    parseStructuredOutput: parseCodexExecJsonlV1,
  }),
}) satisfies RecordedEngineStrategyRegistry

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Reflect.ownKeys(value)
  const sortedExpected = [...expected].sort()
  return (
    Object.getPrototypeOf(value) === Object.prototype &&
    actual.every((key) => typeof key === 'string') &&
    actual.length === sortedExpected.length &&
    (actual as string[]).sort().every((key, index) => key === sortedExpected[index])
  )
}

const sha256 = (value: Uint8Array): string => createHash('sha256').update(value).digest('hex')

const unmatched = (
  engine: EngineKind | null,
  reason: UnmatchedEngineProfile['reason']
): UnmatchedEngineProfile => Object.freeze({ supported: false, engine, reason })

const rawEvidence = (
  value: unknown,
  engine: EngineKind
): RawEngineEvidence | UnmatchedEngineProfile => {
  if (value === undefined || value === null) return unmatched(engine, 'MISSING_EVIDENCE')
  if (!isRecord(value) || !exactKeys(value, ['exitCode', 'stderr', 'stdout'])) {
    return unmatched(engine, 'MALFORMED_EVIDENCE')
  }
  if (
    !Number.isSafeInteger(value.exitCode) ||
    !(value.stdout instanceof Uint8Array) ||
    !(value.stderr instanceof Uint8Array)
  ) {
    return unmatched(engine, 'MALFORMED_EVIDENCE')
  }
  return Object.freeze({
    exitCode: value.exitCode as number,
    stdout: value.stdout,
    stderr: value.stderr,
  })
}

/**
 * Matches recorded evidence without minting host authority or performing I/O. Any absent or
 * drifting member rejects the entire engine profile; there is no partial or text-mode result.
 */
export function matchRecordedEngineProfileEvidence(value: unknown): EngineProfileMatch {
  if (!isRecord(value)) return unmatched(null, 'MALFORMED_EVIDENCE')
  const engine = value.engine
  if (engine !== 'claude_code' && engine !== 'codex') return unmatched(null, 'UNKNOWN_ENGINE')
  if (!exactKeys(value, ['engine', 'executable', 'executableSha256', 'help', 'version'])) {
    return unmatched(engine, 'MISSING_EVIDENCE')
  }
  const strategy = RECORDED_ENGINE_STRATEGIES[engine]
  if (
    value.executable !== strategy.executable ||
    value.executableSha256 !== strategy.executableSha256
  ) {
    return unmatched(engine, 'EXECUTABLE_MISMATCH')
  }
  const version = rawEvidence(value.version, engine)
  if ('supported' in version) return version
  const help = rawEvidence(value.help, engine)
  if ('supported' in help) return help
  if (version.exitCode !== 0 || help.exitCode !== 0) return unmatched(engine, 'NON_ZERO_EXIT')
  if (version.stderr.byteLength !== 0 || help.stderr.byteLength !== 0) {
    return unmatched(engine, 'STDERR_NOT_EMPTY')
  }
  const versionOutputSha256 = sha256(version.stdout)
  const helpOutputSha256 = sha256(help.stdout)
  if (
    versionOutputSha256 !== strategy.versionOutputSha256 ||
    helpOutputSha256 !== strategy.helpOutputSha256
  ) {
    return unmatched(engine, 'RAW_EVIDENCE_MISMATCH')
  }

  const common = {
    supported: true as const,
    contractVersion: 1 as const,
    executable: strategy.executable,
    executableSha256: strategy.executableSha256,
    version: strategy.version,
    versionOutputSha256,
    helpOutputSha256,
    capabilities: STRUCTURED_CAPABILITIES,
  }
  switch (strategy.engine) {
    case 'claude_code':
      return Object.freeze({
        ...common,
        engine: strategy.engine,
        transport: strategy.transport,
      })
    case 'codex':
      return Object.freeze({
        ...common,
        engine: strategy.engine,
        transport: strategy.transport,
      })
  }
}

export const verifyAdapterExecutableIdentity = (
  engine: BridgeCommand['engine'],
  executableSha256: string
): void => {
  const strategy = RECORDED_ENGINE_STRATEGIES[engine]
  if (strategy === undefined || executableSha256 !== strategy.executableSha256) {
    throw new Error('Adapter executable identity is unsupported')
  }
}

export const verifyAdapterRawVersionEvidence = (
  engine: BridgeCommand['engine'],
  stdout: Uint8Array,
  stderr: Uint8Array
): void => {
  const strategy = RECORDED_ENGINE_STRATEGIES[engine]
  if (
    strategy === undefined ||
    !(stdout instanceof Uint8Array) ||
    !(stderr instanceof Uint8Array) ||
    stderr.byteLength !== 0 ||
    sha256(stdout) !== strategy.versionOutputSha256
  ) {
    throw new Error('Adapter raw version evidence is unsupported')
  }
}

export function parseVersionProbe(
  engine: BridgeCommand['engine'],
  fixture: ProbeFixture
): ProbeResult {
  const strategy = RECORDED_ENGINE_STRATEGIES[engine]
  if (strategy === undefined || fixture.executable !== strategy.executable) {
    return { supported: false, reason: 'EXECUTABLE_NOT_ALLOWLISTED' }
  }
  if (fixture.exitCode !== 0) return { supported: false, reason: 'NON_ZERO_EXIT' }
  if (fixture.stderr.length !== 0) return { supported: false, reason: 'AMBIGUOUS' }
  if (sha256(Buffer.from(fixture.stdout, 'utf8')) !== strategy.versionOutputSha256) {
    return { supported: false, reason: 'VERSION_UNSUPPORTED' }
  }
  return { supported: false, reason: 'CAPABILITY_EVIDENCE_REQUIRED' }
}
