import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../../tests/repositoryPath'
import {
  applyModifiedPayloadToPendingIntent,
  classifyIntentRisk,
  estimateTokenUsage,
  inferIntentFromTodoDescription,
  isGenericImportantTaskPrompt,
  shouldRequireUserConfirmation,
  shouldBlockByBudget,
  shouldResumeFromEvent,
  triage,
} from '../AgenticEngineService'

describe('AgenticEngineService helpers', () => {
  it('triage marks urgent high-risk user requests as defer or run-now with high scores', () => {
    const result = triage({
      goal: 'Urgent: immediately cancel all insecure tokens and archive access now',
      source: 'user',
    })

    expect(result.urgency_score).toBeGreaterThanOrEqual(70)
    expect(result.risk_score).toBeGreaterThanOrEqual(70)
    expect(['defer', 'run_now', 'delegate']).toContain(result.decision)
  })

  it('classifies read/mutation/destructive intent families deterministically', () => {
    expect(classifyIntentRisk('tasks.search')).toBe('read')
    expect(classifyIntentRisk('tasks.create')).toBe('mutation')
    expect(classifyIntentRisk('tasks.delete')).toBe('destructive')
    expect(classifyIntentRisk('agents.archive')).toBe('destructive')
  })

  it('estimates token usage deterministically from text size', () => {
    expect(estimateTokenUsage('')).toBe(0)
    expect(estimateTokenUsage('abcd')).toBe(1)
    expect(estimateTokenUsage('abcdefgh')).toBe(2)
  })

  it('only resumes from pause/user_resume or any/user_answer events', () => {
    expect(shouldResumeFromEvent('paused', 'user_resume')).toBe(true)
    expect(shouldResumeFromEvent('needs_input', 'user_resume')).toBe(false)
    expect(shouldResumeFromEvent('needs_input', 'user_answer')).toBe(true)
    expect(shouldResumeFromEvent('running', 'user_update_plan')).toBe(true)
    expect(shouldResumeFromEvent('paused', 'user_update_plan')).toBe(false)
  })

  it('blocks budget with projected step cost before execution', () => {
    expect(shouldBlockByBudget(90, 100, 15)).toBe(true)
    expect(shouldBlockByBudget(90, 100, 10)).toBe(false)
    expect(shouldBlockByBudget(100, 100, 0)).toBe(false)
    expect(shouldBlockByBudget(100, 0, 9999)).toBe(false)
  })

  it('auto-executes deterministic low-risk mutations but confirms destructive actions', () => {
    expect(
      shouldRequireUserConfirmation({
        intentKey: 'tasks.create',
        intentRisk: 'mutation',
        hasPendingConfirmation: false,
      })
    ).toBe(false)
    expect(
      shouldRequireUserConfirmation({
        intentKey: 'tasks.delete',
        intentRisk: 'destructive',
        hasPendingConfirmation: false,
      })
    ).toBe(true)
    expect(
      shouldRequireUserConfirmation({
        intentKey: 'tasks.update',
        intentRisk: 'mutation',
        hasPendingConfirmation: false,
      })
    ).toBe(true)
  })

  it('infers deterministic tasks.create intent from todo phrasing', () => {
    const intent = inferIntentFromTodoDescription({
      text: 'Add a task which seems important to you. Surprise me. Add it to "TO DO".',
      hatId: '00000000-0000-4000-8000-000000000001',
    })
    expect(intent).not.toBeNull()
    expect(intent?.intent).toBe('tasks.create')
    expect(intent?.payload.status).toBe('todo')
    expect(intent?.payload.title).toBe('which seems important to you. Surprise me')
    expect(intent?.payload.hat_id).toBe('00000000-0000-4000-8000-000000000001')
  })

  it('normalizes prefixed task prompt with colon into clean title', () => {
    const intent = inferIntentFromTodoDescription({
      text: 'Add a task: Write a short SARA launch update. Put it to TO DO.',
      hatId: null,
    })
    expect(intent).not.toBeNull()
    expect(intent?.payload.title).toBe('Write a short SARA launch update')
    expect(intent?.payload.status).toBe('todo')
  })

  it('detects generic surprise/important prompts for workspace-derived task synthesis', () => {
    expect(
      isGenericImportantTaskPrompt('Add a task which seems important to you. Surprise me.')
    ).toBe(true)
    expect(isGenericImportantTaskPrompt('Add a task: Write launch update.')).toBe(false)
  })

  it('uses deterministic tsvector tool selection SQL with anti-drift fields', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile(
      repositoryPath('apps/core/src/services/AgenticEngineService.ts'),
      'utf8'
    )
    expect(source).toContain("status = 'active'")
    expect(source).toContain('websearch_to_tsquery')
    expect(source).toContain('ORDER BY rank DESC, tool_key ASC')
    expect(source).toContain('LIMIT 8')
    expect(source).toContain('schema_hash')
    expect(source).toContain("schema_json->>'version'")
  })

  it('never injects secrets into process-global env on the agentic execute path', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile(
      repositoryPath('apps/core/src/services/AgenticEngineService.ts'),
      'utf8'
    )

    // P04: `withEphemeralEnv` bound decrypted tenant secrets as SARA_STEP_SECRET_1..3
    // into process-global `process.env` around every agentic `coreEngine.execute`.
    // Nothing ever read them (CoreEngine executors resolve credentials from the DB
    // themselves), so the carrier was deleted outright with no replacement. This
    // guard keeps it deleted: the agentic service must never write `process.env`.
    //
    // Assert against code with comments stripped. The WS1 freeze marker documents
    // the deleted carrier by name on purpose, and that prose must stay legal.
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '')

    expect(code).not.toContain('withEphemeralEnv')
    expect(code).not.toContain('SARA_STEP_SECRET')
    expect(code).not.toContain('secretResolverService')
    expect(code).not.toMatch(/process\.env\s*\[/)
    expect(code).not.toMatch(/process\.env\.[A-Za-z_][A-Za-z0-9_]*\s*=[^=]/)
    expect(code).not.toMatch(/delete\s+process\.env/)

    // The stripper must not be silently vacuous: real code has to survive it.
    expect(code).toContain('await coreEngine.execute({')
    // And the freeze marker's warning against reintroducing the carrier must stay.
    expect(source).toContain('Do not reintroduce a')
  })

  it('applies modified payload into pending confirmation intent deterministically', () => {
    const updated = applyModifiedPayloadToPendingIntent({
      pendingConfirmation: {
        todo_id: 'todo-1',
        intent: {
          intent: 'tasks.update',
          payload: {
            task_id: 't1',
            status: 'todo',
          },
        },
      },
      modifiedPayload: {
        status: 'in_progress',
        priority: 'high',
      },
    })

    expect(updated).not.toBeNull()
    expect((updated as any).intent.payload.task_id).toBe('t1')
    expect((updated as any).intent.payload.status).toBe('in_progress')
    expect((updated as any).intent.payload.priority).toBe('high')
  })
})
