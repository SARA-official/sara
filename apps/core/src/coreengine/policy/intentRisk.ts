import type { CoreIntent } from '../intents/schemas'

export type IntentRisk = 'read' | 'mutation' | 'destructive'

const READ_INTENTS = new Set<CoreIntent['intent']>([
  'tasks.search',
  'tasks.context_bundle.read',
  'timeline.query',
  'calendar.entries_recent',
  'workspace.latest_tasks_and_mails',
  'workspace.latest_emails_and_schedules',
  'workspace.latest_brief',
  'email.thread_quick_info',
  'email.thread_body_excerpt',
  'hat.get_context_pack',
  'hat.get_injection_block',
  'hat.get_unassigned_injection_block',
  'web.search',
  'web.page_extract',
  'linkedin.profile_extract_public',
  'research.seed_queries_generate',
  'research.evidence_normalize',
  'research.summarize',
  'research.agentic_expand',
  'research.merge',
  'hat.onboarding_research_stage',
  'agent.get_resolved_prompt_preview',
])

const DESTRUCTIVE_INTENTS = new Set<CoreIntent['intent']>([
  'tasks.delete',
  'initiative.archive',
  'initiative.goal.archive',
  'initiative.deliverable.delete',
  'tag.delete',
  'strategy_theme.delete',
  'metric_registry.delete',
  'proposals.delete',
  'proposals.reject',
  'proposals.cancel',
  'agents.archive',
])

export function classifyIntentRisk(intent: CoreIntent['intent']): IntentRisk {
  if (READ_INTENTS.has(intent)) {
    return 'read'
  }
  if (DESTRUCTIVE_INTENTS.has(intent)) {
    return 'destructive'
  }
  return 'mutation'
}
