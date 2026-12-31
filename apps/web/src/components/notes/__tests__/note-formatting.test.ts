import { describe, expect, it } from 'vitest'
import {
  editableTitleFromLegacyNote,
  extractAutoTitle,
  noteMetaLine,
  previewLine,
  sortNotesList,
  toNoteSummary,
} from '../lib/note-formatting'
import type { Note, NoteDetail } from '@/lib/api/notes'
import {
  executeVisualCommand,
  insertMarkdownCodeBlock,
  insertMarkdownHorizontalRule,
  readVisualToolbarState,
  toggleOrderedMarkdownLine,
  toggleMarkdownSelectionStyle,
  toggleBlockquoteMarkdownLine,
  toggleTaskMarkdownLine,
  toggleUnorderedMarkdownLine,
} from '../lib/editor/formatting'
import { transformSelectedMarkdownLines } from '../lib/editor/selection'

const baseNote = (overrides: Partial<Note> = {}): Note => ({
  id: 'note-id',
  tenant_id: 'tenant-id',
  owner_id: 'owner-id',
  title: 'Note',
  status: 'active',
  pinned: false,
  note_folder_id: null,
  current_asset_id: null,
  current_asset_version_id: null,
  current_version_number: 1,
  preview_text: null,
  word_count: 0,
  created_at: '2026-09-12T10:00:00.000Z',
  updated_at: '2026-09-12T10:00:00.000Z',
  deleted_at: null,
  ...overrides,
})

describe('note formatting helpers', () => {
  it('keeps legacy title compatibility semantics', () => {
    expect(editableTitleFromLegacyNote('Untitled note')).toBe('')
    expect(editableTitleFromLegacyNote('Untitled note', true)).toBe('Untitled note')
    expect(editableTitleFromLegacyNote('Quarterly planning')).toBe('Quarterly planning')
  })

  it('derives a title from the first meaningful markdown line', () => {
    expect(extractAutoTitle('\n## Quarterly planning\n\nDetails')).toBe('Quarterly planning')
    expect(extractAutoTitle('- [ ] Follow up with team\n')).toBe('Follow up with team')
    expect(extractAutoTitle('Quarterly planning. More detail')).toBe('Quarterly planning')
  })

  it('renders note preview and metadata fallbacks', () => {
    const note = baseNote({ preview_text: '  First paragraph  ', word_count: 12, version_count: 3 })
    expect(previewLine(note)).toBe('First paragraph')
    expect(noteMetaLine(note, 'en', 'UTC')).toContain('v3 · 12 words')
    expect(previewLine(baseNote())).toBe('No preview')
  })

  it('uses the display language and time zone for the catalog day', () => {
    const note = baseNote({ updated_at: '2026-12-29T23:30:00Z' })
    expect(noteMetaLine(note, 'de', 'Europe/Vienna', () => '0 Wörter')).toBe('30.12. · v1 · 0 Wörter')
    expect(noteMetaLine(note, 'en', 'UTC')).toBe('29/12 · v1 · 0 words')
  })

  it('sorts pinned notes first and does not mutate the input list', () => {
    const older = baseNote({ id: 'older', updated_at: '2026-09-10T10:00:00.000Z' })
    const pinned = baseNote({ id: 'pinned', pinned: true, updated_at: '2026-09-01T10:00:00.000Z' })
    const newer = baseNote({ id: 'newer', updated_at: '2026-09-12T10:00:00.000Z' })
    const notes = [older, pinned, newer]

    expect(sortNotesList(notes).map((note) => note.id)).toEqual(['pinned', 'newer', 'older'])
    expect(notes.map((note) => note.id)).toEqual(['older', 'pinned', 'newer'])
  })

  it('projects detail data into a list summary', () => {
    const detail = {
      ...baseNote({ title: 'Detail' }),
      folder: null,
      links: [
        {
          id: 'link-id',
          tenant_id: 'tenant-id',
          note_id: 'note-id',
          entity_type: 'contact',
          entity_id: 'contact-id',
          link_type: 'related',
          created_by: 'user',
          confidence_score: null,
          created_at: '2026-09-12T10:00:00.000Z',
        },
      ],
      versions: [],
      version_total: 4,
    } satisfies NoteDetail

    expect(toNoteSummary(detail)).toMatchObject({
      title: 'Detail',
      link_count: 1,
      version_count: 4,
    })
  })

  it('returns no toolbar state when no visual editor is mounted', () => {
    expect(readVisualToolbarState(null)).toBeNull()
  })

  it('does not execute a visual command without a mounted editor', () => {
    expect(executeVisualCommand(null, 'bold')).toBeNull()
  })

  it('preserves list indentation while toggling markdown list lines', () => {
    expect(toggleUnorderedMarkdownLine('  1. item')).toBe('  - item')
    expect(toggleUnorderedMarkdownLine('  - item')).toBe('  item')
    expect(toggleOrderedMarkdownLine('  - item')).toBe('  1. item')
    expect(toggleOrderedMarkdownLine('  1. item')).toBe('  item')
    expect(toggleTaskMarkdownLine('  - item')).toBe('  - [ ] item')
    expect(toggleTaskMarkdownLine('  - [x] item')).toBe('  - item')
  })

  it('wraps and unwraps markdown selections while preserving the inner selection', () => {
    expect(toggleMarkdownSelectionStyle('hello world', 6, 11, '**', '**')).toEqual({
      value: 'hello **world**',
      selectionStart: 8,
      selectionEnd: 13,
    })
    expect(toggleMarkdownSelectionStyle('hello **world**', 6, 15, '**', '**')).toEqual({
      value: 'hello world',
      selectionStart: 6,
      selectionEnd: 11,
    })
    expect(toggleMarkdownSelectionStyle('hello world', 6, 6, '`', '`')).toEqual({
      value: 'hello ``world',
      selectionStart: 7,
      selectionEnd: 7,
    })
  })

  it('inserts markdown block elements without losing surrounding text', () => {
    expect(insertMarkdownHorizontalRule('before\nafter', 6)).toBe('before\n---\n\nafter')
    expect(insertMarkdownHorizontalRule('before', 6)).toBe('before\n---\n')
    expect(insertMarkdownCodeBlock('before after', 7, 12)).toBe('before ```\nafter\n```')
    expect(insertMarkdownCodeBlock('before', 6, 6)).toBe('before```\n\n```')
  })

  it('toggles blockquote markers while preserving indentation', () => {
    expect(toggleBlockquoteMarkdownLine('  paragraph')).toBe('  > paragraph')
    expect(toggleBlockquoteMarkdownLine('  > paragraph')).toBe('  paragraph')
  })

  it('transforms complete markdown lines around a partial selection', () => {
    expect(
      transformSelectedMarkdownLines('one\ntwo\nthree', { start: 1, end: 6 }, (line) => '> ' + line)
    ).toBe('> one\n> two\nthree')
  })
})
