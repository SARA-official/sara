import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Regression guard for the chat foreground budget (`waitForCanonicalAgentChatReply`'s
 * `params.timeoutMs` default, in `stream.ts`, currently the `const timeoutMs = params.timeoutMs
 * ?? 180_000` line).
 *
 * This value drifted once, silently: commit 55f151b5f ("fix(reliability): recover tenant
 * workflows and containment", 2026-07-21 20:45:21) cut it from `180_000` to `25_000`. The commit
 * body is empty — no stated reason — and a commit about tenant containment silently redefined
 * when an ordinary chat turn is pushed to the background. At 25s, every tool-using turn crossed
 * that boundary, and nobody noticed for four weeks.
 *
 * Decided 2026-08-19: flat back to `180_000`, no special case for Evidence Research or
 * anything else. The background-handoff rule exists *because* long-running work like Evidence
 * Research needs somewhere to go — the budget itself does not need to special-case that; it is
 * meant to be generous for an ordinary foreground turn.
 *
 * If this test is failing because you changed the default: that is an owner decision, not a
 * routine tuning knob. Get the ruling recorded (as this comment records the 2026-08-19 one)
 * before changing the assertion below.
 */
describe('chat foreground budget (waitForCanonicalAgentChatReply)', () => {
  it('defaults params.timeoutMs to 180000ms, not the silently-drifted 25000ms', () => {
    const source = readFileSync(join(__dirname, 'stream.ts'), 'utf8')
    const match = source.match(/const timeoutMs = params\.timeoutMs \?\? (\d[\d_]*)/)

    expect(
      match,
      'Could not find `const timeoutMs = params.timeoutMs ?? <default>` in stream.ts — ' +
        'this guard is pinned to that exact line and needs updating if the code moved, not deleting.'
    ).not.toBeNull()

    const defaultMs = Number(match![1].replace(/_/g, ''))

    expect(
      defaultMs,
      `The chat foreground budget default is ${defaultMs}ms, not the owner-ruled 180000ms. ` +
        'This exact value drifted once already — silently cut from 180_000 to 25_000 in commit ' +
        '55f151b5f with an empty commit body, and went unnoticed for four weeks (every ' +
        'tool-using turn was crossing the background-handoff boundary at 25s). Restoring or ' +
        'changing this number again is an owner decision, not something to "fix" here without ' +
        'that decision being recorded first.'
    ).toBe(180_000)
  })
})
