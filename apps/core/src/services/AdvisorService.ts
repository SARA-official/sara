import { getDatabase } from '../config/database'
import { NotFoundError } from '../utils/errors'

type AdvisorOutputMode = 'recommendation' | 'estimates' | 'plan_proposal'

type AdvisorConsultInput = {
  tenantId: string
  userId: string
  question: string
  hatId?: string | null
  runId?: string
  contextRefs?: Array<{ type: string; id: string }>
  outputMode?: AdvisorOutputMode
}

type AdvisorPlanOperation =
  | { op: 'add'; description: string; after_id?: string }
  | { op: 'assign'; todo_id: string; assigned_agent_id: string }
  | { op: 'set_dep'; todo_id: string; dependency_ids: string[] }

export class AdvisorService {
  constructor(private db = getDatabase()) {}

  async consult(input: AdvisorConsultInput) {
    const question = input.question.trim()
    if (!question) {
      throw new Error('question is required')
    }

    const outputMode: AdvisorOutputMode = input.outputMode || 'recommendation'
    const run = input.runId
      ? await this.db
          .selectFrom('agent_runs')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .where('created_by', '=', input.userId)
          .executeTakeFirst()
      : null

    if (input.runId && !run) {
      throw new NotFoundError('Run')
    }

    const todos = run
      ? await this.db
          .selectFrom('agent_todos')
          .select(['id', 'description', 'status', 'assigned_agent_id'])
          .where('run_id', '=', run.id)
          .orderBy('created_at', 'asc')
          .execute()
      : []
    const pendingTodos = todos.filter(
      (todo) => todo.status === 'pending' || todo.status === 'in_progress'
    )

    const stepsLow = Math.max(
      1,
      pendingTodos.length || (run ? run.max_steps - run.current_step : 2)
    )
    const stepsHigh = Math.max(stepsLow, stepsLow + 2)
    const riskLevel: 'low' | 'medium' | 'high' =
      run && run.status === 'failed' ? 'high' : pendingTodos.length > 5 ? 'medium' : 'low'
    const costLow = stepsLow * 120
    const costHigh = stepsHigh * 250

    let recommendation =
      'Advisor lane is read-only. I can recommend next actions and estimate execution impact.'
    if (run) {
      const todoSummary =
        pendingTodos.length > 0
          ? pendingTodos
              .slice(0, 3)
              .map((todo, index) => `${index + 1}. ${todo.description}`)
              .join('\n')
          : 'No pending todos found.'
      recommendation = [
        `Run status: ${run.status}.`,
        `Question: ${question}`,
        'Suggested focus:',
        todoSummary,
      ].join('\n')
    } else if (input.contextRefs?.length) {
      recommendation = `Using ${input.contextRefs.length} context reference(s), I recommend a plan-first run before mutations.`
    }

    const planOperations: AdvisorPlanOperation[] = []
    if (outputMode === 'plan_proposal' && question.length > 0) {
      const normalizedDescription = question.replace(/\s+/g, ' ').trim()
      if (normalizedDescription.length > 0) {
        planOperations.push({
          op: 'add',
          description: normalizedDescription,
        })
      }
      for (const todo of pendingTodos.slice(0, 2)) {
        if (todo.assigned_agent_id) {
          planOperations.push({
            op: 'assign',
            todo_id: todo.id,
            assigned_agent_id: todo.assigned_agent_id,
          })
        }
      }
    }

    const resolvedHatId = input.hatId ?? run?.hat_id ?? null
    let hatSuggestion: { hat_id: string; score: number; reason: string } | undefined
    if (!resolvedHatId) {
      const defaultHat = await this.db
        .selectFrom('hats')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('is_default', '=', true)
        .executeTakeFirst()
      if (defaultHat) {
        hatSuggestion = {
          hat_id: defaultHat.id,
          score: 0.72,
          reason: 'Default hat is a safe starting point for advisor context.',
        }
      }
    }

    return {
      recommendation,
      ...(outputMode === 'estimates' || outputMode === 'plan_proposal'
        ? {
            estimates: {
              steps_low: stepsLow,
              steps_high: stepsHigh,
              risk_level: riskLevel,
              confidence: 0.71,
              cost_microcents_low: costLow,
              cost_microcents_high: costHigh,
            },
          }
        : {}),
      ...(outputMode === 'plan_proposal'
        ? {
            plan_proposal: {
              operations: planOperations,
            },
          }
        : {}),
      ...(hatSuggestion ? { hat_suggestion: hatSuggestion } : {}),
    }
  }
}

export const advisorService = new AdvisorService()
