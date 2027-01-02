import { beforeEach, describe, expect, it, vi } from 'vitest'

import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333333'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const HAT_ID = '55555555-5555-4555-8555-555555555555'
const NOTE_ID = '66666666-6666-4666-8666-666666666666'

const state = vi.hoisted(() => ({
  noteCreate: vi.fn(),
  noteGetContent: vi.fn(),
  noteUpdateContent: vi.fn(),
  noteUpdateMetadata: vi.fn(),
  noteGetById: vi.fn(),
  knowledgeEnqueue: vi.fn(),
  owner: null as { user_id: string; role?: string } | null,
  ownerWhere: [] as unknown[][],
  selectedTables: [] as string[],
  db: null as unknown,
}))

interface SelectBuilder {
  select: ReturnType<typeof vi.fn>
  where: ReturnType<typeof vi.fn>
  executeTakeFirst: () => Promise<{ user_id: string } | null>
}

function selectBuilder(): SelectBuilder {
  const builder: SelectBuilder = {
    select: vi.fn(),
    where: vi.fn(),
    executeTakeFirst: vi.fn(async () => state.owner),
  }
  builder.select.mockReturnValue(builder)
  builder.where.mockImplementation((...args: unknown[]) => {
    state.ownerWhere.push(args)
    return builder
  })
  return builder
}

state.db = {
  selectFrom: vi.fn((table: string) => {
    state.selectedTables.push(table)
    return selectBuilder()
  }),
}

vi.mock('../../config/database', async original => ({
  ...await original<object>(),
  getDatabase: () => state.db,
}))

vi.mock('../../services/NoteService', () => ({
  NoteService: class {
    create = state.noteCreate
  },
  noteService: {
    create: state.noteCreate,
    getContent: state.noteGetContent,
    updateContent: state.noteUpdateContent,
    updateMetadata: state.noteUpdateMetadata,
    getById: state.noteGetById,
  },
}))

vi.mock('../../services/KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: state.knowledgeEnqueue }),
}))

import { executePlan } from './executePlan'

function notePlan(ownerId = USER_ID) {
  return buildPlanFromIntent(
    coreIntentSchema.parse({
      intent: 'notes.create',
      payload: {
        owner_id: ownerId,
        title: 'Workspace note',
        initial_markdown: 'Remember this.',
        note_folder_id: null,
      },
    })
  )
}

function noteAppendPlan() {
  return buildPlanFromIntent(
    coreIntentSchema.parse({
      intent: 'notes.append_content',
      payload: {
        requested_by_user_id: USER_ID,
        note_id: NOTE_ID,
        markdown: 'Add this section.',
      },
    })
  )
}

describe('executePlan note.create', () => {
  beforeEach(() => {
    state.noteCreate.mockReset()
    state.noteGetContent.mockReset()
    state.noteUpdateContent.mockReset()
    state.knowledgeEnqueue.mockReset()
    state.owner = { user_id: USER_ID, role: 'user' }
    state.ownerWhere = []
    state.selectedTables = []
    state.noteCreate.mockResolvedValue({ id: NOTE_ID, title: 'Workspace note' })
    state.noteGetContent.mockResolvedValue({
      note_id: NOTE_ID,
      markdown: 'Existing content.',
      asset_version_id: 'asset-version-1',
    })
    state.noteUpdateContent.mockResolvedValue({ id: NOTE_ID, title: 'Workspace note' })
    state.knowledgeEnqueue.mockResolvedValue({ id: 'job-1' })
  })

  it('keeps the requesting user as owner and the AI employee as audit actor', async () => {
    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal: { type: 'agent', id: AGENT_ID },
      },
      plan: notePlan(),
      gate: 'instant',
      traceId: 'trace-note-create',
      source: 'chat',
    })

    expect(state.noteCreate).toHaveBeenCalledWith(
      {
        tenantId: TENANT_ID,
        ownerId: USER_ID,
        title: 'Workspace note',
        initialMarkdown: 'Remember this.',
        noteFolderId: null,
        links: [],
      },
      expect.objectContaining({
        actorType: 'ai_employee',
        actorId: AGENT_ID,
        tenantId: TENANT_ID,
        source: 'chat',
      })
    )
    expect(state.ownerWhere).toContainEqual(['tenant_id', '=', TENANT_ID])
    expect(state.ownerWhere).toContainEqual(['user_id', '=', USER_ID])
    expect(state.selectedTables).toContain('user_roles')
    expect(state.knowledgeEnqueue).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: USER_ID,
      entityType: 'note',
      entityId: NOTE_ID,
      source: 'coreengine.notes.create',
    })
    expect(result).toMatchObject({
      execution: { status: 'executed', mutation_count: 1 },
      data: [{ type: 'note.create.result', note: { id: NOTE_ID } }],
    })
  })

  it('rejects a note owner outside the active tenant before creating anything', async () => {
    state.owner = null

    await expect(
      executePlan({
        context: {
          tenant_id: TENANT_ID,
          hat_id: HAT_ID,
          actor: { type: 'agent', id: AGENT_ID },
          principal: { type: 'agent', id: AGENT_ID },
        },
        plan: notePlan(OTHER_USER_ID),
        gate: 'instant',
        traceId: 'trace-note-create-denied',
        source: 'chat',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(state.noteCreate).not.toHaveBeenCalled()
    expect(state.knowledgeEnqueue).not.toHaveBeenCalled()
  })

  it('appends to existing Workspace Note content with one canonical NoteService write', async () => {
    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal: { type: 'agent', id: AGENT_ID },
      },
      plan: noteAppendPlan(),
      gate: 'instant',
      traceId: 'trace-note-append',
      source: 'chat',
    })

    expect(state.noteGetContent).toHaveBeenCalledWith(TENANT_ID, NOTE_ID)
    expect(state.noteUpdateContent).toHaveBeenCalledWith(
      TENANT_ID,
      NOTE_ID,
      'Existing content.\n\nAdd this section.',
      expect.objectContaining({ actorType: 'ai_employee', actorId: AGENT_ID }),
      { expectedCurrentAssetVersionId: 'asset-version-1' }
    )
    expect(result).toMatchObject({
      execution: { status: 'executed', mutation_count: 1 },
      data: [{ type: 'note.append_content.result', note: { id: NOTE_ID } }],
    })
  })

  it('gives a note a new title, alone or with an added text, under the same checks', async () => {
    const context = { tenant_id: TENANT_ID, hat_id: HAT_ID, actor: { type: 'agent' as const, id: AGENT_ID }, principal: { type: 'agent' as const, id: AGENT_ID } }
    const rename = (more: object = {}) => executePlan({ context, gate: 'instant', traceId: 'trace-note-title', source: 'chat',
      plan: buildPlanFromIntent(coreIntentSchema.parse({ intent: 'notes.append_content', payload: { requested_by_user_id: USER_ID, note_id: NOTE_ID, title: 'New title', ...more } })) })
    state.noteGetById.mockReset().mockResolvedValue({ id: NOTE_ID, title: 'Workspace note' })
    state.noteUpdateMetadata.mockReset().mockResolvedValue({ id: NOTE_ID, title: 'New title' })
    expect(await rename()).toMatchObject({ data: [{ type: 'note.append_content.result', note: { title: 'New title' }, previous_title: 'Workspace note' }] })
    expect(state.noteUpdateMetadata).toHaveBeenCalledWith(TENANT_ID, NOTE_ID, { title: 'New title' }, expect.objectContaining({ actorType: 'ai_employee', actorId: AGENT_ID }))
    expect(state.noteUpdateContent).not.toHaveBeenCalled()
    await rename({ markdown: 'Add this section.' })
    expect(state.noteUpdateContent).toHaveBeenCalledTimes(1)
    state.owner = null
    await expect(rename()).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(state.noteUpdateMetadata).toHaveBeenCalledTimes(2)
    expect(coreIntentSchema.safeParse({ intent: 'notes.append_content', payload: { requested_by_user_id: USER_ID, note_id: NOTE_ID } }).success).toBe(false)
  })

  it('writes no note for a member whose role only reads', async () => {
    state.owner = { user_id: USER_ID, role: 'viewer' }
    const context = { tenant_id: TENANT_ID, hat_id: HAT_ID, actor: { type: 'agent' as const, id: AGENT_ID }, principal: { type: 'agent' as const, id: AGENT_ID } }
    for (const plan of [notePlan(), noteAppendPlan()])
      await expect(executePlan({ context, plan, gate: 'instant', traceId: 'trace-note-viewer', source: 'chat' })).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    expect(state.noteCreate).not.toHaveBeenCalled()
    expect(state.noteGetContent).not.toHaveBeenCalled()
    expect(state.noteUpdateContent).not.toHaveBeenCalled()
  })

  it('rejects an append requester outside the active tenant before reading or writing', async () => {
    state.owner = null

    await expect(
      executePlan({
        context: {
          tenant_id: TENANT_ID,
          hat_id: HAT_ID,
          actor: { type: 'agent', id: AGENT_ID },
          principal: { type: 'agent', id: AGENT_ID },
        },
        plan: noteAppendPlan(),
        gate: 'instant',
        traceId: 'trace-note-append-denied',
        source: 'chat',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(state.noteGetContent).not.toHaveBeenCalled()
    expect(state.noteUpdateContent).not.toHaveBeenCalled()
    expect(state.knowledgeEnqueue).not.toHaveBeenCalled()
  })
})
