import { writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../tools/executor', () => ({ executeCanonicalAgentTool: vi.fn() }))
import { canonicalAgentMailRoutineAdapter, canonicalAgentRoutineAdapter } from './adapter'
import { splitCanonicalPromptForHistory } from '../shared/promptFrame'

const ownerText = '  Draft a reply when the incoming mail asks a question.\n'
const context: any = {
  tenantId: '11111111-1111-4111-8111-111111111111', loadedAt: new Date('2026-11-16T12:00:00Z'),
  agent: { name: 'SARA' }, currentInteraction: { id: 'profile', user_id: 'owner' },
  mailMessageId: '55555555-5555-4555-8555-555555555555',
  routine: { name: 'Mail routine', text: ownerText, plannedAt: null, lastRun: null, runKind: 'main', preparation: null, origin: null },
}

describe('9.7 mail routine adapter', () => {
  it('offers the mail routine writers and no sending or B comment tool', () => {
    const names = canonicalAgentMailRoutineAdapter.getToolDefinitions(context).map(tool => tool.name)
    expect(names).toContain('email_draft_create')
    expect(names).toContain('task_create')
    expect(names).not.toContain('email_draft_review_comment')
    expect(names.filter(name => /send|approve|release/.test(name))).toEqual([])
  })

  it('carries the exact owner text, mail reference and English draft-only frame', () => {
    const prompt = canonicalAgentMailRoutineAdapter.renderPrompt({ context })
    expect(prompt).toContain(`email_message:${context.mailMessageId}`)
    expect(prompt).toContain('Never send a message')
    expect(canonicalAgentMailRoutineAdapter.buildInitialTranscript(context, '', null)).toEqual([{ role: 'user', content: ownerText }])
    const parts = splitCanonicalPromptForHistory(prompt)
    expect(parts.prefix).not.toContain(context.mailMessageId)
    expect(parts.context).toContain(context.mailMessageId)
    // Optional offline evidence: actual renderer and provider-safe tool definitions; no model/network.
    if (process.env.MAIL_ROUTINE_WIRE_PATH) writeFileSync(process.env.MAIL_ROUTINE_WIRE_PATH, JSON.stringify({
      _meta: { kind: 'mail_routine', tenant: 'synthetic', source: '9.7 S3 actual adapter renderer, offline only' },
      messages: [{ role: 'system', content: parts.prefix }, { role: 'system', content: parts.context },
        ...canonicalAgentMailRoutineAdapter.buildInitialTranscript(context, '', null)],
      tools: canonicalAgentMailRoutineAdapter.getToolDefinitions(context).map(tool => ({
        name: tool.name, description: tool.description, parameters: tool.inputSchema,
      })),
    }, null, 2))
  })
})

describe('9.28 routine broker surface', () => {
  it('offers broker reads only to a ready non-mail routine', () => {
    const ready = { toolBrokerHarnessReady: true, toolBrokerConnectorReadsReady: true }
    const ordinary = { ...context, mailMessageId: undefined, tool_capabilities: ready }
    const names = canonicalAgentRoutineAdapter.getToolDefinitions(ordinary).map(tool => tool.name)
    for (const name of ['connected_system_read', 'connected_result_read', 'connected_system_operations_list']) expect(names).toContain(name)
    const unavailable = canonicalAgentRoutineAdapter.getToolDefinitions({ ...ordinary, tool_capabilities: { ...ready, toolBrokerHarnessReady: false } }).map(tool => tool.name)
    for (const name of ['connected_system_read', 'connected_result_read', 'connected_system_operations_list']) expect(unavailable).not.toContain(name)
    const mail = canonicalAgentMailRoutineAdapter.getToolDefinitions({ ...context, tool_capabilities: ready }).map(tool => tool.name)
    for (const name of ['connected_system_read', 'connected_result_read', 'connected_system_operations_list']) expect(mail).not.toContain(name)
  })
})
