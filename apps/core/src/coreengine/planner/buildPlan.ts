import type { CoreIntent } from '../intents/schemas'
import { actionPlanSchema, type CoreActionPlan } from './actionSchemas'

function normalizeBoardScopeOrder<T extends { sort_order?: number }>(
  scopes: readonly T[] | undefined
): Array<T & { sort_order: number }> | undefined {
  return scopes?.map((scope, index) => ({
    ...scope,
    sort_order: scope.sort_order ?? index,
  }))
}

export function buildPlanFromIntent(intent: CoreIntent): CoreActionPlan {
  let plan: CoreActionPlan

  switch (intent.intent) {
    case 'email.draft.create':
      plan = { actions: [{ type: 'email.draft.create', payload: intent.payload }] }
      break
    case 'chat.message.create':
      plan = {
        actions: [
          {
            type: 'chat.message.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'chat.message.attach_run':
      plan = {
        actions: [
          {
            type: 'chat.message.attach_run',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.search':
      plan = {
        actions: [
          {
            type: 'tasks.search',
            payload: {
              ...intent.payload,
              hat_id: intent.payload.hat_id ?? undefined,
            },
          },
        ],
      }
      break
    case 'tasks.read_current':
      plan = {
        actions: [
          {
            type: 'tasks.read_current',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.protocol.read_current':
      plan = {
        actions: [
          {
            type: 'tasks.protocol.read_current',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.context_bundle.read':
      plan = {
        actions: [
          {
            type: 'tasks.context_bundle.read',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.context_gaps.read':
      plan = {
        actions: [
          {
            type: 'tasks.context_gaps.read',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.close_readiness.read':
      plan = {
        actions: [
          {
            type: 'tasks.close_readiness.read',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.move_status':
      plan = {
        actions: [
          {
            type: 'task.move_status',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.review':
      plan = { actions: [{ type: 'task.review', payload: intent.payload }] }
      break
    case 'tasks.create':
      plan = {
        actions: [
          {
            type: 'task.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'notes.create':
      plan = {
        actions: [
          {
            type: 'note.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'notes.append_content':
      plan = {
        actions: [
          {
            type: 'note.append_content',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'calendar.event.create':
      plan = {
        actions: [
          {
            type: 'calendar.event.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'calendar.event.update':
      plan = {
        actions: [
          {
            type: 'calendar.event.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'calendar.event.cancel':
      plan = {
        actions: [
          {
            type: 'calendar.event.cancel',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.update':
      plan = {
        actions: [
          {
            type: 'tasks.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'boards.create':
      plan = {
        actions: [
          {
            type: 'boards.create',
            payload: {
              ...intent.payload,
              scopes: normalizeBoardScopeOrder(intent.payload.scopes),
            },
          },
        ],
      }
      break
    case 'boards.import_manifest':
      plan = { actions: [{ type: 'boards.import_manifest', payload: intent.payload }] }
      break
    case 'boards.update':
      plan = {
        actions: [
          {
            type: 'boards.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'boards.archive':
      plan = {
        actions: [
          {
            type: 'boards.archive',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'boards.scopes.replace':
      plan = {
        actions: [
          {
            type: 'boards.scopes.replace',
            payload: {
              ...intent.payload,
              scopes: normalizeBoardScopeOrder(intent.payload.scopes) ?? [],
            },
          },
        ],
      }
      break
    case 'boards.memberships.explicit.set':
      plan = { actions: [{ type: 'boards.memberships.explicit.set', payload: intent.payload }] }
      break
    case 'boards.memberships.explicit.clear':
      plan = { actions: [{ type: 'boards.memberships.explicit.clear', payload: intent.payload }] }
      break
    case 'boards.views.positions.replace':
      plan = { actions: [{ type: 'boards.views.positions.replace', payload: intent.payload }] }
      break
    case 'boards.statuses.write':
      plan = { actions: [{ type: 'boards.statuses.write', payload: intent.payload }] }
      break
    case 'boards.taxonomy.write':
      plan = { actions: [{ type: 'boards.taxonomy.write', payload: intent.payload }] }
      break
    case 'boards.items.move':
      plan = { actions: [{ type: 'boards.items.move', payload: intent.payload }] }
      break
    // BRD3 schema intents. Each plans to exactly one action carrying the intent payload unchanged:
    // schema writes are already one transaction inside `EntitySchemaService`, so splitting one into
    // several actions would be a second, weaker transaction boundary around a write the contract
    // requires to land whole or not at all.
    case 'boards.entity_types.create':
      plan = { actions: [{ type: 'boards.entity_types.create', payload: intent.payload }] }
      break
    case 'boards.entity_types.update':
      plan = { actions: [{ type: 'boards.entity_types.update', payload: intent.payload }] }
      break
    case 'boards.entity_types.archive':
      plan = { actions: [{ type: 'boards.entity_types.archive', payload: intent.payload }] }
      break
    case 'boards.fields.create':
      plan = { actions: [{ type: 'boards.fields.create', payload: intent.payload }] }
      break
    case 'boards.fields.update':
      plan = { actions: [{ type: 'boards.fields.update', payload: intent.payload }] }
      break
    case 'boards.fields.archive':
      plan = { actions: [{ type: 'boards.fields.archive', payload: intent.payload }] }
      break
    case 'boards.field_options.replace':
      plan = { actions: [{ type: 'boards.field_options.replace', payload: intent.payload }] }
      break
    // BRD3 record, value and relation intents. Same one-action shape, same reason: a value write
    // and its option mapping, or a relation replacement and its deactivations, are one transaction
    // inside `EntityValueService`.
    case 'boards.records.create':
      plan = { actions: [{ type: 'boards.records.create', payload: intent.payload }] }
      break
    case 'boards.records.update':
      plan = { actions: [{ type: 'boards.records.update', payload: intent.payload }] }
      break
    case 'boards.records.archive':
      plan = { actions: [{ type: 'boards.records.archive', payload: intent.payload }] }
      break
    case 'boards.records.restore':
      plan = { actions: [{ type: 'boards.records.restore', payload: intent.payload }] }
      break
    case 'boards.records.assets.set':
      plan = { actions: [{ type: 'boards.records.assets.set', payload: intent.payload }] }
      break
    case 'boards.records.comments.create':
      plan = { actions: [{ type: 'boards.records.comments.create', payload: intent.payload }] }
      break
    case 'boards.values.set':
      plan = { actions: [{ type: 'boards.values.set', payload: intent.payload }] }
      break
    case 'boards.membership_values.set':
      plan = { actions: [{ type: 'boards.membership_values.set', payload: intent.payload }] }
      break
    case 'boards.relations.set':
      plan = { actions: [{ type: 'boards.relations.set', payload: intent.payload }] }
      break
    case 'boards.cells.write':
      plan = { actions: [{ type: 'boards.cells.write', payload: intent.payload }] }
      break
    case 'tasks.delete':
      plan = {
        actions: [
          {
            type: 'tasks.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.create':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.assign':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.assign',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.set_due_date':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.set_due_date',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.start':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.start',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.complete':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.complete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.reopen':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.reopen',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.subtask.block':
      plan = {
        actions: [
          {
            type: 'tasks.subtask.block',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.result.create':
      plan = {
        actions: [
          {
            type: 'tasks.result.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.result.update':
      plan = {
        actions: [
          {
            type: 'tasks.result.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.result.finalize':
      plan = {
        actions: [
          {
            type: 'tasks.result.finalize',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.result.validate':
      plan = {
        actions: [
          {
            type: 'tasks.result.validate',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.comment.create':
      plan = {
        actions: [
          {
            type: 'tasks.comment.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tasks.assign':
      plan = {
        actions: [
          {
            type: 'task.assign',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.create':
      plan = {
        actions: [
          {
            type: 'initiative.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.bundle.read':
      plan = {
        actions: [
          {
            type: 'initiative.bundle.read',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.update':
      plan = {
        actions: [
          {
            type: 'initiative.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.archive':
      plan = {
        actions: [
          {
            type: 'initiative.archive',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.restore':
      plan = {
        actions: [
          {
            type: 'initiative.restore',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.complete':
      plan = {
        actions: [
          {
            type: 'initiative.complete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.assign_owner':
      plan = {
        actions: [
          {
            type: 'initiative.assign_owner',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.assign_lead_agent':
      plan = {
        actions: [
          {
            type: 'initiative.assign_lead_agent',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.tags.set':
      plan = {
        actions: [
          {
            type: 'initiative.tags.set',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.dependencies.set':
      plan = {
        actions: [
          {
            type: 'initiative.dependencies.set',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.stakeholders.set':
      plan = {
        actions: [
          {
            type: 'initiative.stakeholders.set',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.stakeholder.upsert':
      plan = {
        actions: [
          {
            type: 'initiative.stakeholder.upsert',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.stakeholder.remove':
      plan = {
        actions: [
          {
            type: 'initiative.stakeholder.remove',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.goal.create':
      plan = {
        actions: [
          {
            type: 'initiative.goal.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.goal.update':
      plan = {
        actions: [
          {
            type: 'initiative.goal.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.goal.archive':
      plan = {
        actions: [
          {
            type: 'initiative.goal.archive',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.goal.set_current_value':
      plan = {
        actions: [
          {
            type: 'initiative.goal.set_current_value',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.deliverable.create':
      plan = {
        actions: [
          {
            type: 'initiative.deliverable.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.deliverable.update':
      plan = {
        actions: [
          {
            type: 'initiative.deliverable.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.deliverable.delete':
      plan = {
        actions: [
          {
            type: 'initiative.deliverable.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'initiative.deliverable.reorder':
      plan = {
        actions: [
          {
            type: 'initiative.deliverable.reorder',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'project.read_current':
      plan = {
        actions: [
          {
            type: 'project.read_current',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'company.read_current':
      plan = {
        actions: [
          {
            type: 'company.read_current',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'company.create':
      plan = {
        actions: [
          {
            type: 'company.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'company.update':
      plan = {
        actions: [
          {
            type: 'company.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'company.restore':
      plan = {
        actions: [
          {
            type: 'company.restore',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'company.setup.apply_findings':
      plan = {
        actions: [
          {
            type: 'company.setup.apply_findings',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'contact.read_current':
      plan = {
        actions: [
          {
            type: 'contact.read_current',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tag.create':
      plan = {
        actions: [
          {
            type: 'tag.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tag.rename':
      plan = {
        actions: [
          {
            type: 'tag.rename',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'tag.delete':
      plan = {
        actions: [
          {
            type: 'tag.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'strategy_theme.create':
      plan = {
        actions: [
          {
            type: 'strategy_theme.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'strategy_theme.update':
      plan = {
        actions: [
          {
            type: 'strategy_theme.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'strategy_theme.delete':
      plan = {
        actions: [
          {
            type: 'strategy_theme.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'metric_registry.create':
      plan = {
        actions: [
          {
            type: 'metric_registry.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'metric_registry.update':
      plan = {
        actions: [
          {
            type: 'metric_registry.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'metric_registry.delete':
      plan = {
        actions: [
          {
            type: 'metric_registry.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.create':
      plan = {
        actions: [
          {
            type: 'proposal.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.accept':
      plan = {
        actions: [
          {
            type: 'proposal.accept',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.reject':
      plan = {
        actions: [
          {
            type: 'proposal.reject',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.execute':
      plan = {
        actions: [
          'execution_kind' in intent.payload &&
          intent.payload.execution_kind === 'tool_broker_controlled_write'
            ? {
                type: 'tool_broker.controlled_write.execute',
                payload: intent.payload,
              }
            : {
                type: 'proposal.execute',
                payload: intent.payload,
              },
        ],
      }
      break
    case 'proposals.update':
      plan = {
        actions: [
          {
            type: 'proposals.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.cancel':
      plan = {
        actions: [
          {
            type: 'proposals.cancel',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.feedback':
      plan = {
        actions: [
          {
            type: 'proposals.feedback',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'proposals.delete':
      plan = {
        actions: [
          {
            type: 'proposals.delete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'timeline.query':
      plan = {
        actions: [
          {
            type: 'timeline.query',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'calendar.entries_recent':
      plan = {
        actions: [
          {
            type: 'calendar.entries_recent',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'workspace.latest_tasks_and_mails':
      plan = {
        actions: [
          {
            type: 'workspace.latest_brief',
            payload: {
              limit: intent.payload.limit,
              domains:
                intent.payload.focus === 'mails'
                  ? ['mails']
                  : intent.payload.focus === 'tasks'
                    ? ['tasks']
                    : ['tasks', 'mails'],
            },
          },
        ],
      }
      break
    case 'workspace.latest_emails_and_schedules':
      plan = {
        actions: [
          {
            type: 'workspace.latest_brief',
            payload: {
              limit: intent.payload.limit,
              domains: ['mails', 'schedules'],
            },
          },
        ],
      }
      break
    case 'workspace.latest_brief':
      plan = {
        actions: [
          {
            type: 'workspace.latest_brief',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'email.thread_quick_info':
      plan = {
        actions: [
          {
            type: 'email.thread_quick_info',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'email.thread_body_excerpt':
      plan = {
        actions: [
          {
            type: 'email.thread_body_excerpt',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'email.thread_read_full':
      plan = {
        actions: [
          {
            type: 'email.thread_read_full',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.get_context_pack':
      plan = {
        actions: [
          {
            type: 'hat.get_context_pack',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.context_bundle.read':
      plan = {
        actions: [
          {
            type: 'hat.context_bundle.read',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.enrich_propose':
      plan = {
        actions: [
          {
            type: 'hat.enrich_propose',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.enrich_apply':
      plan = {
        actions: [
          {
            type: 'hat.enrich_apply',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.get_injection_block':
      plan = {
        actions: [
          {
            type: 'hat.get_injection_block',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.get_unassigned_injection_block':
      plan = {
        actions: [
          {
            type: 'hat.get_unassigned_injection_block',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'web.search':
      plan = {
        actions: [
          {
            type: 'web.search',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'web.page_extract':
      plan = {
        actions: [
          {
            type: 'web.page_extract',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'linkedin.profile_extract_public':
      plan = {
        actions: [
          {
            type: 'linkedin.profile_extract_public',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.seed_queries_generate':
      plan = {
        actions: [
          {
            type: 'research.seed_queries_generate',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.evidence_normalize':
      plan = {
        actions: [
          {
            type: 'research.evidence_normalize',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.summarize':
      plan = {
        actions: [
          {
            type: 'research.summarize',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.agentic_expand':
      plan = {
        actions: [
          {
            type: 'research.agentic_expand',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.merge':
      plan = {
        actions: [
          {
            type: 'research.merge',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'research.report_persist':
      plan = {
        actions: [
          {
            type: 'research.report_persist',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.onboarding_research_run':
      plan = {
        actions: [
          {
            type: 'hat.onboarding_research_run',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.onboarding_research_stage':
      plan = {
        actions: [
          {
            type: 'hat.onboarding_research_stage',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'hat.onboarding_research_persist':
      plan = {
        actions: [
          {
            type: 'hat.onboarding_research_persist',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'agent.get_resolved_prompt_preview':
      plan = {
        actions: [
          {
            type: 'agent.get_resolved_prompt_preview',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'automations.create':
      plan = {
        actions: [
          {
            type: 'automations.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'automations.update':
      plan = {
        actions: [
          {
            type: 'automations.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'automations.set_enabled':
      plan = {
        actions: [
          {
            type: 'automations.set_enabled',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'automations.run_now':
      plan = {
        actions: [
          {
            type: 'automations.run_now',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'automations.import':
      plan = {
        actions: [
          {
            type: 'automations.import',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'agents.create':
      plan = {
        actions: [
          {
            type: 'agents.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'agents.update':
      plan = {
        actions: [
          {
            type: 'agents.update',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'agents.archive':
      plan = {
        actions: [
          {
            type: 'agents.archive',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'work_items.create':
      plan = {
        actions: [
          {
            type: 'work_items.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'work_items.start':
      plan = {
        actions: [
          {
            type: 'work_items.start',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'work_items.block':
      plan = {
        actions: [
          {
            type: 'work_items.block',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'work_items.complete':
      plan = {
        actions: [
          {
            type: 'work_items.complete',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'approvals.create':
      plan = {
        actions: [
          {
            type: 'approvals.create',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'approvals.approve':
      plan = {
        actions: [
          {
            type: 'approvals.approve',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'approvals.reject':
      plan = {
        actions: [
          {
            type: 'approvals.reject',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'capability.side_effect.preview':
      plan = {
        actions: [
          {
            type: 'capability.side_effect.preview',
            payload: intent.payload,
          },
        ],
      }
      break
    case 'system.ask_user':
      plan = {
        actions: [
          {
            type: 'system.ask_user',
            payload: intent.payload,
          },
        ],
      }
      break
    default:
      // Exhaustive check for future intent additions.
      throw new Error(`Unsupported intent ${(intent as { intent: string }).intent}`)
  }

  return actionPlanSchema.parse(plan)
}
