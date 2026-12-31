import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseClaudeStructuredStreamV1 } from '../src/claude-events.js'

const fixtureExecutable = resolve(__dirname, '../fixtures/bin/claude-fixture.mjs')
const fixture = (name: string) => readFileSync(resolve(__dirname, '../fixtures', name), 'utf8')
const runFixture = (args: readonly string[], cwd = resolve(__dirname, '..')) =>
  execFileSync(process.execPath, [fixtureExecutable, ...args], {
    cwd,
    encoding: 'utf8',
    env: { LANG: 'C.UTF-8' },
    timeout: 5_000,
    windowsHide: true,
  })

describe('package-owned offline Claude Code parser fixture', () => {
  it('emits the exact recorded version and help evidence without provider access', () => {
    expect(runFixture(['--version'])).toBe(fixture('claude-version.txt'))
    expect(runFixture(['--help'])).toBe(fixture('claude-help.txt'))
  })

  it('emits and parses only the fixed structured lifecycle transport', () => {
    const cwd = resolve(__dirname, '..')
    const stdout = runFixture(
      ['--print', '--output-format', 'stream-json', '--verbose', '--', 'offline fixture request'],
      cwd
    )

    expect(
      parseClaudeStructuredStreamV1(stdout, {
        cwd,
        engineVersion: '0.0.0-dev502-fixture',
      })
    ).toEqual([
      {
        type: 'session.started',
        sessionId: 'fixture-session-start',
        cwd,
        model: 'fixture-model-v1',
        engineVersion: '0.0.0-dev502-fixture',
      },
      {
        type: 'turn.observed',
        sessionId: 'fixture-session-start',
        messageId: 'fixture-message-1',
        stopReason: 'end_turn',
      },
      {
        type: 'session.completed',
        sessionId: 'fixture-session-start',
        durationMs: 7,
        turnCount: 1,
      },
    ])
  })

  it('binds continuation output to the exact requested session', () => {
    const cwd = resolve(__dirname, '..')
    const sessionId = 'fixture-session-resume'
    const stdout = runFixture(
      [
        '--resume',
        sessionId,
        '--print',
        '--output-format',
        'stream-json',
        '--verbose',
        '--',
        'offline continuation',
      ],
      cwd
    )
    expect(
      parseClaudeStructuredStreamV1(stdout, {
        cwd,
        engineVersion: '0.0.0-dev502-fixture',
        sessionId,
      })[0]
    ).toMatchObject({ type: 'session.started', sessionId })
  })

  it('rejects unknown prose events, duplicate members, drift, and incomplete framing', () => {
    const cwd = resolve(__dirname, '..')
    const exact = fixture('claude-stream-success.ndjson').split('<ROOT>').join(cwd)
    const unknown = fixture('claude-stream-unknown-event.ndjson').split('<ROOT>').join(cwd)
    const parse = (stdout: string) =>
      parseClaudeStructuredStreamV1(stdout, {
        cwd,
        engineVersion: '0.0.0-dev502-fixture',
      })

    expect(() => parse(unknown)).toThrow('event type is unsupported')
    expect(() => parse(exact.trimEnd())).toThrow('LF-terminated')
    expect(() => parse(`\uFEFF${exact}`)).toThrow('not valid NDJSON')
    expect(() =>
      parse(exact.replace('"type":"system"', '"type":"system","type":"system"'))
    ).toThrow('not valid NDJSON')
    expect(() => parse(exact.replace('"num_turns":1', '"num_turns":2'))).toThrow(
      'turn count does not match'
    )
  })
})
