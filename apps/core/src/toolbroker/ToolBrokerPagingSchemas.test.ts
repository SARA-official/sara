import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { exposedToolSchemas, canonicalAgentToolExecutionSchemas, toolBrokerReadInternalSchema, workspaceReadInternalSingleSchema, workspaceReadSingleSchema } from '../ai-employees/canonical/tools/schemas'

import { getCanonicalAgentToolRegistryEntry } from '../ai-employees/canonical/tools/registry'

const ref = '00000000-0000-4000-8000-000000000001'
const samples = [
  ['email', 'email_cursor', { read_mode: 'list' }],
  ['contact', 'contact_cursor', { read_mode: 'list' }],
  ['task', 'task_cursor', { read_mode: 'open_enumeration' }],
  ['note', 'note_cursor', { read_mode: 'detail', record_ref: `note:${ref}` }],
  ['document', 'document_cursor', { read_mode: 'enumeration' }],
  ['initiative', 'initiative_cursor', { read_mode: 'overview' }],
  ['company', 'company_cursor', { read_mode: 'list' }],
  ['chat', 'continuation_token', { read_mode: 'transcript', record_ref: `chat_thread:${ref}` }],
  ['knowledge', 'knowledge_cursor', { read_mode: 'search', question: 'TEST exact request' }],
  ['board', 'board_cursor', { read_mode: 'list' }],
  ['my_background_work', 'continuation_token', { read_mode: 'messages' }],
] as const

describe('B-57 paging model contracts', () => {
  it('uses the public next-only leaf in the actual registry batch and executor entry points', () => {
    const request = { domain: 'email', answer_contract: 'list', read_mode: 'list', page: 'next' }
    expect(workspaceReadSingleSchema.safeParse(request).success).toBe(true)
    expect(canonicalAgentToolExecutionSchemas.workspace_read!.safeParse(request).success).toBe(true)
    const native = getCanonicalAgentToolRegistryEntry('workspace_read').inputSchema
    const serialized = JSON.stringify(native)
    expect(serialized).toContain('"page"')
    for (const field of ['email_cursor', 'contact_cursor', 'task_cursor', 'note_cursor', 'document_cursor',
      'initiative_cursor', 'company_cursor', 'knowledge_cursor', 'board_cursor', 'continuation_token']) expect(serialized).not.toContain(field)
    expect(workspaceReadSingleSchema.safeParse({ ...request, email_cursor: 'private-position' }).success).toBe(false)
  })

  it.each(samples)('replaces the %s position with next, preserving the private reader', (domain, cursor, fields) => {
    const original = workspaceReadInternalSingleSchema.parse({ domain, answer_contract: 'list', ...fields })
    const next = exposedToolSchemas.workspace_read.safeParse({ ...original, page: 'next' })
    expect(next.success).toBe(true)
    expect(exposedToolSchemas.workspace_read.safeParse({ ...original, [cursor]: 'server-issued-position' }).success).toBe(false)
    expect(workspaceReadInternalSingleSchema.safeParse({ ...original, [cursor]: 'server-issued-position' }).success).toBe(true)
    expect(exposedToolSchemas.workspace_read.safeParse({ reads: [{ ...original, page: 'next' }] }).success).toBe(true)
  })

  it.each(['changes', 'changes_digest'])('needs the period of %s on the first page only', read_mode => {
    const read = { domain: 'current_state', answer_contract: 'list', read_mode }
    const accepts = (request: object) => [exposedToolSchemas.workspace_read.safeParse(request).success,
      exposedToolSchemas.workspace_read.safeParse({ reads: [request] }).success, workspaceReadSingleSchema.safeParse(request).success]
    expect(accepts({ ...read, page: 'next' })).toEqual([true, true, true])
    expect(accepts({ ...read, date_range: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' } })).toEqual([true, true, true])
    expect(accepts(read)).toEqual([false, false, false])
    expect(accepts({ ...read, date_range: { from: '2026-12-01T00:00:00Z' } })).toEqual([false, false, false])
    expect(accepts({ ...read, page: 'next', date_range: { from: 'yesterday' } })).toEqual([false, false, false])
    expect(workspaceReadInternalSingleSchema.safeParse(read).success).toBe(false)
  })

  it('retains Board cross-field restrictions after replacing its paging field', () => {
    for (const fields of [
      { read_mode: 'query_page' },
      { read_mode: 'list', board_id: ref },
      { read_mode: 'schema', board_id: ref, board_filter: { all: [] } },
    ]) expect(exposedToolSchemas.workspace_read.safeParse({ domain: 'board', answer_contract: 'list', ...fields, page: 'next' }).success).toBe(false)
    expect(exposedToolSchemas.workspace_read.safeParse({ domain: 'board', answer_contract: 'list', read_mode: 'schema', board_id: ref, page: 'next' }).success).toBe(true)
  })

  it('preserves broker validation and status while hiding every private position field', () => {
    const request = { capability_id: 'sara.web.research', entity: 'web', mode: 'page_read', coverage_goal: 'bounded', url: 'https://example.com', status_message: 'TEST reading the next source page' }
    expect(exposedToolSchemas.connected_system_read.safeParse({ ...request, page: 'next' }).success).toBe(true)
    for (const field of ['asset_text_cursor', 'document_cursor', 'cursor', 'read_cursor', 'after', 'events_after']) {
      expect(exposedToolSchemas.connected_system_read.safeParse({ ...request, [field]: 'server-issued-position' }).success).toBe(false)
    }
    expect(toolBrokerReadInternalSchema.safeParse({ capability_id: 'sara.web.research', entity: 'web', mode: 'page_read', coverage_goal: 'bounded', cursor: 'server-issued-position' }).success).toBe(true)
    expect(exposedToolSchemas.connected_system_read.safeParse({ ...request, mode: 'search', section: '4', page: 'next' }).success).toBe(false)
    expect(exposedToolSchemas.connected_system_read.safeParse({ capability_id: 'workspace.evidence-research', capability_version: '1.0.0', entity: 'evidence', mode: 'research', coverage_goal: 'bounded', page: 'next' }).success).toBe(false)
  })

  it('delivers the same next-only contract in exact schema discovery', () => {
    for (const name of ['workspace_read', 'connected_system_read', 'connected_system_operations_list', 'get_my_capabilities'] as const) {
      const json = JSON.stringify(z.toJSONSchema(exposedToolSchemas[name]))
      expect(json).toContain('"page"')
      for (const field of ['email_cursor', 'contact_cursor', 'task_cursor', 'note_cursor', 'document_cursor', 'knowledge_cursor', 'board_cursor', 'continuation_token', 'asset_text_cursor', 'read_cursor', 'next_cursor']) expect(json).not.toContain(field)
      expect(json).not.toContain('"cursor"')
    }
  })
})
