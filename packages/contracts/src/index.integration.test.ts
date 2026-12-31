import { describe, expect, expectTypeOf, it } from 'vitest'

import {
  CHAT_TOOL_DISPLAY_KEY_BY_NAME,
  CHAT_MESSAGE_SEMANTIC_TYPES,
  DISPLAY_KEYS,
  STATUS_TRANSLATION_KEY,
  TASK_LABEL_KEYS,
  TASK_WORKFLOW_STATUS_KEYS,
  type ChatMessageContract,
  type DisplayKey,
  type DisplayKeyParamMap,
  type StartDecisionFields,
  type TaskLabelKey,
  type TaskProgressReadModel,
  type TaskReadModelPage,
} from './index'

describe('@sara/contracts Stage 1 barrel integration', () => {
  it('exports the runtime vocabularies exactly once from the package root', () => {
    expect(CHAT_MESSAGE_SEMANTIC_TYPES).toContain('evidence_research_handoff')
    expect(TASK_WORKFLOW_STATUS_KEYS).toContain('in_progress')
    expect(DISPLAY_KEYS).toContain('chat.research.progress.detail')
    expect(DISPLAY_KEYS).toEqual(expect.arrayContaining(Object.values(STATUS_TRANSLATION_KEY)))
    expect(DISPLAY_KEYS).toEqual(
      expect.arrayContaining(Object.values(CHAT_TOOL_DISPLAY_KEY_BY_NAME))
    )
  })

  it('exports the chat, tasks, start, and display-key types from the package root', () => {
    expectTypeOf<ChatMessageContract>().toHaveProperty('semantic_type')
    expectTypeOf<TaskReadModelPage>().toHaveProperty('page_info')
    expectTypeOf<StartDecisionFields>().toHaveProperty('reason_key')
    expectTypeOf<DisplayKey>().toEqualTypeOf<(typeof DISPLAY_KEYS)[number]>()
  })

  /**
   * The task read model addresses seven keys from the backend, and every one of them is a display
   * key.
   *
   * This is the check that makes `label_keys` and `progress.label_key` safe to render without
   * inspecting their text: a backend that starts sending an eighth label, or renames one, fails
   * here rather than reaching a reader as a printed key name. The assertion is derived from
   * `TASK_LABEL_KEYS` rather than restated, so the two lists cannot drift apart quietly.
   */
  it('publishes every task label and the progress sentence as display keys', () => {
    expect(DISPLAY_KEYS).toEqual(expect.arrayContaining([...TASK_LABEL_KEYS]))
    expect(DISPLAY_KEYS).toContain('tasks.progress.completed')

    expectTypeOf<TaskLabelKey>().toMatchTypeOf<DisplayKey>()
    // The progress sentence takes the three numbers the read model publishes with it — the surface
    // fills the placeholders from `label_params` and never recomputes them.
    expectTypeOf<DisplayKeyParamMap['tasks.progress.completed']>().toEqualTypeOf<{
      completed: number
      total: number
      percent: number
    }>()
    expectTypeOf<TaskProgressReadModel['label_params']>().toEqualTypeOf<
      DisplayKeyParamMap['tasks.progress.completed']
    >()
  })
})
