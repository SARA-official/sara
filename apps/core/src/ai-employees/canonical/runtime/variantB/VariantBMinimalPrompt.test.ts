import { describe, expect, it } from 'vitest'
import { renderQuestionPackages, type QuestionUnit } from '../../../../services/chat/ChatQuestionContextPackage'
import { loadVariantBFixture, loadVariantBModule } from './variantBTestSupport'

const fixture = loadVariantBFixture('variant-b-minimal-prompt-20261220.json')

describe('Variant B minimal main prompt (RED on f7d)', () => {
  it('keeps Task/Anhang/Turn/Control/Tool-Katalog/hard rules and excludes every knowledge body', async () => {
    // Prove that the fixture really represents the current injection: the production question
    // package renderer carries every sentinel body into the model-facing markdown today.
    const current = renderQuestionPackages({
      judged: fixture.current_injection_fixture.judged_units as QuestionUnit[],
      candidates: fixture.current_injection_fixture.candidates,
      searched: fixture.current_injection_fixture.searched,
      withoutVector: fixture.current_injection_fixture.withoutVector,
      threshold: fixture.current_injection_fixture.threshold,
      omitted: fixture.current_injection_fixture.omitted,
    })
    for (const body of Object.values<string>(fixture.injected_knowledge_bodies)) {
      expect(current.dynamic.markdown).toContain(body)
    }
    expect(current.dynamic.markdown).toContain('# Could match')

    const module = await loadVariantBModule('minimalPrompt')
    expect(typeof module.renderVariantBMinimalMainPrompt).toBe('function')

    const result = module.renderVariantBMinimalMainPrompt({
      task: fixture.task,
      turn: fixture.turn,
      tools: fixture.tool_catalog,
      hardSystemRules: fixture.hard_system_rules,
    })
    const prompt = typeof result === 'string' ? result : (result.text ?? result.prompt)
    expect(typeof prompt).toBe('string')

    // Required content: the task and attachment, the turn/control state, the complete tool
    // catalog and the hard non-knowledge system rules.
    expect(prompt).toContain(fixture.task.instruction)
    expect(prompt).toContain(fixture.task.attachment.name)
    expect(prompt).toContain(fixture.task.attachment.text)
    expect(prompt).toContain(fixture.turn.turn_id)
    expect(prompt).toContain(fixture.turn.thread_id)
    expect(prompt).toContain(fixture.turn.state)
    expect(prompt).toContain(fixture.turn.control)
    for (const tool of fixture.tool_catalog) {
      expect(prompt).toContain(tool.name)
      expect(prompt).toContain(tool.purpose)
    }
    for (const rule of fixture.hard_system_rules) expect(prompt).toContain(rule)

    // Forbidden bodies: memory, development block, rules, agreements, knowledge, could-match and
    // changes bodies stay out of the initial main prompt and are only fetched on demand.
    for (const body of Object.values<string>(fixture.injected_knowledge_bodies)) {
      expect(prompt).not.toContain(body)
    }
    expect(prompt).not.toContain('# Could match')
    expect(prompt).not.toContain('## Knowledge')
    expect(prompt).not.toContain('## Rules')
    expect(prompt).not.toContain('## Agreements')

    // The tool catalog must remain complete even though the bodies are absent.
    if (result && typeof result === 'object' && Array.isArray(result.toolNames)) {
      expect(result.toolNames).toEqual(expect.arrayContaining(fixture.tool_catalog.map((tool: { name: string }) => tool.name)))
    }
  })
})
