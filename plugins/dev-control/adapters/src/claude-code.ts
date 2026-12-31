import type { BridgeCommand } from '@sara/dev-control/bridge'

export const CLAUDE_CODE_EXECUTABLE = '/usr/local/bin/claude'
export const CLAUDE_FIXTURE_VERSION = '0.0.0-dev502-fixture'
export const CLAUDE_CAPABILITY_ARGUMENTS = Object.freeze(['--help'])
export const CLAUDE_FIXTURE_EXECUTABLE_SHA256 =
  'e5589856b10f8946919d9853667a491d71c8be2ed64b9d7f55fd6d822f4b12ce'
export const CLAUDE_FIXTURE_VERSION_OUTPUT_SHA256 =
  '885d7766d836e17f566a7e7939d3521c76e06bd2fa7204f61492a7c097d67758'
export const CLAUDE_FIXTURE_HELP_SHA256 =
  '4101bd21cec6abcedfaef9fcc897e7fbdfb080f5a7f69844579d0be2845bc14f'

export const claudeCodeArguments = (command: BridgeCommand): readonly string[] => {
  if (command.engine !== 'claude_code') throw new Error('Claude Code command required')
  if (command.type === 'adapter.probe') return Object.freeze(['--version'])
  if (command.type === 'session.start') {
    return Object.freeze([
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      command.objective,
    ])
  }
  return Object.freeze([
    '--resume',
    command.sessionId,
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--',
    command.message,
  ])
}
