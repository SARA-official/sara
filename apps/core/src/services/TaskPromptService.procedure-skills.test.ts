import { describe, expect, it } from 'vitest'
import {
  normalizeTaskPromptContextPolicy,
  TASK_PROMPT_MAX_PROCEDURE_SKILLS,
  TaskPromptService,
} from './TaskPromptService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const SKILL = '11111111-1111-4111-8111-111111111111'

type RevisionRow = Record<string, any>

class SelectQuery {
  private readonly filters: Array<{ column: string; value: unknown }> = []
  private sort: { column: string; direction: 'asc' | 'desc' } | null = null

  constructor(private readonly rows: RevisionRow[]) {}

  selectAll() {
    return this
  }

  where(column: string, _operator: string, value: unknown) {
    this.filters.push({ column, value })
    return this
  }

  orderBy(column: string, direction: 'asc' | 'desc') {
    this.sort = { column, direction }
    return this
  }

  async executeTakeFirst() {
    const matches = this.rows.filter((row) =>
      this.filters.every(({ column, value }) => row[column] === value)
    )
    if (this.sort) {
      const { column, direction } = this.sort
      matches.sort((left, right) => {
        const result = Number(left[column]) - Number(right[column])
        return direction === 'desc' ? -result : result
      })
    }
    return matches[0]
  }
}

function revision(input: {
  id: string
  revisionNumber: number
  status: 'draft' | 'published'
  procedureSkills: unknown
}): RevisionRow {
  const now = new Date('2026-09-27T08:00:00.000Z')
  return {
    id: input.id,
    tenant_id: TENANT,
    revision_number: input.revisionNumber,
    status: input.status,
    name: 'Task prompt',
    description: null,
    global_prompt: 'Do the task.',
    overlay_prompt: null,
    protocol_policy_json: {},
    tool_policy_json: {},
    context_policy_json: {
      enabled_sources: ['task'],
      required_sources: [],
      blocked_sources: [],
      procedure_skills: input.procedureSkills,
    },
    revision_hash: String(input.revisionNumber).repeat(64),
    published_at: input.status === 'published' ? now : null,
    created_by_user_profile_id: null,
    updated_by_user_profile_id: null,
    created_at: now,
    updated_at: now,
  }
}

describe('TaskPromptService published procedure-skill selector', () => {
  it('reads exact refs only from the latest published revision and never falls back to a draft', async () => {
    const rows = [
      revision({
        id: '22222222-2222-4222-8222-222222222222',
        revisionNumber: 1,
        status: 'published',
        procedureSkills: [{ skill_id: SKILL, version: 2 }],
      }),
      revision({
        id: '33333333-3333-4333-8333-333333333333',
        revisionNumber: 2,
        status: 'draft',
        procedureSkills: [{ skill_id: SKILL, version: 99 }],
      }),
    ]
    const db = {
      selectFrom(table: string) {
        expect(table).toBe('task_prompt_revision')
        return new SelectQuery(rows)
      },
    }

    const published = await new TaskPromptService(db as any).getPublishedRevision(TENANT)

    expect(published).toMatchObject({
      id: '22222222-2222-4222-8222-222222222222',
      status: 'published',
      revision_number: 1,
      context_policy_json: { procedure_skills: [{ skill_id: SKILL, version: 2 }] },
    })
  })

  it('returns null when the tenant has only a draft selector', async () => {
    const db = {
      selectFrom: () =>
        new SelectQuery([
          revision({
            id: '33333333-3333-4333-8333-333333333333',
            revisionNumber: 1,
            status: 'draft',
            procedureSkills: [{ skill_id: SKILL, version: 1 }],
          }),
        ]),
    }

    await expect(new TaskPromptService(db as any).getPublishedRevision(TENANT)).resolves.toBeNull()
  })

  it('normalizes legacy absence, deduplicates an exact ref and rejects ambiguous authority', () => {
    expect(normalizeTaskPromptContextPolicy({})).toMatchObject({ procedure_skills: [] })
    expect(
      normalizeTaskPromptContextPolicy({
        procedure_skills: [
          { skill_id: SKILL, version: 3 },
          { skill_id: SKILL, version: 3 },
        ],
      }).procedure_skills
    ).toEqual([{ skill_id: SKILL, version: 3 }])

    expect(() =>
      normalizeTaskPromptContextPolicy({
        procedure_skills: [
          { skill_id: SKILL, version: 3 },
          { skill_id: SKILL, version: 4 },
        ],
      })
    ).toThrow('two versions')
    expect(() =>
      normalizeTaskPromptContextPolicy({
        procedure_skills: [{ skill_id: SKILL, version: 3, latest: true }],
      })
    ).toThrow('contain only')
    expect(() =>
      normalizeTaskPromptContextPolicy({ procedure_skills: [{ skill_id: 'latest', version: 1 }] })
    ).toThrow('contain only')
    expect(() =>
      normalizeTaskPromptContextPolicy({
        procedure_skills: Array.from(
          { length: TASK_PROMPT_MAX_PROCEDURE_SKILLS + 1 },
          (_, index) => ({
            skill_id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
            version: 1,
          })
        ),
      })
    ).toThrow(`at most ${TASK_PROMPT_MAX_PROCEDURE_SKILLS}`)
  })
})
