export type EngineKind = 'claude_code' | 'codex'

export type BridgeCommand =
  | { readonly type: 'adapter.probe'; readonly engine: EngineKind }
  | {
      readonly type: 'session.start'
      readonly engine: EngineKind
      readonly objective: string
      readonly workingDirectory: string
    }
  | {
      readonly type: 'session.message'
      readonly engine: EngineKind
      readonly sessionId: string
      readonly message: string
    }

export interface CommandInvocation {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly shell: false
}

export interface Clock {
  now(): number
}
