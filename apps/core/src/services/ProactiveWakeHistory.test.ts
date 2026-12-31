import { describe, expect, it } from 'vitest'
import { parseProactiveWakeHistory, renderProactiveWakeHistory, type ProactiveWakeReference } from './ProactiveWakeText'

function wake(i: number): ProactiveWakeReference {
  return { type: 'proactive_wake_reference', wake_id: String(i), at: new Date(i * 1000).toISOString(),
    outcome: 'completed', message_ref: 'chat_message:' + i, run_ref: null, instruction_authority: false }
}

describe('Wake history across checkpoints', () => {
  it('carries the exact count, range and reading path forward without counting a visible wake twice', () => {
    const first = parseProactiveWakeHistory(renderProactiveWakeHistory(null, Array.from({ length: 14 }, (_, i) => wake(i)))!)!
    expect(first.earlier).toMatchObject({ count: 2, from: wake(0).at, to: wake(1).at })
    const next = parseProactiveWakeHistory(renderProactiveWakeHistory(first, [wake(13), wake(15), wake(14)])!)!
    expect(next.earlier).toMatchObject({ count: 4, from: wake(0).at, to: wake(3).at })
    expect(next.earlier?.read).toContain('continuation_token')
    expect(next.wakes).toEqual(Array.from({ length: 12 }, (_, i) => wake(i + 4)))
    expect(parseProactiveWakeHistory(renderProactiveWakeHistory(next, [])!)).toEqual(next)
  })

  it('reads legacy lines and rejects a malformed older range or missing access path as a whole', () => {
    const legacy = { type: 'proactive_wake_history', instruction_authority: false, wakes: [wake(2)] }
    expect(parseProactiveWakeHistory(JSON.stringify(legacy))).toEqual(legacy)
    const earlier = { count: 1, from: wake(1).at, to: wake(1).at, read: 'read' }
    for (const change of [{ count: 0 }, { count: 1.5 }, { read: '' }, { from: 'invalid' }]) {
      expect(parseProactiveWakeHistory(JSON.stringify({ ...legacy, earlier: { ...earlier, ...change } }))).toBeNull()
    }
  })
})
