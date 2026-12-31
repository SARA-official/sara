import { assertRoutineActor, canDisableOtherRoutine, readsRunContent, withoutRunContent } from './workflow/routineContentRight'
import crypto from 'crypto'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { OperationError, WorkflowGraphStaleWriteError } from '../utils/errors'
import type { RoutineDeletionRequest } from './workflow/RoutineService'
import { AutomationService, automationService, resolveRoutineDeletionOnEnable } from './AutomationService'
import { workflowRuntimeService } from './workflow/WorkflowRuntimeService'
import {
  compileWorkflowGraph,
  compileWorkflowNodes,
  hashCanonicalJson,
  type WorkflowCompiledIr,
  type WorkflowGraph,
  type WorkflowNodeDefinition,
  workflowRuntimeNodeSupport,
} from './workflow/graphCompiler'
import {
  buildLegacyGraphFromAutomation,
  riskyToolKeysFromCatalog,
} from './workflow/legacyAutomationGraph'

/** ACT-09: provenance of a graph/compiled write, recorded in automation_compiled.compiler_meta. */
export type WorkflowGraphWriteSource = 'visual_builder' | 'legacy_import'

export interface UnmappedLegacyItem {
  kind: string
  raw: unknown
  reason: string
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function collectRunItemActionLogIds(items: Array<{ action_results?: unknown }>): string[] {
  const ids = new Set<string>()
  for (const item of items) {
    const actionResults = asObject(item.action_results)
    const actionLogId = actionResults.action_log_id
    if (typeof actionLogId === 'string' && actionLogId.trim().length > 0) {
      ids.add(actionLogId.trim())
    }
  }
  return [...ids]
}

function normalizeGraph(value: unknown): WorkflowGraph {
  const root = asObject(value)
  const nodes = Array.isArray(root.nodes) ? root.nodes : []
  const edges = Array.isArray(root.edges) ? root.edges : []
  return {
    nodes: nodes as WorkflowGraph['nodes'],
    edges: edges as WorkflowGraph['edges'],
    viewport: asObject(root.viewport),
    metadata: asObject(root.metadata),
  }
}

/**
 * ACT-09 silent-skip fix: reads the legacy-migration-parked items a graph's metadata carries
 * (see legacyAutomationGraph.buildLegacyGraphFromAutomation) so compileGraph() can surface them as a
 * machine-readable `compiler_meta.unmapped_items` / `compiler_meta.compile_status` instead of the
 * translator quietly dropping them.
 */
function extractUnmappedLegacyItems(graph: WorkflowGraph): UnmappedLegacyItem[] {
  const raw = asObject(graph.metadata).unmapped_items
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>) : null))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      kind: typeof item.kind === 'string' ? item.kind : 'unknown',
      raw: item.raw ?? null,
      reason: typeof item.reason === 'string' ? item.reason : 'unknown',
    }))
}

const HAT_ONBOARDING_RESEARCH_V2_TRIGGER = 'page.hat.button:run-hat-onboarding-research-v2'
const HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER = 'page.hat.button:run-hat-sent-mail-onboarding-v1'
const HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER =
  'page.hat.button:run-hat-sent-contact-intelligence-v1'

function buildHatOnboardingGraph(eventKey: string, template: string): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'n_1',
        type: 'trigger.event',
        position: { x: 0, y: 0 },
        data: {
          event_key: eventKey,
        },
      },
      {
        id: 'n_2',
        type: 'research.hat_context',
        position: { x: 240, y: 0 },
        data: {},
      },
      {
        id: 'n_3',
        type: 'research.seed_queries',
        position: { x: 480, y: 0 },
        data: {},
      },
      {
        id: 'n_4',
        type: 'research.web_search',
        position: { x: 720, y: 0 },
        data: { payload: { max_web_results: 20 } },
      },
      {
        id: 'n_5',
        type: 'research.extract_pages',
        position: { x: 960, y: 0 },
        data: { payload: { max_pages: 10, max_chars: 5000 } },
      },
      {
        id: 'n_6',
        type: 'research.extract_linkedin',
        position: { x: 1200, y: 0 },
        data: { payload: { max_chars: 3500 } },
      },
      {
        id: 'n_7',
        type: 'if_else',
        position: { x: 1440, y: 0 },
        data: {
          expr: 'last.data.flag:needs_playwright_fallback',
        },
      },
      {
        id: 'n_7b',
        type: 'research.extract_linkedin_playwright',
        position: { x: 1680, y: -120 },
        data: { payload: { max_pages: 5, max_chars: 5000 } },
      },
      {
        id: 'n_8',
        type: 'research.normalize_evidence',
        position: { x: 1680, y: 80 },
        data: {},
      },
      {
        id: 'n_9',
        type: 'research.summarize',
        position: { x: 1920, y: 80 },
        data: {},
      },
      {
        id: 'n_10',
        type: 'gate.approval',
        position: { x: 2160, y: 80 },
        data: {
          required: false,
          reason: 'Optional review checkpoint before persisting report.',
        },
      },
      {
        id: 'n_11',
        type: 'research.persist_report',
        position: { x: 2400, y: 80 },
        data: {},
      },
      {
        id: 'n_12',
        type: 'stop',
        position: { x: 2640, y: 80 },
        data: {},
      },
    ],
    edges: [
      { id: 'e_1_2', source: 'n_1', target: 'n_2' },
      { id: 'e_2_3', source: 'n_2', target: 'n_3' },
      { id: 'e_3_4', source: 'n_3', target: 'n_4' },
      { id: 'e_4_5', source: 'n_4', target: 'n_5' },
      { id: 'e_5_6', source: 'n_5', target: 'n_6' },
      { id: 'e_6_7', source: 'n_6', target: 'n_7' },
      {
        id: 'e_7_true_7b',
        source: 'n_7',
        target: 'n_7b',
        sourceHandle: 'true',
        data: { branch: 'true' },
      },
      {
        id: 'e_7_false_8',
        source: 'n_7',
        target: 'n_8',
        sourceHandle: 'false',
        data: { branch: 'false' },
      },
      { id: 'e_7b_8', source: 'n_7b', target: 'n_8' },
      { id: 'e_8_9', source: 'n_8', target: 'n_9' },
      { id: 'e_9_10', source: 'n_9', target: 'n_10' },
      { id: 'e_10_11', source: 'n_10', target: 'n_11' },
      { id: 'e_11_12', source: 'n_11', target: 'n_12' },
    ],
    metadata: {
      template,
    },
  }
}

function buildHatOnboardingResearchV2Graph(): WorkflowGraph {
  return buildHatOnboardingGraph(HAT_ONBOARDING_RESEARCH_V2_TRIGGER, 'hat_onboarding_research_v2')
}

function buildHatSentMailOnboardingV1Graph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'n_1',
        type: 'trigger.event',
        position: { x: 0, y: 0 },
        data: {
          event_key: HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER,
        },
      },
      {
        id: 'n_2',
        type: 'research.hat_context',
        position: { x: 240, y: 0 },
        data: {
          payload: {
            mode: 'sent_email_only',
          },
        },
      },
      {
        id: 'n_3',
        type: 'research.normalize_evidence',
        position: { x: 480, y: 0 },
        data: {},
      },
      {
        id: 'n_4',
        type: 'research.summarize',
        position: { x: 720, y: 0 },
        data: {},
      },
      {
        id: 'n_5',
        type: 'gate.approval',
        position: { x: 960, y: 0 },
        data: {
          required: false,
          reason: 'No approval required for sent-mail onboarding persistence.',
        },
      },
      {
        id: 'n_6',
        type: 'research.persist_report',
        position: { x: 1200, y: 0 },
        data: {},
      },
      {
        id: 'n_7',
        type: 'stop',
        position: { x: 1440, y: 0 },
        data: {},
      },
    ],
    edges: [
      { id: 'e_1_2', source: 'n_1', target: 'n_2' },
      { id: 'e_2_3', source: 'n_2', target: 'n_3' },
      { id: 'e_3_4', source: 'n_3', target: 'n_4' },
      { id: 'e_4_5', source: 'n_4', target: 'n_5' },
      { id: 'e_5_6', source: 'n_5', target: 'n_6' },
      { id: 'e_6_7', source: 'n_6', target: 'n_7' },
    ],
    metadata: {
      template: 'hat_sent_mail_onboarding_v1',
      mode: 'sent_email_only',
    },
  }
}

function buildHatSentContactIntelligenceV1Graph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'n_1',
        type: 'trigger.event',
        position: { x: 0, y: 0 },
        data: {
          event_key: HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER,
        },
      },
      {
        id: 'n_2',
        type: 'research.hat_context',
        position: { x: 240, y: 0 },
        data: {
          payload: {
            mode: 'sent_email_only',
          },
        },
      },
      {
        id: 'n_3',
        type: 'research.sent_incoming_map',
        position: { x: 480, y: 0 },
        data: {
          payload: {
            include_cc: true,
          },
        },
      },
      {
        id: 'n_4',
        type: 'research.language_keyword_extract',
        position: { x: 720, y: 0 },
        data: {},
      },
      {
        id: 'n_5',
        type: 'research.hat_initiative_task_hints',
        position: { x: 960, y: 0 },
        data: {},
      },
      {
        id: 'n_6',
        type: 'research.contact_candidate_generate',
        position: { x: 1200, y: 0 },
        data: {},
      },
      {
        id: 'n_7',
        type: 'research.association_upsert',
        position: { x: 1440, y: 0 },
        data: {},
      },
      {
        id: 'n_8',
        type: 'research.summarize',
        position: { x: 1680, y: 0 },
        data: {},
      },
      {
        id: 'n_9',
        type: 'gate.approval',
        position: { x: 1920, y: 0 },
        data: {
          required: false,
          reason: 'No approval required for sent-contact intelligence persistence.',
        },
      },
      {
        id: 'n_10',
        type: 'research.persist_report',
        position: { x: 2160, y: 0 },
        data: {},
      },
      {
        id: 'n_11',
        type: 'stop',
        position: { x: 2400, y: 0 },
        data: {},
      },
    ],
    edges: [
      { id: 'e_1_2', source: 'n_1', target: 'n_2' },
      { id: 'e_2_3', source: 'n_2', target: 'n_3' },
      { id: 'e_3_4', source: 'n_3', target: 'n_4' },
      { id: 'e_4_5', source: 'n_4', target: 'n_5' },
      { id: 'e_5_6', source: 'n_5', target: 'n_6' },
      { id: 'e_6_7', source: 'n_6', target: 'n_7' },
      { id: 'e_7_8', source: 'n_7', target: 'n_8' },
      { id: 'e_8_9', source: 'n_8', target: 'n_9' },
      { id: 'e_9_10', source: 'n_9', target: 'n_10' },
      { id: 'e_10_11', source: 'n_10', target: 'n_11' },
    ],
    metadata: {
      template: 'hat_sent_contact_intelligence_v1',
      mode: 'sent_contact_intelligence',
    },
  }
}

// The Hat buttons use fixed product instructions across members. A graph label or
// trigger key is not proof: compare all compiled steps, payloads and branches.
export function isBuiltInMailWorkflow(nodes: Record<string, unknown>, entry: string) {
  return [buildHatSentMailOnboardingV1Graph, buildHatSentContactIntelligenceV1Graph].some(build => {
    const graph = build()
    return entry === graph.nodes[0]!.id &&
      hashCanonicalJson(nodes) === hashCanonicalJson(compileWorkflowNodes(graph.nodes, graph.edges))
  })
}

const CONTROL_NODE_DEFINITIONS: WorkflowNodeDefinition[] = [
  {
    type_key: 'trigger.manual',
    display_name: 'Trigger · Manual',
    category: 'trigger',
    input_ports: [],
    output_ports: ['next'],
    params_schema_json: {},
    compile_rule: 'automation_trigger(trigger_type=manual)',
  },
  {
    type_key: 'trigger.schedule',
    display_name: 'Trigger · Schedule',
    category: 'trigger',
    input_ports: [],
    output_ports: ['next'],
    params_schema_json: {
      schedule_cron: 'string',
      schedule_timezone: 'string',
      source_provider: 'string|null',
    },
    compile_rule: 'automation_trigger(trigger_type=schedule)',
  },
  {
    type_key: 'trigger.event',
    display_name: 'Trigger · Event',
    category: 'trigger',
    input_ports: [],
    output_ports: ['next'],
    params_schema_json: {
      event_key: 'string',
      source_provider: 'string|null',
    },
    compile_rule: 'automation_trigger(trigger_type=event)',
  },
  {
    type_key: 'source.prepared_feed',
    display_name: 'Observe · Prepared Feed',
    category: 'observe',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      hat_id: 'uuid|null',
      limit: 'number',
      include_states: 'string[]',
    },
    compile_rule: 'compiled_ir only',
  },
  {
    type_key: 'for_each_item',
    display_name: 'Control · For Each Item',
    category: 'control',
    input_ports: ['in'],
    output_ports: ['next', 'loop'],
    params_schema_json: {
      max: 'number',
    },
    compile_rule: 'compiled_ir only',
  },
  {
    type_key: 'if_else',
    display_name: 'Control · If / Else',
    category: 'control',
    input_ports: ['in'],
    output_ports: ['true', 'false'],
    params_schema_json: {
      expr: 'string',
    },
    compile_rule: 'compiled_ir branching',
  },
  {
    type_key: 'switch',
    display_name: 'Control · Switch',
    category: 'control',
    input_ports: ['in'],
    output_ports: ['case'],
    params_schema_json: {
      expr: 'string',
    },
    compile_rule: 'compiled_ir branching',
  },
  {
    type_key: 'set_var',
    display_name: 'Control · Set Variable',
    category: 'control',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      key: 'string',
      value: 'any',
    },
    compile_rule: 'compiled_ir only',
  },
  {
    type_key: 'filter.conditions',
    display_name: 'Filter · Conditions',
    category: 'filter',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      entity_type: 'string',
      conditions: 'json',
    },
    compile_rule: 'automation_filter',
  },
  {
    type_key: 'ai.decide_to_proposal',
    display_name: 'Decide · AI to Proposal',
    category: 'decide',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      agent_id: 'uuid|null',
      hat_id: 'uuid|null',
      policy_id: 'uuid|null',
      prompt_fragment: 'string|null',
    },
    compile_rule: 'automation_action(action_type=ai_agent)',
  },
  {
    type_key: 'gate.approval',
    display_name: 'Gate · Approval',
    category: 'guard',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      required: 'boolean',
      reason: 'string|null',
    },
    compile_rule: 'automation_guard(guard_type=requires_approval)',
  },
  {
    type_key: 'guard.rate_limit',
    display_name: 'Guard · Rate Limit',
    category: 'guard',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      per_minute: 'number',
      burst: 'number',
    },
    compile_rule: 'automation_guard(guard_type=rate_limit)',
  },
  {
    type_key: 'guard.quiet_hours',
    display_name: 'Guard · Quiet Hours',
    category: 'guard',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      timezone: 'string',
      start: 'string',
      end: 'string',
    },
    compile_rule: 'automation_guard(guard_type=quiet_hours)',
  },
  {
    type_key: 'guard.permission_check',
    display_name: 'Guard · Permission Check',
    category: 'guard',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      requires: 'string[]',
    },
    compile_rule: 'automation_guard(guard_type=permission_check)',
  },
  {
    type_key: 'guard.dry_run_only',
    display_name: 'Guard · Dry Run',
    category: 'guard',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      enabled: 'boolean',
    },
    compile_rule: 'automation_guard(guard_type=dry_run_only)',
  },
  {
    type_key: 'tool.call',
    display_name: 'Act · Tool Call',
    category: 'act',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      tool_key: 'string',
      payload: 'json',
    },
    compile_rule: 'automation_action(action_type=system, key=tool_key)',
  },
  {
    type_key: 'research.hat_context',
    display_name: 'Research · Hat Context',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:context)',
  },
  {
    type_key: 'research.seed_queries',
    display_name: 'Research · Seed Queries',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:seed_queries)',
  },
  {
    type_key: 'research.web_search',
    display_name: 'Research · Web Search',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:web_search)',
  },
  {
    type_key: 'research.extract_pages',
    display_name: 'Research · Extract Pages',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:extract_pages)',
  },
  {
    type_key: 'research.extract_linkedin',
    display_name: 'Research · Extract LinkedIn',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:extract_linkedin)',
  },
  {
    type_key: 'research.extract_linkedin_playwright',
    display_name: 'Research · Extract LinkedIn (Playwright)',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:extract_linkedin_playwright)',
  },
  {
    type_key: 'research.sent_incoming_map',
    display_name: 'Research · Sent/Incoming Contact Map',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:sent_incoming_map)',
  },
  {
    type_key: 'research.language_keyword_extract',
    display_name: 'Research · Language/Keyword Extract',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:language_keyword_extract)',
  },
  {
    type_key: 'research.hat_initiative_task_hints',
    display_name: 'Research · Hat/Initiative/Task Hints',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:hat_initiative_task_hints)',
  },
  {
    type_key: 'research.contact_candidate_generate',
    display_name: 'Research · Contact Candidate Generate',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:contact_candidate_generate)',
  },
  {
    type_key: 'research.association_upsert',
    display_name: 'Research · Association Upsert',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:association_upsert)',
  },
  {
    type_key: 'research.normalize_evidence',
    display_name: 'Research · Normalize Evidence',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:normalize_evidence)',
  },
  {
    type_key: 'research.summarize',
    display_name: 'Research · Summarize Findings',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_stage_run:summarize)',
  },
  {
    type_key: 'research.persist_report',
    display_name: 'Research · Persist Report',
    category: 'research',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      payload: 'json',
    },
    compile_rule: 'tool_alias(hat_onboarding_persist_report)',
  },
  {
    type_key: 'verify.basic',
    display_name: 'Verify · Basic',
    category: 'verify',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      require_action_success: 'boolean',
      require_object_exists: 'boolean',
    },
    compile_rule: 'automation_action(action_type=system, key=verify.basic)',
  },
  {
    type_key: 'learn.candidate',
    display_name: 'Learn · Candidate',
    category: 'learn',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      publish_forum_draft: 'boolean',
    },
    compile_rule: 'automation_action(action_type=system, key=learn.candidate)',
  },
  {
    type_key: 'agent.delegate',
    display_name: 'Delegate · Agent',
    category: 'act',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      delegate_to_agent_id: 'uuid',
      title: 'string',
      expected_output: 'string|null',
    },
    compile_rule: 'automation_action(action_type=system, key=agent.delegate)',
  },
  {
    type_key: 'agent.run',
    display_name: 'Agent · Run text',
    category: 'act',
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {
      text: 'string',
      holder_agent_id: 'uuid',
    },
    compile_rule: 'automation_action(action_type=ai_agent)',
  },
  {
    type_key: 'stop',
    display_name: 'Stop',
    category: 'control',
    input_ports: ['in'],
    output_ports: [],
    params_schema_json: {},
    compile_rule: 'compiled_ir terminal',
  },
  {
    type_key: 'note.unmapped_legacy_item',
    display_name: 'Note · Unmapped Legacy Item',
    category: 'control',
    input_ports: [],
    output_ports: [],
    params_schema_json: {
      original_type: 'guard|action',
      raw: 'object',
      reason: 'string',
    },
    compile_rule: 'non_executable_marker',
  },
]

export class WorkflowBuilderService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async getAutomationAccessRow(tenantId: string, automationId: string) {
    return this.db
      .selectFrom('automation')
      .select(['id', 'write_protected', 'created_by', 'signoff_user_id', 'updated_by', 'dry_run_only', 'enable_writes'])
      .select(eb => eb.exists(eb.selectFrom('automation_trigger').select('id')
        .whereRef('automation_id', '=', 'automation.id').where('trigger_type', '=', 'schedule')).as('scheduled'))
      .select(eb => eb.exists(eb.selectFrom('automation_trigger').select('id')
        .whereRef('automation_id', '=', 'automation.id').where('trigger_type', '=', 'event')).as('event'))
      .where('id', '=', automationId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
  }

  private async assertAutomationAccess(tenantId: string, automationId: string) {
    const row = await this.getAutomationAccessRow(tenantId, automationId)
    if (!row) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }
    return row
  }

  private async assertRoutineAccess(input: { tenantId: string; automationId: string; userId: string }) {
    const row = await this.assertAutomationAccess(input.tenantId, input.automationId)
    assertRoutineActor(row, input.userId, Boolean(row.scheduled))
    return row
  }

  private async assertWorkflowWritable(
    input: { tenantId: string; automationId: string; userId: string },
    stop?: { dry_run_only?: boolean; enable_writes?: boolean },
  ) {
    const row = await this.assertAutomationAccess(input.tenantId, input.automationId)
    // The builder echoes both switches. Never write those values back on another person's stop.
    if (stop && (row.scheduled || row.signoff_user_id) && canDisableOtherRoutine(input.tenantId, row, input.userId) &&
        (stop.dry_run_only === undefined || stop.dry_run_only === row.dry_run_only) &&
        (stop.enable_writes === undefined || stop.enable_writes === row.enable_writes)) {
      return { ...row, stopOnly: true }
    }
    assertRoutineActor(row, input.userId, Boolean(row.scheduled))
    if (row.write_protected) {
      throw new OperationError(
        'Workflow is write-protected. Disable protection to modify graph/compile/publish.',
        'WORKFLOW_WRITE_PROTECTED',
        409
      )
    }
    return { ...row, stopOnly: false }
  }

  async setWriteProtect(input: {
    tenantId: string
    automationId: string
    userId: string
    enabled: boolean
  }) {
    await this.assertRoutineAccess(input)

    await this.db
      .updateTable('automation')
      .set({
        write_protected: input.enabled,
        write_protected_at: input.enabled ? new Date() : null,
        write_protected_by: input.enabled ? input.userId : null,
        updated_by: input.userId,
        updated_at: new Date(),
      })
      .where('id', '=', input.automationId)
      .where('tenant_id', '=', input.tenantId)
      .execute()

    const updated = await automationService.getById(input.tenantId, input.automationId)
    return { automation: updated }
  }

  async getNodeRegistry(tenantId: string): Promise<WorkflowNodeDefinition[]> {
    const [tools, agents] = await Promise.all([
      this.db
        .selectFrom('tool_catalog')
        .select(['tool_key', 'display_name', 'schema_json'])
        .where('status', '=', 'active')
        .orderBy('tool_key', 'asc')
        .execute(),
      this.db
        .selectFrom('agent')
        .select(['id', 'display_name', 'role_name'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .orderBy('display_name', 'asc')
        .execute(),
    ])

    const toolNodeBase = CONTROL_NODE_DEFINITIONS.find((item) => item.type_key === 'tool.call')
    const toolNode: WorkflowNodeDefinition | null = toolNodeBase
      ? {
          ...toolNodeBase,
          params_schema_json: {
            ...asObject(toolNodeBase.params_schema_json),
            available_tools: tools.map((tool) => ({
              tool_key: tool.tool_key,
              display_name: tool.display_name,
              schema_json: asObject(tool.schema_json),
            })),
          },
        }
      : null

    const agentNodes: WorkflowNodeDefinition[] = agents.map((agent) => ({
      type_key: `agent.profile:${agent.id}`,
      display_name: `Agent · ${agent.display_name}`,
      category: 'decide',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {
        agent_id: agent.id,
        role_name: agent.role_name ?? null,
      },
      compile_rule: 'assists ai.decide_to_proposal',
    }))

    return [
      // AR18: only node types the workflow runtime can execute or traverse are offered; the
      // action nodes without an executor (verify.basic, learn.candidate, agent.delegate) stay
      // defined for the legacy compile rules but can no longer be placed or validated.
      ...CONTROL_NODE_DEFINITIONS.filter(
        (item) =>
          item.type_key !== 'tool.call' &&
          workflowRuntimeNodeSupport(item.type_key) !== 'unsupported'
      ),
      ...(toolNode ? [toolNode] : []),
      ...agentNodes,
    ]
  }

  async ensureHatOnboardingResearchV2Template(input: { tenantId: string; userId: string }) {
    const existing = await this.db
      .selectFrom('automation as automation')
      .innerJoin('automation_trigger as trigger', 'trigger.automation_id', 'automation.id')
      .select(['automation.id', 'automation.name', 'automation.is_enabled'])
      .where('automation.tenant_id', '=', input.tenantId)
      .where('trigger.trigger_type', '=', 'event')
      .where('trigger.event_key', '=', HAT_ONBOARDING_RESEARCH_V2_TRIGGER)
      .orderBy('automation.updated_at', 'desc')
      .executeTakeFirst()

    if (existing) {
      if (!existing.is_enabled) {
        await this.publish({
          tenantId: input.tenantId,
          automationId: existing.id,
          userId: input.userId,
          is_enabled: true,
          dry_run_only: false,
          enable_writes: true,
        })
      }
      return {
        automation_id: existing.id,
        created: false,
      }
    }

    const created = await automationService.create(input.tenantId, input.userId, {
      name: 'Hat-Onboarding-Research-v2',
      description:
        'Hat-focused onboarding research pipeline with persisted evidence/report output.',
      dry_run_only: false,
      enable_writes: true,
      trigger: {
        trigger_type: 'event',
        event_key: HAT_ONBOARDING_RESEARCH_V2_TRIGGER,
      },
      aggregation: {
        mode: 'single',
      },
      actions: [
        {
          action_type: 'system',
          system_action_key: 'hat_onboarding_research_run',
          inputs: {},
          outputs: {},
        },
      ],
    })

    await this.saveGraph({
      userId: input.userId,
      tenantId: input.tenantId,
      automationId: created.id,
      graph: buildHatOnboardingResearchV2Graph(),
    })
    await this.compileGraph({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
    })
    await this.publish({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
      is_enabled: true,
      dry_run_only: false,
      enable_writes: true,
    })

    return {
      automation_id: created.id,
      created: true,
    }
  }

  async ensureHatSentMailOnboardingV1Template(input: { tenantId: string; userId: string }) {
    const existing = await this.db
      .selectFrom('automation as automation')
      .innerJoin('automation_trigger as trigger', 'trigger.automation_id', 'automation.id')
      .select(['automation.id', 'automation.name', 'automation.is_enabled'])
      .where('automation.tenant_id', '=', input.tenantId)
      .where('trigger.trigger_type', '=', 'event')
      .where('trigger.event_key', '=', HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER)
      .orderBy('automation.updated_at', 'desc')
      .executeTakeFirst()

    if (existing) {
      const currentGraph = await this.getGraph(input.tenantId, existing.id)
      const nodeTypes = new Set(
        Array.isArray(currentGraph.graph.nodes)
          ? currentGraph.graph.nodes
              .map((node) => (typeof node.type === 'string' ? node.type : ''))
              .filter((value) => value.length > 0)
          : []
      )
      const forbiddenTypes = new Set([
        'research.seed_queries',
        'research.web_search',
        'research.extract_pages',
        'research.extract_linkedin',
        'research.extract_linkedin_playwright',
        'if_else',
      ])
      const requiredTypes = [
        'trigger.event',
        'research.hat_context',
        'research.normalize_evidence',
        'research.summarize',
        'research.persist_report',
        'stop',
      ]
      const hasForbiddenTypes = [...forbiddenTypes].some((type) => nodeTypes.has(type))
      const missingRequiredTypes = requiredTypes.some((type) => !nodeTypes.has(type))
      const metadata =
        currentGraph.graph.metadata &&
        typeof currentGraph.graph.metadata === 'object' &&
        !Array.isArray(currentGraph.graph.metadata)
          ? (currentGraph.graph.metadata as Record<string, unknown>)
          : {}
      const requiresTemplateUpgrade =
        hasForbiddenTypes ||
        missingRequiredTypes ||
        metadata.template !== 'hat_sent_mail_onboarding_v1' ||
        metadata.mode !== 'sent_email_only'

      const requiresEnable = !existing.is_enabled

      if (requiresTemplateUpgrade) {
        await this.saveGraph({
          userId: input.userId,
          tenantId: input.tenantId,
          automationId: existing.id,
          graph: buildHatSentMailOnboardingV1Graph(),
        })
        await this.compileGraph({
          tenantId: input.tenantId,
          automationId: existing.id,
          userId: input.userId,
        })
      }
      if (requiresTemplateUpgrade || requiresEnable) {
        await this.publish({
          tenantId: input.tenantId,
          automationId: existing.id,
          userId: input.userId,
          is_enabled: true,
          dry_run_only: false,
          enable_writes: true,
        })
      }
      return {
        automation_id: existing.id,
        created: false,
      }
    }

    const created = await automationService.create(input.tenantId, input.userId, {
      name: 'Hat-Sent-Mail-Onboarding-v1',
      description:
        'Hat-focused onboarding behavior for sent-mail signal extraction and report persistence.',
      dry_run_only: false,
      enable_writes: true,
      trigger: {
        trigger_type: 'event',
        event_key: HAT_SENT_MAIL_ONBOARDING_V1_TRIGGER,
      },
      aggregation: {
        mode: 'single',
      },
      actions: [
        {
          action_type: 'system',
          system_action_key: 'hat_onboarding_research_run',
          inputs: {},
          outputs: {},
        },
      ],
    })

    await this.saveGraph({
      userId: input.userId,
      tenantId: input.tenantId,
      automationId: created.id,
      graph: buildHatSentMailOnboardingV1Graph(),
    })
    await this.compileGraph({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
    })
    await this.publish({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
      is_enabled: true,
      dry_run_only: false,
      enable_writes: true,
    })

    return {
      automation_id: created.id,
      created: true,
    }
  }

  async ensureHatSentContactIntelligenceV1Template(input: { tenantId: string; userId: string }) {
    const existingRows = await this.db
      .selectFrom('automation as automation')
      .innerJoin('automation_trigger as trigger', 'trigger.automation_id', 'automation.id')
      .select([
        'automation.id',
        'automation.name',
        'automation.updated_at',
        'automation.is_enabled',
      ])
      .where('automation.tenant_id', '=', input.tenantId)
      .where('trigger.trigger_type', '=', 'event')
      .where('trigger.event_key', '=', HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER)
      .orderBy('automation.updated_at', 'desc')
      .execute()

    const existing = existingRows[0]

    if (existingRows.length > 1) {
      const duplicateIds = existingRows.slice(1).map((row) => row.id)
      await this.db
        .updateTable('automation')
        .set({
          is_enabled: false,
          updated_by: input.userId,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', 'in', duplicateIds as any)
        .execute()
    }

    if (existing) {
      const currentGraph = await this.getGraph(input.tenantId, existing.id)
      const nodeTypes = new Set(
        Array.isArray(currentGraph.graph.nodes)
          ? currentGraph.graph.nodes
              .map((node) => (typeof node.type === 'string' ? node.type : ''))
              .filter((value) => value.length > 0)
          : []
      )
      const requiredTypes = [
        'trigger.event',
        'research.hat_context',
        'research.sent_incoming_map',
        'research.language_keyword_extract',
        'research.hat_initiative_task_hints',
        'research.contact_candidate_generate',
        'research.association_upsert',
        'research.summarize',
        'research.persist_report',
        'stop',
      ]
      const missingRequiredTypes = requiredTypes.some((type) => !nodeTypes.has(type))
      const metadata =
        currentGraph.graph.metadata &&
        typeof currentGraph.graph.metadata === 'object' &&
        !Array.isArray(currentGraph.graph.metadata)
          ? (currentGraph.graph.metadata as Record<string, unknown>)
          : {}
      const requiresTemplateUpgrade =
        missingRequiredTypes ||
        metadata.template !== 'hat_sent_contact_intelligence_v1' ||
        metadata.mode !== 'sent_contact_intelligence'
      const requiresEnable = !existing.is_enabled

      if (requiresTemplateUpgrade) {
        await this.saveGraph({
          userId: input.userId,
          tenantId: input.tenantId,
          automationId: existing.id,
          graph: buildHatSentContactIntelligenceV1Graph(),
        })
        await this.compileGraph({
          tenantId: input.tenantId,
          automationId: existing.id,
          userId: input.userId,
        })
      }
      if (requiresTemplateUpgrade || requiresEnable) {
        await this.publish({
          tenantId: input.tenantId,
          automationId: existing.id,
          userId: input.userId,
          is_enabled: true,
          dry_run_only: false,
          enable_writes: true,
        })
      }
      return {
        automation_id: existing.id,
        created: false,
      }
    }

    const created = await automationService.create(input.tenantId, input.userId, {
      name: 'Hat-Sent-Contact-Intelligence-v1',
      description:
        'Sent-mail contact intelligence: map counterparties, generate contact candidates, link entities, and persist report.',
      dry_run_only: false,
      enable_writes: true,
      trigger: {
        trigger_type: 'event',
        event_key: HAT_SENT_CONTACT_INTELLIGENCE_V1_TRIGGER,
      },
      aggregation: {
        mode: 'single',
      },
      actions: [
        {
          action_type: 'system',
          system_action_key: 'hat_onboarding_research_run',
          inputs: {},
          outputs: {},
        },
      ],
    })

    await this.saveGraph({
      userId: input.userId,
      tenantId: input.tenantId,
      automationId: created.id,
      graph: buildHatSentContactIntelligenceV1Graph(),
    })
    await this.compileGraph({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
    })
    await this.publish({
      tenantId: input.tenantId,
      automationId: created.id,
      userId: input.userId,
      is_enabled: true,
      dry_run_only: false,
      enable_writes: true,
    })

    return {
      automation_id: created.id,
      created: true,
    }
  }

  async getGraph(
    tenantId: string,
    automationId: string,
    viewerUserId?: string | null
  ): Promise<{
    graph: WorkflowGraph
    graph_hash: string
    graph_version: number | null
    source: 'stored' | 'derived_default'
  }> {
    const access = await this.assertAutomationAccess(tenantId, automationId)

    const existing = await this.db
      .selectFrom('automation_graph')
      .select(['graph_json', 'graph_hash', 'graph_version'])
      .where('automation_id', '=', automationId)
      .executeTakeFirst()

    if (existing) {
      const graph = normalizeGraph(existing.graph_json)
      if (viewerUserId !== undefined && (!viewerUserId || viewerUserId !== access.created_by)) {
        const { routine_class: _class, routine_daily_limit: _limit, ...metadata } = graph.metadata ?? {}
        graph.metadata = metadata
      }
      return {
        graph,
        graph_hash: existing.graph_hash,
        graph_version: existing.graph_version,
        source: 'stored',
      }
    }

    const automation = await automationService.getById(tenantId, automationId)
    if (!automation) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }
    // AR18: an automation without a stored graph is derived with the same ACT-09 translation the
    // legacy import persists. The former first-action-only default here dropped filters, guards
    // and every further action, and compileGraph() persisted that lossy graph as canonical.
    const tools = await this.db
      .selectFrom('tool_catalog')
      .select(['tool_key', 'risk_level'])
      .where('status', '=', 'active')
      .execute()
    const { graph: derived } = buildLegacyGraphFromAutomation(
      automation,
      riskyToolKeysFromCatalog(tools)
    )

    return {
      graph: derived,
      graph_hash: hashCanonicalJson(derived),
      graph_version: null,
      source: 'derived_default',
    }
  }

  /**
   * ACT-09: the single atomic write path for automation_graph. Conditions the upsert on the
   * caller's `expectedGraphVersion` (read via getGraph() beforehand) via a Postgres
   * `INSERT ... ON CONFLICT DO UPDATE ... WHERE` -- the WHERE clause is only evaluated on
   * conflict, so a fresh INSERT for a brand-new automation always succeeds regardless of
   * `expectedGraphVersion`. `expectedGraphVersion: null` means "no row should exist yet"; if one
   * already does, the WHERE never matches and the write is rejected exactly like any other stale
   * write. 0 rows returned always means a conflict occurred and its WHERE condition failed --
   * never "nothing to update" -- because a non-conflicting INSERT is unconditional.
   */
  private async writeGraphWithOcc(params: {
    db: Kysely<Database> | Transaction<Database>
    automationId: string
    graph: WorkflowGraph
    graphHash: string
    expectedGraphVersion: number | null
  }): Promise<{ graph_version: number; graph_hash: string }> {
    const result = await sql<{ graph_version: number; graph_hash: string }>`
      INSERT INTO automation_graph (automation_id, graph_json, graph_hash, graph_version, updated_at)
      VALUES (
        ${params.automationId},
        ${JSON.stringify(params.graph)}::jsonb,
        ${params.graphHash},
        1,
        now()
      )
      ON CONFLICT (automation_id) DO UPDATE SET
        graph_json = excluded.graph_json,
        graph_hash = excluded.graph_hash,
        graph_version = automation_graph.graph_version + 1,
        updated_at = now()
      WHERE ${
        params.expectedGraphVersion === null
          ? sql`false`
          : sql`automation_graph.graph_version = ${params.expectedGraphVersion}`
      }
      RETURNING graph_version, graph_hash
    `.execute(params.db)

    const row = result.rows[0]
    if (row) {
      return row
    }

    const current = await params.db
      .selectFrom('automation_graph')
      .select(['graph_version', 'graph_hash'])
      .where('automation_id', '=', params.automationId)
      .executeTakeFirst()

    throw new WorkflowGraphStaleWriteError(
      params.expectedGraphVersion === null
        ? `Automation graph ${params.automationId} already exists (version ${current?.graph_version ?? 'unknown'}); expected no graph to be saved yet. Reload and retry.`
        : `Automation graph ${params.automationId} was changed by another writer since it was last read (expected version ${params.expectedGraphVersion}, current version ${current?.graph_version ?? 'unknown'}). Reload and retry.`,
      current?.graph_version ?? null,
      current?.graph_hash ?? null
    )
  }

  async saveGraph(input: {
    userId: string
    tenantId: string
    automationId: string
    graph: WorkflowGraph
    /**
     * The graph_version the caller last read (via getGraph()). `null` asserts that no graph row
     * should exist yet. Omit only for callers that have not been updated to carry a version
     * across requests (e.g. an older client) -- the write then reads-and-uses the current version
     * immediately before writing, which narrows the race window without removing it. New callers
     * should always pass the version they actually read.
     */
    expectedGraphVersion?: number | null
    source?: WorkflowGraphWriteSource
    routineDeleteRequest?: RoutineDeletionRequest
    routineSaraLocked?: boolean
    routineClass?: 'routine' | 'waechter'
    routineDailyLimit?: number | null
  }): Promise<{ graph_hash: string; graph_version: number; warnings: string[] }> {
    const access = await this.assertWorkflowWritable(input)
    const current = await this.db.selectFrom('automation_graph').select(['graph_version', 'graph_json'])
      .where('automation_id', '=', input.automationId).executeTakeFirst()
    const { shared_instructions: _submittedShared, routine_delete_request: _submittedDelete, routine_sara_locked: _submittedLock,
      routine_class: _submittedClass, routine_daily_limit: _submittedLimit, ...metadata } =
      input.graph.metadata ?? {}
    const previous = normalizeGraph(current?.graph_json)
    const storedMetadata = previous.metadata ?? {}
    // Only the server records authorship. Publishing, compiling or moving a node on
    // the canvas does not rewrite the instructions that another member contributed.
    const event = input.graph.nodes.some(node => node.type === 'trigger.event')
    const delegated = getDatabaseTenantContext()?.sharedWorkflow === true
    const track = delegated || storedMetadata.shared_instructions === true ||
      (!access.signoff_user_id && !access.scheduled && (event || access.event))
    const changedByMember = track && access.created_by !== input.userId && (!current ||
      hashCanonicalJson(compileWorkflowNodes(previous.nodes, previous.edges)) !==
      hashCanonicalJson(compileWorkflowNodes(input.graph.nodes, input.graph.edges)))
    const shared = delegated || changedByMember || storedMetadata.shared_instructions === true ||
      (current != null && storedMetadata.shared_instructions === undefined &&
        access.updated_by != null && access.updated_by !== access.created_by)
    const routineDeleteRequest = input.routineDeleteRequest ?? storedMetadata.routine_delete_request
    // RoutineService is the only writer of these fields. Generic graph payloads cannot set or clear it.
    const routineSaraLocked = input.routineSaraLocked ?? storedMetadata.routine_sara_locked
    const routineClass = input.routineClass ?? storedMetadata.routine_class
    const dailyLimit = input.routineDailyLimit === undefined ? storedMetadata.routine_daily_limit : input.routineDailyLimit
    const graph =
      !track && input.graph.metadata == null && routineClass === undefined && dailyLimit == null && routineDeleteRequest === undefined && routineSaraLocked === undefined
        ? input.graph
        : {
            ...input.graph,
            metadata: {
              ...metadata,
              ...(track ? { shared_instructions: shared } : {}),
              ...(routineClass === 'routine' || routineClass === 'waechter' ? { routine_class: routineClass } : {}),
              ...(dailyLimit == null ? {} : { routine_daily_limit: dailyLimit }),
              ...(routineDeleteRequest === undefined ? {} : { routine_delete_request: routineDeleteRequest }),
              ...(routineSaraLocked === undefined ? {} : { routine_sara_locked: routineSaraLocked }),
            },
          }
    const tools = await this.db
      .selectFrom('tool_catalog')
      .select(['tool_key', 'risk_level'])
      .where('status', '=', 'active')
      .execute()
    const nodeDefinitions = await this.getNodeRegistry(input.tenantId)
    const validation = compileWorkflowGraph(input.automationId, graph, {
      nodeDefinitions,
      tools,
    })

    const expectedGraphVersion =
      input.expectedGraphVersion === undefined
        ? current?.graph_version ?? null
        : input.expectedGraphVersion

    const written = await this.writeGraphWithOcc({
      db: this.db,
      automationId: input.automationId,
      graph,
      graphHash: validation.graph_hash,
      expectedGraphVersion,
    })

    return {
      graph_hash: written.graph_hash,
      graph_version: written.graph_version,
      warnings: validation.compiler_meta.warnings,
    }
  }

  async compileGraph(input: {
    tenantId: string
    automationId: string
    userId: string
    source?: WorkflowGraphWriteSource
    /**
     * AR18: the stored graph_version the caller means to compile (e.g. the version its own
     * saveGraph() just returned). A different stored version -- or no stored graph at all -- is
     * rejected as a stale write instead of compiling someone else's graph under this caller's
     * provenance.
     */
    expectedGraphVersion?: number
  }): Promise<{
    graph_hash: string
    graph_version: number
    compiled_hash: string
    compiler_meta: Record<string, unknown>
    compiled_ir: WorkflowCompiledIr
  }> {
    const access = await this.assertWorkflowWritable(input)
    const stored = await this.getGraph(input.tenantId, input.automationId)
    if (
      input.expectedGraphVersion !== undefined &&
      (stored.source !== 'stored' || stored.graph_version !== input.expectedGraphVersion)
    ) {
      throw new WorkflowGraphStaleWriteError(
        `Automation graph ${input.automationId} is not at the expected version ${input.expectedGraphVersion} (current version ${stored.graph_version ?? 'none'}); it was not compiled. Reload and retry.`,
        stored.graph_version,
        stored.source === 'stored' ? stored.graph_hash : null
      )
    }
    const tools = await this.db
      .selectFrom('tool_catalog')
      .select(['tool_key', 'risk_level'])
      .where('status', '=', 'active')
      .execute()
    const nodeDefinitions = await this.getNodeRegistry(input.tenantId)
    const compiled = compileWorkflowGraph(input.automationId, stored.graph, {
      nodeDefinitions,
      tools,
    })

    const unmappedItems = extractUnmappedLegacyItems(stored.graph)
    const compileStatus: 'clean' | 'partial_unmapped' =
      unmappedItems.length > 0 ? 'partial_unmapped' : 'clean'
    const compilerMeta = {
      ...compiled.compiler_meta,
      ...(compiled.mirror.trigger?.trigger_type === 'event' || stored.graph.metadata?.shared_instructions === true
        ? { shared_instructions: stored.graph.metadata?.shared_instructions === true ||
            (stored.graph.metadata?.shared_instructions === undefined &&
              Boolean(access?.updated_by && access.updated_by !== access.created_by)) }
        : {}),
      source: input.source ?? 'visual_builder',
      compile_status: compileStatus,
      unmapped_items: unmappedItems,
    }

    const persistCompilation = async (trx: Kysely<Database>) => {
      // getGraph() either returned a persisted row ('stored', unchanged here -- compileGraph
      // never rewrites already-persisted graph content, only saveGraph does) or a synthesized
      // default that has never been written ('derived_default'). Only the latter needs an
      // automation_graph write, and it must assert no row exists yet (expectedGraphVersion: null)
      // so a concurrent saveGraph() can't be silently clobbered by this compile-time persist.
      const version =
        stored.source === 'derived_default'
          ? (
              await this.writeGraphWithOcc({
                db: trx,
                automationId: input.automationId,
                graph: stored.graph,
                graphHash: compiled.graph_hash,
                expectedGraphVersion: null,
              })
            ).graph_version
          : (stored.graph_version as number)

      if (stored.source === 'stored') {
        // AR18: the IR above was compiled from the graph read before this transaction. Lock the
        // row and confirm it is still that version, so a save landing in between is rejected
        // rather than recorded as compiled.
        const current = await trx
          .selectFrom('automation_graph')
          .select(['graph_version', 'graph_hash'])
          .where('automation_id', '=', input.automationId)
          .forUpdate()
          .executeTakeFirst()
        if (current?.graph_version !== version) {
          throw new WorkflowGraphStaleWriteError(
            `Automation graph ${input.automationId} changed while it was being compiled (compiled version ${version}, current version ${current?.graph_version ?? 'none'}). Reload and retry.`,
            current?.graph_version ?? null,
            current?.graph_hash ?? null
          )
        }
      }

      await trx
        .insertInto('automation_compiled')
        .values({
          automation_id: input.automationId,
          compiled_version: version,
          compiled_ir: compiled.compiled_ir as any,
          compiled_hash: compiled.compiled_hash,
          compiled_at: new Date(),
          compiler_meta: compilerMeta as any,
        })
        .onConflict((oc) =>
          oc.column('automation_id').doUpdateSet({
            compiled_version: version,
            compiled_ir: compiled.compiled_ir as any,
            compiled_hash: compiled.compiled_hash,
            compiled_at: new Date(),
            compiler_meta: compilerMeta as any,
          })
        )
        .execute()

      // Legacy mirror tables (automation_trigger/filter/guard/action) are intentionally not
      // synchronized here anymore. Compiled graph + compiled IR is the only authoritative runtime
      // spine for workflow execution.

      await trx
        .updateTable('automation')
        .set({
          updated_by: input.userId,
          updated_at: new Date(),
        })
        .where('id', '=', input.automationId)
        .where('tenant_id', '=', input.tenantId)
        .execute()

      return version
    }
    const graphVersion = this.db.isTransaction
      ? await persistCompilation(this.db)
      : await this.db.transaction().execute(persistCompilation)

    return {
      graph_hash: compiled.graph_hash,
      graph_version: graphVersion,
      compiled_hash: compiled.compiled_hash,
      compiler_meta: compilerMeta,
      compiled_ir: compiled.compiled_ir,
    }
  }

  async publish(input: {
    tenantId: string
    automationId: string
    userId: string
    is_enabled?: boolean
    dry_run_only?: boolean
    enable_writes?: boolean
  }) {
    const { stopOnly } = await this.assertWorkflowWritable(input, input.is_enabled === false ? input : undefined)
    const patch: Record<string, unknown> = {
      updated_by: input.userId,
      updated_at: new Date(),
    }
    if (typeof input.is_enabled === 'boolean') patch.is_enabled = input.is_enabled
    if (!stopOnly && typeof input.dry_run_only === 'boolean') patch.dry_run_only = input.dry_run_only
    if (!stopOnly && typeof input.enable_writes === 'boolean') patch.enable_writes = input.enable_writes

    const apply = async (db: Kysely<Database>) => {
      if (input.is_enabled === true) {
        await resolveRoutineDeletionOnEnable(db, input.tenantId, input.automationId, input.userId)
      }
      await db.updateTable('automation').set(patch)
        .where('id', '=', input.automationId).where('tenant_id', '=', input.tenantId).execute()
    }
    if (input.is_enabled === true && !this.db.isTransaction) await this.db.transaction().execute(apply)
    else await apply(this.db)

    const automation = await new AutomationService(this.db).getById(input.tenantId, input.automationId)
    return { automation }
  }

  async run(input: {
    tenantId: string
    automationId: string
    userId: string
    dry_run_override?: boolean
    trigger?: 'manual' | 'schedule' | 'event' | 'resume'
    trigger_context?: Record<string, unknown>
  }) {
    await this.assertRoutineAccess(input)
    const compiled = await this.db
      .selectFrom('automation_compiled')
      .select(['automation_id'])
      .where('automation_id', '=', input.automationId)
      .executeTakeFirst()

    if (compiled) {
      return workflowRuntimeService.enqueueWorkflowRun({
        ...input,
        trigger: input.trigger || 'manual',
        trigger_context: input.trigger_context,
      })
    }

    return automationService.runNow(
      input.tenantId,
      input.automationId,
      input.userId,
      input.dry_run_override
    )
  }

  /** Stop a queued run without deleting its retained job or run history. */
  async cancelQueuedRun(input: { tenantId: string; runId: string; userId: string }) {
    return this.db.transaction().execute(async (trx) => {
      // Serialize against the worker's queued -> running compare-and-set. Once the
      // worker has claimed a run, this endpoint must not pretend to stop its tools.
      const run = await trx
        .selectFrom('automation_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (!run) throw new OperationError('Der Lauf wurde nicht gefunden.', 'NOT_FOUND', 404)
      if (run.user_id !== input.userId) {
        throw new OperationError(
          'Du kannst nur eigene wartende Läufe abbrechen.',
          'POLICY_VIOLATION',
          403
        )
      }
      if (run.status === 'blocked' && asObject(run.error).code === 'WORKFLOW_RUN_CANCELLED') {
        return { run }
      }
      if (run.status !== 'queued') {
        throw new OperationError(
          'Dieser Lauf wartet nicht mehr und kann hier nicht abgebrochen werden.',
          'CONFLICT',
          409
        )
      }
      const now = new Date()
      const cancelled = await trx
        .updateTable('automation_run')
        .set({
          status: 'blocked',
          finished_at: now,
          error: { code: 'WORKFLOW_RUN_CANCELLED', message: 'Der Lauf wurde abgebrochen.' },
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .where('status', '=', 'queued')
        .returningAll()
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('automation_trace_event')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          automation_run_id: run.id,
          trace_id: run.trace_id,
          node_id: 'run',
          event_type: 'run.cancelled',
          payload: { actor_user_id: input.userId, message: 'Der Lauf wurde abgebrochen.' },
          created_at: now,
        })
        .execute()
      // An explicit user cancellation is not a new routine failure notification.
      return { run: cancelled }
    })
  }

  async getRunDetails(input: { tenantId: string; runId: string; userId: string }) {
    const run = await this.db
      .selectFrom('automation_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run) {
      throw new OperationError('Automation run not found', 'NOT_FOUND', 404)
    }

    if (!(await this.mayReadContent(input, run))) {
      const [compiled, graph] = await Promise.all([
        this.db
          .selectFrom('automation_compiled')
          .selectAll()
          .where('automation_id', '=', run.automation_id)
          .executeTakeFirst(),
        this.db
          .selectFrom('automation_graph')
          .selectAll()
          .where('automation_id', '=', run.automation_id)
          .executeTakeFirst(),
      ])
      return {
        run: withoutRunContent(run),
        content_hidden: true,
        items: [],
        proposals: [],
        action_logs: [],
        trace_events: [],
        compiled,
        graph,
        run_result_snapshot: null,
        research_result: { artifact: null, report: null, evidence: [], stages: [] },
      }
    }

    const [
      items,
      proposals,
      traceEvents,
      compiled,
      graph,
      runResultSnapshot,
      resultArtifact,
      stageRows,
    ] = await Promise.all([
      this.db
        .selectFrom('automation_run_item')
        .selectAll()
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('ai_proposal')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('source_automation_run_id', '=', run.id)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('automation_trace_event')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('automation_compiled')
        .selectAll()
        .where('automation_id', '=', run.automation_id)
        .executeTakeFirst(),
      this.db
        .selectFrom('automation_graph')
        .selectAll()
        .where('automation_id', '=', run.automation_id)
        .executeTakeFirst(),
      this.db
        .selectFrom('automation_run_result_snapshot')
        .select(['status', 'updated_at', 'result_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('automation_run_id', '=', run.id)
        .executeTakeFirst(),
      this.db
        .selectFrom('workflow_result_artifact')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('hat_research_stage')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'asc')
        .execute(),
    ])
    const reportId =
      resultArtifact &&
      resultArtifact.content_json &&
      typeof (resultArtifact.content_json as Record<string, unknown>).report_id === 'string'
        ? ((resultArtifact.content_json as Record<string, unknown>).report_id as string)
        : null
    const [researchReport, researchEvidence] = reportId
      ? await Promise.all([
          this.db
            .selectFrom('hat_research_report')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', reportId)
            .executeTakeFirst(),
          this.db
            .selectFrom('hat_research_evidence')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('report_id', '=', reportId)
            .orderBy('created_at', 'desc')
            .limit(50)
            .execute(),
        ])
      : [null, []]
    const actionLogIds = collectRunItemActionLogIds(items)
    const [actionLogsByTrace, actionLogsById] = await Promise.all([
      this.db
        .selectFrom('action_log')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('trace_id', '=', run.trace_id)
        .orderBy('created_at', 'asc')
        .execute(),
      actionLogIds.length > 0
        ? this.db
            .selectFrom('action_log')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', actionLogIds)
            .orderBy('created_at', 'asc')
            .execute()
        : Promise.resolve([]),
    ])
    const actionLogMap = new Map<string, (typeof actionLogsByTrace)[number]>()
    for (const actionLog of [...actionLogsByTrace, ...actionLogsById]) {
      actionLogMap.set(actionLog.id, actionLog)
    }
    const actionLogs = [...actionLogMap.values()].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    )

    return {
      run,
      items,
      proposals,
      action_logs: actionLogs,
      trace_events: traceEvents,
      compiled,
      graph,
      run_result_snapshot: runResultSnapshot ?? null,
      research_result: {
        artifact: resultArtifact ?? null,
        report: researchReport ?? null,
        evidence: researchEvidence,
        stages: stageRows,
      },
    }
  }

  private async mayReadContent(
    input: { tenantId: string; userId: string },
    run: { automation_id: string; user_id: string | null }
  ) {
    const automation = await this.db
      .selectFrom('automation')
      .select(['signoff_user_id', 'created_by'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', run.automation_id)
      .executeTakeFirst()
    return readsRunContent(automation, run, input.userId)
  }

  async getRunTrace(input: { tenantId: string; runId: string; userId: string }) {
    const run = await this.db
      .selectFrom('automation_run')
      .select(['id', 'trace_id', 'status', 'automation_id', 'user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()

    if (!run) {
      throw new OperationError('Automation run not found', 'NOT_FOUND', 404)
    }

    if (!(await this.mayReadContent(input, run))) {
      return {
        run_id: run.id,
        trace_id: run.trace_id,
        status: run.status,
        content_hidden: true,
        count: 0,
        trace_events: [],
      }
    }

    const traceEvents = await this.db
      .selectFrom('automation_trace_event')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('automation_run_id', '=', run.id)
      .orderBy('created_at', 'asc')
      .execute()

    return {
      run_id: run.id,
      trace_id: run.trace_id,
      status: run.status,
      count: traceEvents.length,
      trace_events: traceEvents,
    }
  }
}

export const workflowBuilderService = new WorkflowBuilderService()
