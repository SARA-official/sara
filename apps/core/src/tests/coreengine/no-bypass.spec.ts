import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function readRoute(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
}

test('write routes call CoreEngine execute path', () => {
  const writeRoutes = [
    'src/routes/tasks.ts',
    'src/routes/proposals.ts',
    'src/routes/automations.ts',
    'src/routes/work-items.ts',
    'src/routes/agents.ts',
  ]

  for (const route of writeRoutes) {
    const content = readRoute(route)
    expect(content).toMatch(/coreEngine\.execute\(/)
  }
})

test('routes do not directly call mutation service methods', () => {
  const checks: Array<{ route: string; disallowed: RegExp[] }> = [
    {
      route: 'src/routes/tasks.ts',
      disallowed: [
        /taskService\.create\(/,
        /taskService\.update\(/,
        /taskService\.delete\(/,
        /taskService\.moveTask\(/,
      ],
    },
    {
      route: 'src/routes/proposals.ts',
      disallowed: [
        /proposalService\.create\(/,
        /proposalService\.update\(/,
        /proposalService\.accept\(/,
        /proposalService\.reject\(/,
        /proposalService\.cancel\(/,
        /proposalService\.execute\(/,
        /proposalService\.addFeedback\(/,
        /proposalService\.delete\(/,
      ],
    },
    {
      route: 'src/routes/automations.ts',
      disallowed: [
        /automationService\.create\(/,
        /automationService\.update\(/,
        /automationService\.setEnabled\(/,
        /automationService\.runNow\(/,
        /automationService\.importAutomation\(/,
      ],
    },
    {
      route: 'src/routes/work-items.ts',
      disallowed: [
        /workItemService\.create\(/,
        /workItemService\.start\(/,
        /workItemService\.block\(/,
        /workItemService\.complete\(/,
        /approvalService\.requestApproval\(/,
        /approvalService\.approve\(/,
        /approvalService\.reject\(/,
      ],
    },
    // Agents route keeps direct update paths for settings/runtime overlays.
    {
      route: 'src/routes/agents.ts',
      disallowed: [/agentService\.create\(/, /agentService\.delete\(/],
    },
  ]

  for (const check of checks) {
    const content = readRoute(check.route)
    for (const pattern of check.disallowed) {
      expect(content).not.toMatch(pattern)
    }
  }
})

test(
  'chat stream route stays talk-only (no legacy task side-effect helper)',
  () => {
    const content = readRoute('src/routes/chat/stream.ts')
    expect(content).not.toMatch(/maybeCreateTaskFromChatMessage/)
  }
)

test('chat command route is behind CHAT_COMMAND_ENABLED feature gate', () => {
  const content = readRoute('src/routes/chat/command.ts')
  expect(content).toMatch(/if\s*\(!env\.CHAT_COMMAND_ENABLED\)/)
  expect(content).toMatch(/FEATURE_DISABLED/)
})
