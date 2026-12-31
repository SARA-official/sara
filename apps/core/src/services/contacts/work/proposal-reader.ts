import type { AIProposalTable } from '../../../config/database'

export type ProposalAction = 'edit' | 'submit' | 'accept' | 'reject' | 'execute'

export interface ContactProposalReadItem {
  readonly id: string
  readonly href: null
  readonly type: string
  readonly status: string
  readonly title: string
  readonly originalText: string
  readonly finalText: string | null
  readonly wasEdited: boolean
  readonly authorAgentRef: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly acceptedAt: string | null
  readonly executedAt: string | null
  readonly version: string
  readonly sourceRefs: readonly string[]
  readonly actions: readonly ProposalAction[]
}

export interface ContactProposalReadResult {
  readonly items: readonly ContactProposalReadItem[]
  readonly total: number
  readonly quality: 'complete' | 'partial' | 'unknown'
  readonly nextOffset?: number | null
}

export interface ProposalListPort {
  list(filters: { tenantId: string; contactId?: string; userId?: string }): Promise<readonly AIProposalTable[]>
}

export function proposalActions(status: string): readonly ProposalAction[] {
  switch (status) {
    case 'draft':
      return ['edit', 'submit']
    case 'proposed':
      return ['edit', 'accept', 'reject']
    case 'accepted':
      return ['execute']
    default:
      return []
  }
}

function iso(value: Date): string {
  return value.toISOString()
}

function sourceRefs(row: AIProposalTable): string[] {
  return [
    ...(row.interaction_id ? [`interaction:${row.interaction_id}`] : []),
    ...(row.company_id ? [`company:${row.company_id}`] : []),
    ...(row.project_id ? [`project:${row.project_id}`] : []),
    ...(row.source_automation_run_id ? [`automation_run:${row.source_automation_run_id}`] : []),
  ]
}

export function presentProposal(row: AIProposalTable): ContactProposalReadItem {
  const updatedAt = iso(row.updated_at)
  return {
    id: row.id,
    // No proposal-specific UI route currently accepts this ID.
    href: null,
    type: row.type,
    status: row.status,
    title: row.title,
    originalText: row.original_text,
    finalText: row.final_text,
    wasEdited: row.was_edited,
    authorAgentRef: row.agent_id,
    createdAt: iso(row.created_at),
    updatedAt,
    acceptedAt: row.accepted_at ? iso(row.accepted_at) : null,
    executedAt: row.executed_at ? iso(row.executed_at) : null,
    version: updatedAt,
    sourceRefs: sourceRefs(row),
    actions: proposalActions(row.status),
  }
}

export class ContactProposalReader {
  constructor(private readonly proposals: ProposalListPort | null = null) {}

  async read(
    tenantId: string,
    contactId: string,
    limit = 5,
    offset = 0,
    userId?: string
  ): Promise<ContactProposalReadResult> {
    const proposals = this.proposals ?? (await import('../../ProposalService')).proposalService
    const rows = await proposals.list({ tenantId, contactId, userId })
    const start = Math.max(0, Math.trunc(offset))
    const items = rows
      .slice(start, start + Math.max(1, Math.min(100, Math.trunc(limit))))
      .map(presentProposal)
    return {
      items,
      total: rows.length,
      quality: 'complete',
      nextOffset: start + items.length < rows.length ? start + items.length : null,
    }
  }
}
