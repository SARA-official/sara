import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  CapabilityProcedureSkillError,
  PROCEDURE_SKILL_PIN_SCHEMA,
  procedureSkillContentHash,
} from '../../../capabilities/CapabilityProcedureSkillService'
import { canonicalAgentContextBuilder } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'
import {
  assertPreparedTaskProcedureSkillsRendered,
  prepareChatProcedureSkillSelection,
  prepareTaskProcedureSkillSelection,
} from './loop'

const TENANT = '00000000-0000-4000-8000-000000000001'
const FIRST_SKILL = '11111111-1111-4111-8111-111111111111'
const SECOND_SKILL = '22222222-2222-4222-8222-222222222222'
const REVISION = '33333333-3333-4333-8333-333333333333'
const PROMOTION = '44444444-4444-4444-8444-444444444444'
const SELECTOR_CAPABILITY = '55555555-5555-4555-8555-555555555555'
const SELECTOR_VERSION = '66666666-6666-4666-8666-666666666666'
const SELECTOR_ARTIFACT = '77777777-7777-4777-8777-777777777777'
const AUTHORIZED_TOOLS = ['tasks.read_current', 'tasks.result.create']

function publishedRevision() {
  return {
    id: REVISION,
    revision_hash: 'a'.repeat(64),
    context_policy_json: {
      procedure_skills: [
        { skill_id: FIRST_SKILL, version: 2 },
        { skill_id: SECOND_SKILL, version: 4 },
      ],
    },
  } as any
}

function loadedSkill() {
  const content_hash = procedureSkillContentHash('Use the current task result tools.')
  return {
    skill_id: FIRST_SKILL,
    slug: 'task-result-procedure',
    version: 2,
    content_hash,
    content_ref: 'artifact-ref',
    approval_state: 'approved' as const,
    instructions: 'Use the current task result tools.',
    required_tools: ['tasks.read_current'],
    effective_tool_names: Object.freeze([...AUTHORIZED_TOOLS]),
    pin: {
      schema: PROCEDURE_SKILL_PIN_SCHEMA,
      skill_id: FIRST_SKILL,
      version: 2,
      content_hash,
    },
  }
}

describe('Task procedure skills in the canonical live loop', () => {
  it('loads published exact refs against only the actual offered tool names and keeps refusals visible', async () => {
    const loadProcedureSkill = vi
      .fn()
      .mockResolvedValueOnce(loadedSkill())
      .mockRejectedValueOnce(
        new CapabilityProcedureSkillError('SKILL_REQUIRED_TOOL_NOT_AUTHORIZED', 'Missing tool.', {
          skill_id: SECOND_SKILL,
          version: 4,
          approval_state: 'approved',
          missing_tools: ['email_send'],
        })
      )
    const prepared = await prepareTaskProcedureSkillSelection({
      sourceType: 'task',
      tenantId: TENANT,
      authorizedToolNames: AUTHORIZED_TOOLS,
      taskPromptService: { getPublishedRevision: vi.fn().mockResolvedValue(publishedRevision()) },
      procedureSkillService: { loadProcedureSkill, recordRunPin: vi.fn() },
    })

    expect(loadProcedureSkill.mock.calls).toEqual([
      [
        {
          tenantId: TENANT,
          skillId: FIRST_SKILL,
          version: 2,
          authorizedToolNames: AUTHORIZED_TOOLS,
        },
      ],
      [
        {
          tenantId: TENANT,
          skillId: SECOND_SKILL,
          version: 4,
          authorizedToolNames: AUTHORIZED_TOOLS,
        },
      ],
    ])
    expect(prepared?.manifest).toMatchObject({
      task_prompt_revision_id: REVISION,
      task_prompt_revision_hash: 'a'.repeat(64),
      outcomes: [
        { status: 'loaded', skill_id: FIRST_SKILL, version: 2 },
        {
          status: 'refused',
          skill_id: SECOND_SKILL,
          version: 4,
          code: 'SKILL_REQUIRED_TOOL_NOT_AUTHORIZED',
          missing_tools: ['email_send'],
        },
      ],
    })
    expect(prepared?.pins).toEqual([loadedSkill().pin])

    const prompt = canonicalAgentContextBuilder.build({
      baseSystemPrompt: 'BASE POLICY',
      verifiedFacts: [],
      contextItems: prepared?.contextItems ?? [],
    }).system_prompt
    expect(prompt).toContain('instruction_authority=false')
    expect(prompt).toContain('SKILL_REQUIRED_TOOL_NOT_AUTHORIZED')
    expect(prompt).toContain('email_send')
    expect(prompt).toContain('| Use the current task result tools.')
    expect(() => assertPreparedTaskProcedureSkillsRendered(prepared!, prompt)).not.toThrow()
    expect(() =>
      assertPreparedTaskProcedureSkillsRendered(
        prepared!,
        `[CONTEXT BUDGET] omitted ${prepared!.contextItems[0]!.refs![0]}`
      )
    ).toThrow('not present in the provider prompt')
  })

  it('does not consult Task prompt selectors for Chat and does not use a draft/latest fallback', async () => {
    const getPublishedRevision = vi.fn().mockResolvedValue(null)
    const loadProcedureSkill = vi.fn()
    const procedureSkillService = { loadProcedureSkill, recordRunPin: vi.fn() }

    await expect(
      prepareTaskProcedureSkillSelection({
        sourceType: 'chat',
        tenantId: TENANT,
        authorizedToolNames: AUTHORIZED_TOOLS,
        taskPromptService: { getPublishedRevision },
        procedureSkillService,
      })
    ).resolves.toBeNull()
    expect(getPublishedRevision).not.toHaveBeenCalled()

    await expect(
      prepareTaskProcedureSkillSelection({
        sourceType: 'task',
        tenantId: TENANT,
        authorizedToolNames: AUTHORIZED_TOOLS,
        taskPromptService: { getPublishedRevision },
        procedureSkillService,
      })
    ).resolves.toBeNull()
    expect(loadProcedureSkill).not.toHaveBeenCalled()
  })

  it('loads the exact APPLIED Chat selector with source-tool gates and keeps refusals visible', async () => {
    const getActiveChatProcedureSelection = vi.fn().mockResolvedValue({
      promotion_id: PROMOTION,
      capability_id: SELECTOR_CAPABILITY,
      capability_version_id: SELECTOR_VERSION,
      selector_artifact_id: SELECTOR_ARTIFACT,
      selector_content_hash: 'b'.repeat(64),
      skill_refs: [
        { skill_id: FIRST_SKILL, version: 2 },
        { skill_id: SECOND_SKILL, version: 4 },
      ],
    })
    const loadProcedureSkill = vi
      .fn()
      .mockResolvedValueOnce(loadedSkill())
      .mockRejectedValueOnce(
        new CapabilityProcedureSkillError('SKILL_REQUIRED_TOOL_NOT_AUTHORIZED', 'Missing tool.', {
          skill_id: SECOND_SKILL,
          version: 4,
          approval_state: 'approved',
          missing_tools: ['email_send'],
        })
      )

    const prepared = await prepareChatProcedureSkillSelection({
      sourceType: 'chat',
      tenantId: TENANT,
      authorizedToolNames: AUTHORIZED_TOOLS,
      selectionReader: { getActiveChatProcedureSelection },
      procedureSkillService: { loadProcedureSkill, recordRunPin: vi.fn() },
    })

    expect(getActiveChatProcedureSelection).toHaveBeenCalledWith(TENANT)
    expect(loadProcedureSkill.mock.calls).toEqual([
      [
        {
          tenantId: TENANT,
          skillId: FIRST_SKILL,
          version: 2,
          authorizedToolNames: AUTHORIZED_TOOLS,
        },
      ],
      [
        {
          tenantId: TENANT,
          skillId: SECOND_SKILL,
          version: 4,
          authorizedToolNames: AUTHORIZED_TOOLS,
        },
      ],
    ])
    expect(prepared?.manifest).toEqual({
      schema: 'sara.capability-procedure-skill-selection.v1',
      source: 'capability_promotion.applied_chat_procedure_selection',
      promotion_id: PROMOTION,
      selector_capability_id: SELECTOR_CAPABILITY,
      selector_capability_version_id: SELECTOR_VERSION,
      selector_artifact_id: SELECTOR_ARTIFACT,
      selector_content_hash: 'b'.repeat(64),
      selected_skill_refs: [
        { skill_id: FIRST_SKILL, version: 2 },
        { skill_id: SECOND_SKILL, version: 4 },
      ],
      outcomes: [
        {
          status: 'loaded',
          skill_id: FIRST_SKILL,
          version: 2,
          content_hash: loadedSkill().content_hash,
        },
        {
          status: 'refused',
          skill_id: SECOND_SKILL,
          version: 4,
          code: 'SKILL_REQUIRED_TOOL_NOT_AUTHORIZED',
          approval_state: 'approved',
          missing_tools: ['email_send'],
        },
      ],
    })
    expect(prepared?.pins).toEqual([loadedSkill().pin])
    expect(prepared?.contextItems[1]?.content).toContain('SKILL_REQUIRED_TOOL_NOT_AUTHORIZED')
  })

  it('does not infer a Chat selector and fails closed when the canonical pointer read fails', async () => {
    const loadProcedureSkill = vi.fn()
    await expect(
      prepareChatProcedureSkillSelection({
        sourceType: 'chat',
        tenantId: TENANT,
        authorizedToolNames: AUTHORIZED_TOOLS,
        selectionReader: { getActiveChatProcedureSelection: vi.fn().mockResolvedValue(null) },
        procedureSkillService: { loadProcedureSkill, recordRunPin: vi.fn() },
      })
    ).resolves.toBeNull()
    expect(loadProcedureSkill).not.toHaveBeenCalled()

    const failure = new Error('ambiguous APPLIED pointer')
    await expect(
      prepareChatProcedureSkillSelection({
        sourceType: 'chat',
        tenantId: TENANT,
        authorizedToolNames: AUTHORIZED_TOOLS,
        selectionReader: { getActiveChatProcedureSelection: vi.fn().mockRejectedValue(failure) },
        procedureSkillService: { loadProcedureSkill, recordRunPin: vi.fn() },
      })
    ).rejects.toBe(failure)
    expect(loadProcedureSkill).not.toHaveBeenCalled()
  })

  it('fails closed on an unexpected load failure instead of reaching provider setup', async () => {
    const failure = new Error('artifact storage unavailable')
    await expect(
      prepareTaskProcedureSkillSelection({
        sourceType: 'task',
        tenantId: TENANT,
        authorizedToolNames: AUTHORIZED_TOOLS,
        taskPromptService: { getPublishedRevision: vi.fn().mockResolvedValue(publishedRevision()) },
        procedureSkillService: {
          loadProcedureSkill: vi.fn().mockRejectedValue(failure),
          recordRunPin: vi.fn(),
        },
      })
    ).rejects.toBe(failure)
  })

  it('persists selection and pins after run creation but before any provider is constructed', () => {
    const source = readFileSync(resolve(__dirname, 'loop.ts'), 'utf8')
    const createRun = source.indexOf('const run = await createRunRecord(')
    const persistSelection = source.indexOf(
      'run.tool_scope_snapshot_json = await procedureSkillService.recordRunPin('
    )
    const createProvider = source.indexOf('const ai = createAIService({')
    const providerCall = source.indexOf('const turn = await ai.chatCompletionWithTools({')
    const promptFence = source.indexOf(
      '        assertPreparedTaskProcedureSkillsRendered(preparedProcedureSkills, state.systemPrompt)'
    )

    expect(createRun).toBeGreaterThan(-1)
    expect(persistSelection).toBeGreaterThan(createRun)
    expect(createProvider).toBeGreaterThan(persistSelection)
    expect(promptFence).toBeGreaterThan(createProvider)
    expect(providerCall).toBeGreaterThan(promptFence)
    expect(source).toContain('authorizedToolNames: initialToolDefinitions.map((tool) => tool.name)')
    expect(source).toContain(
      "sourceRuntime.sourceType === 'task' || sourceRuntime.sourceType === 'chat'"
    )
    expect(source).toContain(
      "sourceRuntime.sourceType === 'chat' ? new CapabilityPromotionService({ db }) : null"
    )
  })
})
