import type { BridgeCommand } from '@sara/dev-control/bridge'

export const CODEX_EXECUTABLE = '/usr/local/bin/codex'
export const CODEX_FIXTURE_VERSION = '0.0.0-dev503-fixture'
export const CODEX_CAPABILITY_ARGUMENTS = Object.freeze([
  '--ignore-user-config',
  '--strict-config',
  'exec',
  '--help',
])
export const CODEX_FIXTURE_EXECUTABLE_SHA256 =
  'c8795f799fa87741eb400ff47cb5bd941e6e88e9483d9c07025717f6e9ca216e'
export const CODEX_FIXTURE_VERSION_OUTPUT_SHA256 =
  'cfdfd96d366533ba0f1d2e99f96b1e37e7130690393e5cebec57a074235ed979'
export const CODEX_FIXTURE_HELP_SHA256 =
  '513864576f5e83bf1c05734a5e0c45a402b3e5df730430015618f079da5046bd'

const CODEX_GLOBAL_ARGUMENTS = Object.freeze([
  '--ignore-user-config',
  '--strict-config',
  '--ask-for-approval',
  'never',
])

const CODEX_EXEC_ARGUMENTS = Object.freeze([
  'exec',
  '--json',
  '--sandbox',
  'read-only',
  '--color',
  'never',
])

export const codexArguments = (command: BridgeCommand): readonly string[] => {
  if (command.engine !== 'codex') throw new Error('Codex command required')
  if (command.type === 'adapter.probe') return Object.freeze(['--version'])
  if (command.type === 'session.start') {
    return Object.freeze([
      ...CODEX_GLOBAL_ARGUMENTS,
      ...CODEX_EXEC_ARGUMENTS,
      '--',
      command.objective,
    ])
  }
  return Object.freeze([
    ...CODEX_GLOBAL_ARGUMENTS,
    ...CODEX_EXEC_ARGUMENTS,
    'resume',
    command.sessionId,
    '--',
    command.message,
  ])
}
