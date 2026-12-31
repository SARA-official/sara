#!/usr/bin/env node

const argv = process.argv.slice(2)
const version = '0.0.0-dev502-fixture'

if (argv.length === 1 && argv[0] === '--version') {
  process.stdout.write(`Claude Code ${version}\n`)
  process.exit(0)
}

if (argv.length === 1 && argv[0] === '--help') {
  process.stdout.write(
    [
      'Claude Code DEV-502 recorded fixture',
      '  --print',
      '  --output-format stream-json',
      '  --verbose',
      '  --resume <session-id>',
      '  --',
      '',
    ].join('\n')
  )
  process.exit(0)
}

let sessionId = 'fixture-session-start'
let expectedPrefix = ['--print', '--output-format', 'stream-json', '--verbose', '--']
if (argv[0] === '--resume') {
  sessionId = argv[1] ?? ''
  expectedPrefix = [
    '--resume',
    sessionId,
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--',
  ]
}
if (
  argv.length !== expectedPrefix.length + 1 ||
  expectedPrefix.some((value, index) => argv[index] !== value) ||
  argv.at(-1)?.length === 0
) {
  process.stderr.write('unsupported fixture invocation\n')
  process.exit(64)
}

const events = [
  {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    model: 'fixture-model-v1',
    claude_code_version: version,
  },
  {
    type: 'assistant',
    session_id: sessionId,
    message: { id: 'fixture-message-1', role: 'assistant', stop_reason: 'end_turn' },
  },
  {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    is_error: false,
    duration_ms: 7,
    num_turns: 1,
  },
]
process.stdout.write(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
