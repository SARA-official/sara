import { describe, expect, it } from 'vitest'

import { renderCanonicalAgentPrompt } from './prompt'

type Pole = 'providers' | 'empty' | 'undetermined'

function render(pole: Pole): string {
  const available = pole !== 'empty'
  const decision =
    pole === 'undetermined' ? 'available_unverified' : available ? 'available' : 'withheld'
  const context = {
    loadedAt: new Date('2026-09-08T12:00:00.000Z'),
    tenantId: 'tenant-task-prompt',
    taskId: 'task-public-web',
    agentId: 'agent-public-web',
    versionId: 'canonical',
    agent: { name: 'SARA' },
    currentInteraction: null,
    policy: null,
    task: {
      id: 'task-public-web',
      title: 'Research a current public fact',
      description: 'Use public evidence.',
    },
    availableAgents: [],
    childTasks: [],
    subtasks: [],
    comments: [],
    history: [],
    results: [],
    sessionRuns: [],
    sessionAsks: [],
    sessionContextBlocks: [],
    tool_capabilities: {
      webSearchAvailable: available,
      publicWebSearchReadiness: {
        capability: 'public_web_search_provider_readiness',
        label: 'Public Web Search',
        probe_status: pole === 'undetermined' ? 'undetermined' : 'determined',
        decision,
      },
    },
  }
  const toolNames = available ? ['web_search', 'web_page_read'] : ['web_page_read']
  return renderCanonicalAgentPrompt({
    context: context as any,
    toolDefinitions: toolNames.map((name) => ({ name, description: `${name} test tool` })) as any,
  })
}

describe('Task Public Web readiness prompt', () => {
  it('keeps Search available-unverified and renders only the human label for undetermined readiness', () => {
    const prompt = render('undetermined')
    const notice = prompt
      .split('\n')
      .find((line) => line.includes('READINESS NOTICE: Public Web Search'))

    expect(notice).toContain('available, but its tenant readiness could not be verified')
    expect(notice).not.toMatch(
      /public_web_search_provider_readiness|sara\.web\.research|brave|serper|raw-secret|credential|connected_system_read|chat\.notice/i
    )
    expect(prompt).toContain('PUBLIC WEB RESEARCH')
    expect(prompt).toContain('WEB SOURCE VERIFICATION')
  })

  it.each(['providers', 'empty'] as const)(
    'renders no uncertainty notice for the determined-%s pole',
    (pole) => {
      const prompt = render(pole)
      expect(prompt).not.toContain('READINESS NOTICE: Public Web Search')
      expect(prompt).toContain('WEB SOURCE VERIFICATION')
      expect(prompt.includes('PUBLIC WEB RESEARCH')).toBe(pole === 'providers')
      if (pole === 'empty') {
        expect(prompt).toContain('`web_page_read` remains available for a direct, known public URL')
        expect(prompt).not.toContain('Use `web_page_read` after `web_search`')
      }
    }
  )
})
