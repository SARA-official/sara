import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import { CANONICAL_ACTION_CLASSES, metadataMap } from './metadata'

describe('9.9 descriptive action classes', () => {
  it('classifies every native tool, including every read-only tool as H1', () => {
    expect(new Set(CANONICAL_ACTION_CLASSES).size).toBe(13)
    for (const [name, metadata] of Object.entries(metadataMap)) {
      expect(CANONICAL_ACTION_CLASSES, name).toContain(metadata.action_class)
      if (!metadata.side_effects) expect(metadata.action_class, name).toBe('H1')
    }
  })

  it('also classifies every actual Chat registry entry, including registry-only writes', async () => {
    const { canonicalAgentToolRegistryEntries } = await import('./registry')
    const chat = canonicalAgentToolRegistryEntries.filter(entry => entry.scopes.includes('chat'))
    expect(chat.length).toBeGreaterThan(0)
    for (const entry of chat) {
      expect(CANONICAL_ACTION_CLASSES, entry.name).toContain(entry.metadata.action_class)
      if (!entry.metadata.side_effects) expect(entry.metadata.action_class, entry.name).toBe('H1')
    }
  })

  it('distinguishes drafts, proposals, work, internal changes, notifications and deletion', () => {
    expect(metadataMap.note_create.action_class).toBe('H2')
    expect(metadataMap.connected_change_propose.action_class).toBe('H3')
    expect(metadataMap.email_draft_create.action_class).toBe('H4')
    expect(metadataMap.task_create.action_class).toBe('H5')
    expect(metadataMap.crm_contact_update.action_class).toBe('H6')
    expect(metadataMap.evidence_research_start.action_class).toBe('H8')
    expect(metadataMap.calendar_event_create.action_class).toBe('H10')
    expect(metadataMap.uconnector_connection_action.action_class).toBe('H12')
    expect(metadataMap.task_delete.action_class).toBe('H13')
  })

  it('keeps the classification descriptive and out of the catalog/prompt effect projection', () => {
    const catalog = readFileSync(new URL('../catalog/capabilityCatalog.ts', import.meta.url), 'utf8')
    expect(catalog).toContain("effect: tool.metadata.side_effects ? 'write_internal' : 'read'")
    expect(catalog).not.toContain('action_class')
    expect(Object.hasOwn(metadataMap, 'email_draft_send')).toBe(false)
  })
})
