import type { EngineKind } from '@sara/dev-control/bridge'

export type AdapterContractVersion = 1
export type AdapterCapability =
  | 'probe'
  | 'headless_start'
  | 'session_message'
  | 'structured_events'
  | 'structured_results'
export type AdapterTransport = 'claude_stream_json_v1' | 'codex_exec_jsonl_v1'

export interface ProbeFixture {
  readonly executable: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface SuccessfulProbeResult {
  readonly supported: true
  readonly contractVersion: AdapterContractVersion
  readonly engine: EngineKind
  readonly executable: string
  readonly version: string
  readonly capabilities: readonly AdapterCapability[]
}

export interface FailedProbe {
  readonly supported: false
  readonly reason:
    | 'NON_ZERO_EXIT'
    | 'UNRECOGNIZED'
    | 'AMBIGUOUS'
    | 'EXECUTABLE_NOT_ALLOWLISTED'
    | 'VERSION_UNSUPPORTED'
    | 'CAPABILITY_EVIDENCE_REQUIRED'
}

export type ProbeResult = SuccessfulProbeResult | FailedProbe

export interface RawEngineEvidence {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
}

export type EngineProfileEvidence =
  | {
      readonly engine: 'claude_code'
      readonly executable: string
      readonly executableSha256: string
      readonly version: RawEngineEvidence
      readonly help: RawEngineEvidence
    }
  | {
      readonly engine: 'codex'
      readonly executable: string
      readonly executableSha256: string
      readonly version: RawEngineEvidence
      readonly help: RawEngineEvidence
    }

interface MatchedEngineProfileBase {
  readonly supported: true
  readonly contractVersion: AdapterContractVersion
  readonly executable: string
  readonly executableSha256: string
  readonly version: string
  readonly versionOutputSha256: string
  readonly helpOutputSha256: string
  readonly capabilities: readonly AdapterCapability[]
}

export type MatchedEngineProfile =
  | (MatchedEngineProfileBase & {
      readonly engine: 'claude_code'
      readonly transport: 'claude_stream_json_v1'
    })
  | (MatchedEngineProfileBase & {
      readonly engine: 'codex'
      readonly transport: 'codex_exec_jsonl_v1'
    })

export interface UnmatchedEngineProfile {
  readonly supported: false
  readonly engine: EngineKind | null
  readonly reason:
    | 'UNKNOWN_ENGINE'
    | 'MISSING_EVIDENCE'
    | 'MALFORMED_EVIDENCE'
    | 'EXECUTABLE_MISMATCH'
    | 'NON_ZERO_EXIT'
    | 'STDERR_NOT_EMPTY'
    | 'RAW_EVIDENCE_MISMATCH'
}

export type EngineProfileMatch = MatchedEngineProfile | UnmatchedEngineProfile
