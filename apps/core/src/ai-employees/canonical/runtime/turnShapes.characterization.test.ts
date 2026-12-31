import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * L0 characterization: real, captured `executeCanonicalAgentLoop` turn shapes.
 *
 * Unlike the other `*.characterization.test.ts` files in this directory, these fixtures were not
 * derived from reading loop.ts — they are real `agent_session_step` / `agent_session_event` /
 * `agent_session_run` rows read read-only off the shared dev database (see
 * `__fixtures__/README.md` for exact provenance and the query used), covering the four turn shapes
 * named in the task brief: an ordinary reply, a tool-using turn, a background handoff, and a
 * failing turn. They document the loop's observable DB/event footprint as it exists today; they do
 * not exercise loop.ts code directly, so they do not substitute for the functional
 * (mutation-proven) tests elsewhere in this directory — they exist so a later slice's replay proof
 * has a real target shape to match, per the L0 deliverable in
 * docs/SARA-Agent-Management-Runtime-Spec-de-v2.1/05-CURRENT-AGENT-FILE-MAP-AND-LOOP-REFACTOR.md
 * §4 (Slice L0).
 */

const fixturesDir = path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/__fixtures__')

async function loadFixture(name: string): Promise<any> {
  const raw = await readFile(path.join(fixturesDir, name), 'utf8')
  return JSON.parse(raw)
}

describe('captured real turn shapes (L0 replay fixtures)', () => {
  it('ordinary reply: one chat_message_create step, run.completed with state completed', async () => {
    const fixture = await loadFixture('ordinary-reply.json')
    expect(fixture.steps).toHaveLength(1)
    expect(fixture.steps[0].tool_key).toBe('chat_message_create')
    expect(fixture.steps.every((s: any) => s.result_status === 'success')).toBe(true)
    const terminal = fixture.events.at(-1)
    expect(terminal.event_type).toBe('run.completed')
    expect(terminal.state).toBe('completed')
  })

  it('tool-using turn: a non-reply tool step precedes the chat_message_create step, both successful', async () => {
    const fixture = await loadFixture('tool-using-reply.json')
    expect(fixture.steps).toHaveLength(2)
    expect(fixture.steps[0].tool_key).not.toBe('chat_message_create')
    expect(fixture.steps.at(-1).tool_key).toBe('chat_message_create')
    expect(fixture.steps.every((s: any) => s.result_status === 'success')).toBe(true)
  })

  it('background handoff: terminal run.completed carries status_key completed but nested state yielded', async () => {
    const fixture = await loadFixture('background-handoff.json')
    const terminal = fixture.events.at(-1)
    expect(terminal.event_type).toBe('run.completed')
    expect(terminal.status_key).toBe('completed')
    // HISTORICAL SHAPE, and deliberately left as captured. This row was really written this way:
    // until plan item 7.4 the nested `state` was the *only* field distinguishing a background
    // handoff from an ordinary finish at the run-event level, so a reviewer reading only
    // `event_type` or `status_key` conflated the two fixture files as identical outcomes. That is
    // the defect 7.4 fixed. Runs from that change onward emit `run.yielded` at the top level; this
    // fixture is not rewritten, because rewriting a captured row would fabricate history.
    expect(terminal.state).toBe('yielded')
    expect(fixture.steps.some((s: any) => s.tool_key === 'connected_system_read')).toBe(true)
  })

  it('failing turn: terminal event is run.failed, not run.completed, and the failing iteration writes no step row', async () => {
    const fixture = await loadFixture('failing-turn.json')
    const terminal = fixture.events.at(-1)
    expect(terminal.event_type).toBe('run.failed')
    expect(terminal.state).toBe('failed')
    expect(terminal.retryable).toBe(false)
    // Step count reflects only the successful iteration before the failure; the failing iteration
    // (the model call that timed out) produced zero step rows.
    const stepCompletedEvents = fixture.events.filter((e: any) => e.event_type === 'step.completed')
    expect(stepCompletedEvents).toHaveLength(fixture.steps.length)
  })

  it('all four captured shapes emit exactly one terminal run-level event', async () => {
    const fixtures = await Promise.all(
      [
        'ordinary-reply.json',
        'tool-using-reply.json',
        'background-handoff.json',
        'failing-turn.json',
      ].map(loadFixture)
    )
    for (const fixture of fixtures) {
      const terminalEvents = fixture.events.filter(
        (e: any) =>
          e.event_type === 'run.completed' ||
          e.event_type === 'run.failed' ||
          e.event_type === 'run.yielded'
      )
      expect(terminalEvents).toHaveLength(1)
    }
  })
})
