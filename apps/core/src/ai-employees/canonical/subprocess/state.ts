import type { SubprocessDelegationEnvelope } from './contracts'

export type SubprocessTerminalStatus =
  | 'completed'
  | 'failed'
  | 'needs_input'
  | 'budget_exhausted'
  | 'deadline_exceeded'
  | 'cancelled'

export type CompatibleSubprocessWaitKind = 'subprocess'

export function normalizeSubprocessWaitKind(kind: CompatibleSubprocessWaitKind): 'subprocess' {
  return kind
}

export function assertImmutableSubprocessDispatch(
  persisted: Readonly<SubprocessDelegationEnvelope>,
  candidate: Readonly<SubprocessDelegationEnvelope>
): void {
  if (JSON.stringify(persisted) !== JSON.stringify(candidate)) {
    throw new Error('SUBPROCESS_STATE_CONFLICT: dispatch contract fields are immutable')
  }
}
