import type { NativeToolCall, NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import { canonicalAgentToolSchemas, workspaceReadSingleSchema } from '../tools/schemas'
import { findCanonicalAgentToolRegistryEntry, onlyReads } from '../tools/registry'
import { parseSchemaJson } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { repairToolArgumentsJson } from '../../../ai-runtime/tools/ToolArgumentJsonRepair'
import { artifactCreateSource } from '../tools/executor/artifactCreateSource'
import { parseDocumentSpec } from '../../../artifacts/render/documentSpec'
import { AIToolCallTraceService } from '../../../ai-runtime/traces/AIToolCallTraceService'
import type { getDatabase } from '../../../config/database'
import Ajv2020 from 'ajv/dist/2020'

/** Before private-note extraction and dispatch: authorization and all native checks still follow. */
export function repairCanonicalToolArgumentSyntax(calls: NativeToolCall[], offered: NativeToolDefinition[]): NativeToolCall[] {
  return calls.map(call => {
    if (call.name === 'chat_message_create' && !call.validationError && offered.some(tool => tool.name === call.name) &&
        Object.keys(call.arguments).length === 1 && 'arguments' in call.arguments) {
      const wrapped = call.arguments.arguments
      const value = typeof wrapped === 'string' ? parseSchemaJson(wrapped)?.value : wrapped
      if (canonicalAgentToolSchemas.chat_message_create.safeParse(value).success) {
        const receipt = { kind: 'reply_arguments', detail: 'Opened the complete reply in arguments without changing its fields.' }
        console.info('[tool_argument_normalization]', { tool: call.name, repair_kind: receipt.kind })
        return { ...call, arguments: value as Record<string, unknown>, argumentSyntaxRepairs: [...call.argumentSyntaxRepairs ?? [], receipt] }
      }
    }
    if (call.validationError?.code !== 'TOOL_ARGUMENTS_INVALID_JSON' || !call.rawArgumentsText) return call
    const definition = offered.find(tool => tool.name === call.name)
    if (!definition) return call
    const properties = definition.inputSchema.properties as Record<string, unknown> | undefined
    const required = definition.inputSchema.required as string[] | undefined
    // Only the existing optional activity annotation is admitted here. Business fields,
    // undeclared metadata and required root members are never promoted out of a source.
    const optionalRootFields = properties && Object.hasOwn(properties, 'status_message') &&
      !required?.includes('status_message') ? ['status_message'] : []
    const repaired = repairToolArgumentsJson(call.rawArgumentsText, candidate => {
      // Carriers have a delivered wrapper schema. Their operation/loaded-schema resolution
      // and business arguments still pass the unchanged native dispatcher afterward.
      if (call.name === 'execute' || call.name === 'capability_use') {
        // The dispatcher takes the activity line beside a carrier although the offer does not list it. It decides nothing.
        const { status_message, ...carrier } = candidate
        if (status_message !== undefined && typeof status_message !== 'string') return false
        try { return new Ajv2020({ strict: true, logger: false }).compile(definition.inputSchema)(carrier) === true }
        catch { return false }
      }
      // Null is the existing empty metadata carrier, never a new business field. Non-null
      // private proposals need their existing separate admission and are not syntax-repaired.
      const business = { ...candidate }
      if (Object.hasOwn(business, 'private_read_notes')) {
        const properties = definition.inputSchema.properties as Record<string, unknown> | undefined
        if (business.private_read_notes !== null || !properties?.private_read_notes) return false
        delete business.private_read_notes
      }
      const schema = call.name === 'workspace_read' && !('reads' in business) ? workspaceReadSingleSchema
        : canonicalAgentToolSchemas[call.name as keyof typeof canonicalAgentToolSchemas]
          ?? findCanonicalAgentToolRegistryEntry(call.name)?.schema
      const parsed = schema?.safeParse(business)
      if (!parsed?.success) return false
      if (call.name === 'artifact_create' && business.type === 'document') {
        try {
          const source = artifactCreateSource(parsed.data as Parameters<typeof artifactCreateSource>[0])
          parseDocumentSpec({ schema: source.schema, ...source.spec as Record<string, unknown> })
        } catch { return false }
      }
      return true
    }, { optionalRootFields })
    if (!repaired) return call
    // A text that stops behind a complete value also fits a schema whose optional fields were lost with the rest. A read
    // may close its brackets then. A change, a carrier and a call nobody described may not: the model writes it again.
    if (repaired.kinds.includes('unclosed_brackets') && !onlyReads(call.name, repaired.value)) return call
    console.info('[tool_argument_json_repair_applied]', {
      tool: call.name, tool_call_id: call.id, original_args_hash: repaired.originalArgsHash,
      applied_edits: repaired.appliedEdits, candidate_count: repaired.candidateCount,
      valid_candidate_count: repaired.validCandidateCount,
    })
    const { validationError: _error, rawArgumentsText: _raw, ...original } = call
    return { ...original, arguments: repaired.value, argumentSyntaxRepairs: repaired.kinds.map(kind => ({
      kind: `json_syntax_${kind}`, detail: 'Repaired JSON syntax only; all authored values were retained and the complete existing tool schema validated.',
    })) }
  })
}

/** The write-ahead step is real now. Never put raw argument text in logs or model results. */
export async function recordToolArgumentSyntaxStep(db: ReturnType<typeof getDatabase>,
  tenantId: string, runId: string, stepId: string,
  call: Pick<NativeToolCall, 'id' | 'name' | 'argumentSyntaxRepairs'> & { parentToolUseId?: string; readIndex?: number }): Promise<void> {
  if (!call.argumentSyntaxRepairs?.length) return
  if (call.readIndex !== undefined && call.readIndex !== 0) return
  await new AIToolCallTraceService(db).bindMalformedStep({ tenant_id: tenantId, run_id: runId,
    tool_call_id: call.parentToolUseId ?? call.id, step_id: stepId })
  if (call.argumentSyntaxRepairs?.length) console.info('[tool_argument_json_repair]', {
    tool: call.name, repair_kind: call.argumentSyntaxRepairs.map(repair => repair.kind).join(','), run_id: runId, step_id: stepId,
  })
}
