import { describe, expect, it, vi } from 'vitest'
vi.mock('./ChatNoteService', () => ({ ChatNoteService: class {} }))
import { chatMemoryItems, compactChatMemory } from '../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import { descriptionMap } from '../../ai-employees/canonical/tools/metadata'
import { formatProactiveWakeText, pinnedProactiveWakeText } from '../ProactiveWakeText'
const notes = Array.from({ length: 8 }, (_, i) => ({ unit_id: `note-${i}`, text: 'Original quote\n'.repeat(50) + i,
  author: 'sara', thread_id: 'thread', instruction_authority: false, foreign_content_read_or_not_excluded: true }))
const notebook = { status: 'available', complete: true, omitted_count: 0, notes }
describe('1.64 notebook in dynamic prompt tails', () => {
  it('retains every full notebook line', () => {
    const memory = { source: { thread_id: 'thread', actor_user_id: 'owner' }, rule_representations: { notebook } }
    const items = chatMemoryItems(memory)
    expect(items).toHaveLength(8)
    expect(items[0]).toMatchObject({ part: 'chat_notes', line: expect.stringContaining(notes[0]!.text) })
    const compact = compactChatMemory(memory)
    expect(compact.items.filter((i: any) => i.part === 'chat_notes')).toHaveLength(8)
    expect(compact.coverage.chat_notes).toMatchObject({ shown: 8, of: 8 })
    expect(compact.budget).toBeUndefined()
    expect(compact.scratchpad_contract).toContain("your own scratchpad, not the user's notes (/notes)")
    const previous = new Map(items.map(i => [i.ref, i]))
    expect(compactChatMemory({ ...memory, rule_representations: { notebook: { ...notebook, notes: notes.slice(1) } } }, previous).removed).toEqual(['note-0'])
  })
  it('stores external note origins outside the full statement line', () => {
    const note = { ...notes[0]!, sources: { sources: [
      { object_type: 'task', object_id: 'task-1' }, { object_type: 'chat_turn', object_id: 'turn-1' },
    ] } }
    const items = chatMemoryItems({ rule_representations: { notebook: { ...notebook, notes: [note] } } })
    expect(items[0]).toMatchObject({ part: 'chat_notes', line: expect.stringContaining(note.text), origins: ['task:task-1'] })
    expect(items[0]!.line).not.toContain('task:task-1')
  })
  it('keeps the wake prefix stable and leaves old pinned versions byte-identical', () => {
    const details = { trigger: 'heartbeat', deltas: [], time_zone: 'UTC', local_time: 'today' }
    const before = formatProactiveWakeText(details)
    const after = formatProactiveWakeText({ ...details, chat_notebook: notebook })
    expect(after.split('Your own scratchpad')[0]!.trimEnd()).toBe(before.split('Owner wake instruction')[0]!.trimEnd())
    for (const note of notes) expect(after).toContain(note.text)
    expect(after).toContain('instruction_authority=false')
    expect(after).toContain("your own scratchpad, not the user's notes (/notes)")
    expect(descriptionMap.memory_commit).toContain("your own scratchpad, not the user's notes (/notes)")
    for (const version of [1,2,3,4]) expect(pinnedProactiveWakeText({ proactive_format_version: version,
      proactive_instruction_text: 'exact old pin' })).toBe('exact old pin')
  })
})

describe('10.57 wake notebook projection', () => {
  it('shows only the newest 20 full note texts without provenance and preserves the reader input', () => {
    const notes = Array.from({ length: 74 }, (_, i) => ({ unit_id: `note-${i}`,
      text: `Note ${i}: original quote\n${'detail '.repeat(100)}`,
      observed_at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      sources: { provenance: 'PRIVATE LINEAGE'.repeat(200) } }))
    const notebook = { status: 'available', complete: true, thread_id: 'thread', notes }
    const original = JSON.stringify(notebook)
    const wake = formatProactiveWakeText({ time_zone: 'UTC', chat_notebook: notebook })
    expect(wake).toContain('Showing the newest 20 of 74 returned notes')
    for (const note of notes.slice(54)) expect(wake).toContain(note.text)
    for (const note of notes.slice(0, 54)) expect(wake).not.toContain(note.text)
    expect(wake.indexOf(notes[73]!.text)).toBeLessThan(wake.indexOf(notes[54]!.text))
    expect(wake).toContain(notes[73]!.observed_at)
    expect(wake).not.toContain('PRIVATE LINEAGE')
    expect(wake).not.toContain('"unit_id"')
    expect(wake).toContain('chat_thread:thread')
    expect(wake.length).toBeLessThanOrEqual(60_000)
    expect(JSON.stringify(notebook)).toBe(original)
  })
  it('reports unavailable and partial notebook coverage without claiming an empty complete notebook', () => {
    const wake = formatProactiveWakeText({ chat_notebook: { status: 'unavailable', complete: false,
      notes: [], limitations: ['CHAT_NOTE_READER_UNAVAILABLE'] } })
    expect(wake).toContain('Scratchpad coverage: unavailable; partial or unavailable')
    expect(wake).toContain('CHAT_NOTE_READER_UNAVAILABLE')
    expect(wake).toContain('Unavailable or partial coverage does not mean the scratchpad is empty')
  })
})
