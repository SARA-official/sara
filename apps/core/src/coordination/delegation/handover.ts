import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { DelegateWorkRequest } from './request'
import type { CanonicalAgentContextBundle } from '../../ai-employees/canonical/sources/task/context'

export interface DelegationReceipt {
  delegation_id: string
  delegated_task_id: string
  task_version: string
}

type Instruction = {
  id: string
  author_agent_id: string | null
  author_user_profile_id: string | null
  body: string
  updated_at: Date
}

export function readDelegationInstructions(db: Kysely<Database>, tenantId: string, taskId: string, requester: string) {
  return db.selectFrom('task_comment')
    .select(['id', 'body', 'author_user_profile_id', 'author_agent_id', 'updated_at'])
    .where('tenant_id', '=', tenantId).where('task_id', '=', taskId).where('deleted_at', 'is', null)
    .where(eb => eb.or([eb('author_user_profile_id', 'is not', null),
      eb('author_agent_id', '=', requester)])).execute()
}

// Result writes and progress updates touch task.updated_at. Only the assignment text
// and subsequent instructions from the requester or people revise the brief.
export function delegationReceipt(id: string, task: { id: string; title: string; description: string | null },
  instructions: readonly Instruction[]): DelegationReceipt {
  const revision = instructions.map(row => [row.id, row.updated_at, row.body] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  return {
    delegation_id: id,
    delegated_task_id: task.id,
    task_version: createHash('sha256').update(JSON.stringify([id, task.title, task.description, revision])).digest('hex'),
  }
}

export function incomingHandover(context: CanonicalAgentContextBundle) {
  const projection = context.delegationWorkGateContext
  const item = projection?.status === 'available' ? projection.incoming : null
  if (!item?.brief || !item.roles.includes('responsible')) return null
  const { requester, request } = item.brief
  const instructions = context.comments.filter(row => row.author_user_profile_id || row.author_agent_id === requester)
  const receipt = delegationReceipt(item.brief.id, context.task, instructions)
  return { receipt, request, instructions, item }
}

export type HandoverRequest = Pick<DelegateWorkRequest, 'handover' | 'context_refs' | 'evidence_refs'>

export function renderIncomingHandover(context: CanonicalAgentContextBundle): string[] {
  const incoming = incomingHandover(context)
  if (!incoming) return []
  const { receipt, request, instructions, item } = incoming
  const fields = request.handover
  const refs = [...(request.context_refs ?? []), ...(request.evidence_refs ?? [])].map(ref =>
    ref.ref_type + ':' + ref.ref_id + (ref.version_ref ? ' @ ' + ref.version_ref : ''))
  const updates = instructions.slice().sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime())
    .map(row => 'task_comment:' + row.id + ' (' + row.updated_at.toLocaleString('en-GB', { timeZone: 'Europe/Vienna' }) + ' Vienna) ' + row.body)
  const part = (text?: string) => text?.trim() ? text : 'missing'
  return [
    '# Handover ' + item.delegationRef + ' · version ' + receipt.task_version,
    'Task: ' + part(context.task.description ?? undefined),
    'Done: ' + part(item.definitionOfDone.map(criterion => criterion.ref + ' ' + criterion.text).join('\n')),
    'Work state: ' + context.task.status + ' · ' + part(fields?.work_state),
    'Decisions and corrections: ' + (updates.length && !fields?.decisions_and_corrections ? '' : part(fields?.decisions_and_corrections)),
    ...updates,
    'Rules and lessons: ' + part(fields?.rules_and_lessons),
    'Open questions: ' + part(fields?.open_questions),
    'Originals: ' + ([...new Set(refs)].join('\n') || 'missing'),
  ]
}
