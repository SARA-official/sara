import type { CapabilityGapEvaluatorInput, CapabilityGapEvaluatorResult } from './types'

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function hasAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

function unique(items: string[]): string[] {
  return Array.from(new Set(items.filter(Boolean)))
}

const SIMPLE_CHAT_PATTERNS = [
  /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|what can you do)\b/,
  /\b(explain|summarize|draft|write|brainstorm|translate)\b/,
]

const SIMPLE_SUPPORTED_PATTERNS = [
  /\b(add|create|make)\s+(a\s+)?task\b/,
  /\bshow\s+(my\s+)?(tasks|calendar|emails|contacts)\b/,
  /\bsearch\s+(for\s+)?(emails|contacts|tasks|calendar)\b/,
]

const HIGH_VOLUME_PATTERNS = [
  /\b(all|every|bulk|many|hundreds|thousands|entire|whole|across|batch)\b/,
  /\bcleanup|clean up|deduplicate|duplicates|group them|classify all|analyze all|find all\b/,
]

const SIDE_EFFECT_PATTERNS = [
  /\b(unsubscribe|delete|remove|merge|update|send|archive|cancel|repair|fix|clean up|deduplicate)\b/,
]

const PERSISTENT_PATTERNS = [
  /\b(ongoing|incoming|monitor|track|system to|automatically|remember progress|resume|workflow)\b/,
  /\b(all|every|bulk|batch|across)\b/,
]

const VERIFICATION_PATTERNS = [
  /\b(verify|verification|confirm|check again|afterwards|follow up|safe|rollback|audit)\b/,
  /\b(unsubscribe|merge|delete|repair|external)\b/,
]

const WORKFLOW_PATTERNS = [
  /\b(workflow|system|pipeline|process|playbook|classifier|extractor|adapter|read model)\b/,
  /\b(extract deadlines|group.*project|classify incoming|prepare follow ups|find broken)\b/,
]

export class CapabilityGapEvaluator {
  evaluate(input: CapabilityGapEvaluatorInput): CapabilityGapEvaluatorResult {
    const normalized = normalizeText(input.user_message)
    const accepted = input.tool_router_result?.accepted || []
    const activeToolKeys = new Set(input.active_tools.map((tool) => tool.tool_key))

    const simpleChat = hasAny(normalized, SIMPLE_CHAT_PATTERNS) && normalized.length < 180
    const simpleSupported =
      hasAny(normalized, SIMPLE_SUPPORTED_PATTERNS) ||
      accepted.some((candidate) => activeToolKeys.has(candidate.tool_key))

    const highVolume = hasAny(normalized, HIGH_VOLUME_PATTERNS)
    const sideEffecting = hasAny(normalized, SIDE_EFFECT_PATTERNS)
    const persistent = hasAny(normalized, PERSISTENT_PATTERNS)
    const verification = hasAny(normalized, VERIFICATION_PATTERNS)
    const workflow = hasAny(normalized, WORKFLOW_PATTERNS)
    const weakRouter =
      accepted.length === 0 && (input.tool_router_result?.candidates.length || 0) > 0
    const complexLength = normalized.length > 220
    const unknownWorkflow = workflow || (highVolume && (weakRouter || accepted.length === 0))

    const shouldStart =
      !simpleChat &&
      !simpleSupported &&
      (unknownWorkflow ||
        (highVolume && sideEffecting) ||
        (persistent && workflow) ||
        complexLength)

    const detectedObjects = unique([
      /\b(email|emails|inbox|newsletter|newsletters)\b/.test(normalized) ? 'email' : '',
      /\b(contact|contacts|lead|leads|company|companies)\b/.test(normalized) ? 'crm_record' : '',
      /\b(invoice|invoices|receipt|receipts)\b/.test(normalized) ? 'invoice' : '',
      /\b(contract|contracts|deadline|deadlines)\b/.test(normalized) ? 'document' : '',
      /\b(task|tasks|follow up|follow ups)\b/.test(normalized) ? 'task' : '',
    ])

    const detectedDomain =
      detectedObjects.includes('email') || detectedObjects.includes('invoice')
        ? 'email'
        : detectedObjects.includes('crm_record')
          ? 'crm'
          : detectedObjects.includes('document')
            ? 'documents'
            : null

    const detectedSideEffects = unique([
      /\bunsubscribe\b/.test(normalized) ? 'external_unsubscribe' : '',
      /\b(delete|remove)\b/.test(normalized) ? 'delete' : '',
      /\bmerge|deduplicate|duplicates\b/.test(normalized) ? 'merge' : '',
      /\b(send|follow up|reply)\b/.test(normalized) ? 'external_send' : '',
      /\b(update|repair|fix|clean up)\b/.test(normalized) ? 'internal_write' : '',
    ])

    const missingCapabilities = unique([
      highVolume ? 'bulk_candidate_scanner' : '',
      persistent ? 'persistent_state_tracker' : '',
      sideEffecting ? 'safe_execution_tool' : '',
      verification ? 'verification_evaluator' : '',
      workflow ? 'workflow_spec_builder' : '',
      weakRouter ? 'tool_gap_analyzer' : '',
      detectedObjects.length > 0 ? `${detectedObjects[0]}_classifier` : 'domain_classifier',
    ])

    const sideEffectLevel = detectedSideEffects.includes('delete')
      ? 'delete'
      : detectedSideEffects.includes('external_send') ||
          detectedSideEffects.includes('external_unsubscribe')
        ? 'external_write'
        : detectedSideEffects.includes('internal_write') || detectedSideEffects.includes('merge')
          ? 'internal_write'
          : 'read_only'

    const riskLevel =
      sideEffectLevel === 'delete'
        ? 'high'
        : sideEffectLevel === 'external_write' || sideEffectLevel === 'internal_write'
          ? 'medium'
          : highVolume
            ? 'low'
            : 'safe'

    const confidence = shouldStart
      ? Math.min(
          0.95,
          0.45 +
            (highVolume ? 0.15 : 0) +
            (sideEffecting ? 0.15 : 0) +
            (workflow ? 0.12 : 0) +
            (persistent ? 0.08 : 0) +
            (verification ? 0.05 : 0)
        )
      : simpleSupported
        ? 0.85
        : 0.35

    return {
      can_execute_with_existing_tools: !shouldStart,
      should_start_capability_run: shouldStart,
      reason: shouldStart
        ? highVolume && sideEffecting
          ? 'high_volume_side_effecting_workflow_requires_capability_run'
          : weakRouter
            ? 'tool_router_gap_for_complex_workflow'
            : 'complex_reusable_workflow_requires_capability_run'
        : simpleSupported
          ? 'existing_tools_or_simple_flow_sufficient'
          : 'ordinary_chat_or_clarification_flow',
      missing_capabilities: shouldStart ? missingCapabilities : [],
      recommended_run_type: shouldStart ? 'capability_build' : null,
      safe_initial_mode: sideEffectLevel === 'read_only' ? 'analyze_only' : 'dry_run_only',
      risk_level: riskLevel,
      side_effect_level: sideEffectLevel,
      requires_persistent_state: persistent,
      requires_verification: verification || sideEffecting,
      requires_new_tool: shouldStart,
      detected_domain: detectedDomain,
      detected_objects: detectedObjects,
      detected_side_effects: detectedSideEffects,
      detected_volume: highVolume ? 'high' : complexLength ? 'medium' : 'unknown',
      confidence,
    }
  }
}

export const capabilityGapEvaluator = new CapabilityGapEvaluator()
export const capabilityGapEvaluatorInternals = { normalizeText }
