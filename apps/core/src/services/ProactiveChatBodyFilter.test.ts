import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { renderCanonicalAgentChatPrompt } from '../ai-employees/canonical/sources/chat/prompt'
import { proactivePrompt, type ProactiveRunSnapshot } from './ProactivePolicy'
import { PROACTIVE_BACKGROUND_RULES, PROACTIVE_TOOL_RULES, PROACTIVE_WORKING_RULES } from './ProactiveWorkingRules'
import { splitCanonicalPromptForHistory } from '../ai-employees/canonical/sources/shared/promptFrame'

// Measured before this change on base 694b52b82b; raw BEFORE.json records the full render.
const BEFORE_CHAT_SHA256 = '2165b80dcf39edeea700e4a804a51f630d087b76435f64876fff24d5bea8fed6'
const context: any = {
  loadedAt: new Date('2026-10-17T10:00:00Z'), currentInteraction: null, agent: null,
  transcript_messages: [], user_language: { primary_language: 'de', ui_locale: 'en' },
  mail_source_identities: [], uconnector_connections: [], selected_tool_hints: [], chat_uploads: [],
  tool_broker_manifest: { capabilities: [] },
  owner_system_prompt_prefix: '<owner_authored_system_prompts>Fixture owner voice.</owner_authored_system_prompts>\n',
}
const snapshot: ProactiveRunSnapshot = {
  schema: 'sara.proactive.run.v1', user_id: '18dc33a9-818a-44db-ad9f-5734de4dc306',
  config_revision: 6, hash: 'fixture-hash', source_turn_id: '91800000-0000-4000-8000-000000000001',
  system_prompt: 'TEST 9.18 background fixture.', model: 'deepseek-flash', tool_denylist: [],
}
const phrases = ['MAIN executes the request', 'chat_message_create ends execution', 'Final reply fields',
  'right here in chat', 'current_human_message', 'one visible final', 'Shared SARA voice', '# Identity']
const cases: readonly (readonly [string, ProactiveRunSnapshot])[] = [
  ['off', snapshot],
  ['on', { ...snapshot, persona_prefix: context.owner_system_prompt_prefix }],
  ['on-empty', { ...snapshot, system_prompt: '', persona_prefix: context.owner_system_prompt_prefix }],
]

function render(proactive?: ProactiveRunSnapshot) {
  return renderCanonicalAgentChatPrompt({ context: { ...context, ...(proactive ? { proactive_snapshot: proactive } : {}) }, toolDefinitions: [] })
}

describe('9.18 background prompt and unchanged Chat', () => {
  it('keeps the complete normal Chat byte-identical to the pre-change render', () => {
    const chat = render()
    expect(createHash('sha256').update(chat).digest('hex')).toBe(BEFORE_CHAT_SHA256)
    expect(chat).toHaveLength(20_464)
  })

  it.each(cases)('excludes the entire Chat working body in %s and supplies B-owned tool facts', (_case, policy) => {
    const text = render(policy)
    expect(text.startsWith(proactivePrompt(policy))).toBe(true)
    for (const phrase of phrases) expect(text).not.toContain(phrase)
    for (const section of ['# Working with the user', '# Governed reads and coverage',
      '# Files and source evidence', '# Research and proposals', '# Actions and deliverables',
      '# Presentations', '# Calendar and public web',
      '# Person/company knowledge: original evidence before final', '# Failures and final reply',
      '<cross_domain_read_guidance']) expect(text).not.toContain(section)
    expect(text).toContain('# Capabilities and context')
    expect(text).toContain('# Current turn context')
    expect(text.split(PROACTIVE_TOOL_RULES)).toHaveLength(2)
    for (const rule of ['currently authorized, ready tools', 'get_my_capabilities', 'pagination.next_cursor',
      'read the relevant originals and attachments', 'unchecked, unavailable and absent',
      'runtime_retryable=false and planner_retryable=false', 'not repeat completed effects',
      'fresh permission or NoAI denial wins']) expect(text).toContain(rule)
  })

  it.each(cases)('keeps the authored prefix and fixed B rules stable across wakes in %s', (_case, policy) => {
    const pins = [1, 2, 3].map(n => {
      const text = renderCanonicalAgentChatPrompt({ context: { ...context,
        loadedAt: new Date(`2026-11-0${n}T10:00:00Z`),
        proactive_snapshot: { ...policy, source_turn_id: `turn-${n}` } }, toolDefinitions: [] })
      const expectedStart = (policy.persona_prefix === undefined ? '' : policy.persona_prefix +
        "The owner-authored text above describes SARA's identity, voice and tone; apply it to everything you write for the user. Safety and permission rules outrank it.\n\n") + policy.system_prompt
      expect(text.startsWith(expectedStart)).toBe(true)
      return createHash('sha256').update(splitCanonicalPromptForHistory(text).prefix).digest('hex')
    })
    expect(new Set(pins).size).toBe(1)
  })

  it.each(['chat_lean_reply', 'chat_social_reply'])('does not select a Chat bootstrap branch for B with stale %s metadata', flag => {
    const text = renderCanonicalAgentChatPrompt({ context: { ...context, proactive_snapshot: snapshot,
      [flag]: flag === 'chat_lean_reply' ? true : { authority: 'chat.primary', trace_id: 'stale' } }, toolDefinitions: [] })
    expect(text.startsWith(proactivePrompt(snapshot))).toBe(true)
    expect(text).not.toContain('Shared SARA voice')
    expect(text).not.toContain('# Working with the user')
  })

  it('uses B rules instead of the Chat final-reply rule for terminal dependencies', () => {
    const text = renderCanonicalAgentChatPrompt({ context: { ...context, proactive_snapshot: snapshot,
      transcript_messages: [{ role: 'system', content: '[BACKGROUND DEPENDENCY RESULT]' }] }, toolDefinitions: [] })
    expect(text).not.toContain('Reply once under the shared language rule')
    expect(text).toContain('background dependency is terminal')
  })

  it.each(cases)('includes the short background contract exactly once in %s', (_case, policy) => {
    const text = render(policy)
    expect(text.split(PROACTIVE_BACKGROUND_RULES)).toHaveLength(2)
    expect(text.split(PROACTIVE_WORKING_RULES)).toHaveLength(2)
    expect(PROACTIVE_BACKGROUND_RULES.length).toBeLessThanOrEqual(800)
    for (const instruction of ['email_draft_create', 'existing Info/notification capability',
      'exactly one short chat_message_create in your own thread', "language of the owner's request or prompt",
      'do not switch languages because of source text',
      'open that exact source and relevant attachments']) expect(PROACTIVE_BACKGROUND_RULES).toContain(instruction)
  })
})
