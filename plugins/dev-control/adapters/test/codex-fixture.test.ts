import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseCodexExecJsonlV1 } from '../src/codex-events.js'

const fixtureExecutable = resolve(__dirname, '../fixtures/bin/codex-fixture.mjs')
const fixture = (name: string) => readFileSync(resolve(__dirname, '../fixtures', name), 'utf8')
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
] as const

const runFixture = (args: readonly string[]) =>
  execFileSync(process.execPath, [fixtureExecutable, ...args], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { LANG: 'C.UTF-8' },
    timeout: 5_000,
    windowsHide: true,
  })

describe('package-owned offline Codex parser fixture', () => {
  it('emits the exact recorded version and help evidence without provider access', () => {
    expect(runFixture(['--version'])).toBe(fixture('codex-version.txt'))
    expect(runFixture(['--ignore-user-config', '--strict-config', 'exec', '--help'])).toBe(
      fixture('codex-capabilities.txt')
    )
  })

  it('emits and parses only LF-terminated JSONL for the fixed headless arguments', () => {
    const cwd = resolve(__dirname, '..')
    const stdout = runFixture([...executionArguments, '--', 'offline fixture request'])
    expect(
      parseCodexExecJsonlV1(stdout, {
        cwd,
        engineVersion: '0.0.0-dev503-fixture',
      })
    ).toEqual([
      {
        type: 'session.started',
        sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f',
        engineVersion: '0.0.0-dev503-fixture',
        cwd,
      },
      { type: 'turn.started', sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f' },
      {
        type: 'turn.completed',
        sessionId: '0198f131-2e2d-7d03-98b0-7ab4c132483f',
        usage: { inputTokens: 42, cachedInputTokens: 21, outputTokens: 7 },
      },
    ])
  })

  it('binds resumed output to the exact requested session identifier', () => {
    const sessionId = '0198f131-2e2d-7d03-98b0-7ab4c1324840'
    const stdout = runFixture([
      ...executionArguments,
      'resume',
      sessionId,
      '--',
      'offline continuation',
    ])
    expect(
      parseCodexExecJsonlV1(stdout, {
        cwd: resolve(__dirname, '..'),
        engineVersion: '0.0.0-dev503-fixture',
        sessionId,
      })[0]
    ).toMatchObject({ type: 'session.started', sessionId })
  })

  it('rejects unknown prose events, duplicate members, BOM drift, and incomplete framing', () => {
    const expected = {
      cwd: resolve(__dirname, '..'),
      engineVersion: '0.0.0-dev503-fixture',
    }
    const exact = fixture('codex-exec-success.jsonl')
    expect(() => parseCodexExecJsonlV1(fixture('codex-exec-unknown.jsonl'), expected)).toThrow(
      'event type is unsupported'
    )
    expect(() => parseCodexExecJsonlV1(exact.trimEnd(), expected)).toThrow('LF-terminated')
    expect(() => parseCodexExecJsonlV1(`\uFEFF${exact}`, expected)).toThrow('not valid NDJSON')
    expect(() =>
      parseCodexExecJsonlV1(
        exact.replace('"type":"turn.started"', '"type":"turn.started","type":"turn.started"'),
        expected
      )
    ).toThrow('not valid NDJSON')
    expect(() =>
      parseCodexExecJsonlV1(
        exact.replace('"cached_input_tokens":21', '"cached_input_tokens":43'),
        expected
      )
    ).toThrow('cached input tokens exceed')
  })
})
