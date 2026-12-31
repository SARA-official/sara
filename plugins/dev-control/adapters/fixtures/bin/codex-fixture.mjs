#!/usr/bin/env node

const versionArguments = ['--version']
const capabilityArguments = ['--ignore-user-config', '--strict-config', 'exec', '--help']
const executionArguments = [
  '--ignore-user-config',
  '--strict-config',
  '--ask-for-approval',
  'never',
  'exec',
  '--json',
  '--sandbox',
  'read-only',
  '--color',
  'never',
]

const exactArguments = (expected) =>
  process.argv.length === expected.length + 2 &&
  expected.every((value, index) => process.argv[index + 2] === value)

if (exactArguments(versionArguments)) {
  process.stdout.write('codex-cli 0.0.0-dev503-fixture\n')
  process.exit(0)
}

if (exactArguments(capabilityArguments)) {
  process.stdout.write(
    'Codex Exec\n\nUsage: codex exec [OPTIONS] [PROMPT]\n\nOptions:\n  --json\n  --sandbox <MODE>\n  --color <COLOR>\n\nCommands:\n  resume <SESSION_ID> [PROMPT]\n'
  )
  process.exit(0)
}

const supplied = process.argv.slice(2)
const hasExecutionPrefix = executionArguments.every((value, index) => supplied[index] === value)
const start =
  hasExecutionPrefix &&
  supplied.length === executionArguments.length + 2 &&
  supplied[executionArguments.length] === '--'
const resumedSessionId =
  hasExecutionPrefix &&
  supplied.length === executionArguments.length + 4 &&
  supplied[executionArguments.length] === 'resume' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
    supplied[executionArguments.length + 1] ?? ''
  ) &&
  supplied[executionArguments.length + 2] === '--'
    ? supplied[executionArguments.length + 1]
    : undefined

if (start || resumedSessionId !== undefined) {
  const threadId = resumedSessionId ?? '0198f131-2e2d-7d03-98b0-7ab4c132483f'
  for (const event of [
    { type: 'thread.started', thread_id: threadId },
    { type: 'turn.started' },
    {
      type: 'item.completed',
      item: { id: 'item_1', type: 'agent_message', text: 'Offline fixture response.' },
    },
    {
      type: 'turn.completed',
      usage: { input_tokens: 42, cached_input_tokens: 21, output_tokens: 7 },
    },
  ]) {
    process.stdout.write(`${JSON.stringify(event)}\n`)
  }
  process.exit(0)
}

process.stderr.write('unsupported offline fixture invocation\n')
process.exit(64)
