import { hashCapabilityGraphValue } from '../capabilities/CapabilityGraphContracts'
import { ToolBrokerError, normalizeToolBrokerError } from '../errors/ToolBrokerError'
import type { ExecuteToolBrokerReadOutput } from '../ToolBrokerService'
import type { ToolBrokerRunService } from '../ToolBrokerRunService'
import { authorizeInternalSourceSet } from './InternalCapabilityRead'
import { buildInternalReadResult, type ToolBrokerInternalCapabilityExecutor, type ToolBrokerInternalExecution } from './InternalCapabilityExecutors'
import { assertReadableWorkspaceReference, readWorkspaceReferences, workspaceReferenceSelectors } from './WorkspaceReadReferences'

export type WorkspaceRequestReader = (workspace: Record<string, any>) => Promise<ExecuteToolBrokerReadOutput>
export type WorkspaceReadRequestOperation = (read: WorkspaceRequestReader) => Promise<unknown>

/** One normal internal Broker lifecycle owns a dynamic group of canonical workspace reads.
 * The callback is server-owned, never parsed from tool/model input. It cannot change identity,
 * graph, signal, reader registry or the authorization performed by each leaf executor.
 */
export function workspaceReadRequestExecutor(executor: ToolBrokerInternalCapabilityExecutor,
  operation: WorkspaceReadRequestOperation, runs: ToolBrokerRunService): ToolBrokerInternalCapabilityExecutor {
  return {
    capability_id: executor.capability_id, capability_version: executor.capability_version,
    entity: executor.entity, resource: executor.resource,
    canHandle: intent => executor.canHandle(intent),
    validateIntent: intent => {
      const validated = executor.validateIntent(intent)
      // This is the request container, not a one-mail count. Every member retains its own count.
      return { ...validated, count: undefined }
    },
    readAvailability: (snapshot, intent) => executor.readAvailability(snapshot, intent),
    async execute(input) {
      if (!input.brokerRunId || !input.brokerAdapter || !input.requestedBy || input.surface !== 'api')
        throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', message: 'A workspace request group requires its authenticated server API Broker run.', retryable: false })
      const runId = input.brokerRunId
      const audit: Array<Record<string, any>> = []
      const pending = new Set<Promise<unknown>>()
      let closing = false, sequence = 0, lastPulse = Date.now()
      const one: WorkspaceRequestReader = async workspace => {
        if (closing) throw new ToolBrokerError({ code: 'CANCELLED', message: 'The workspace request has ended; no further source was read.', retryable: false })
        const entry: Record<string, any> = { sequence: ++sequence, workspace, started_at: new Date().toISOString() }
        audit.push(entry)
        try {
          input.signal.throwIfAborted()
          const intent = executor.validateIntent({ ...input.intent, workspace, count: workspace.count })
          const execution = await executor.execute({ ...input, intent, resultFits: undefined })
          assertReadableWorkspaceReference(workspace, execution.records)
          if (execution.sourceAuthorization && !await authorizeInternalSourceSet({ executor,
            tenantId: input.tenantId, requestedBy: input.requestedBy, intent,
            sourceAuthorization: execution.sourceAuthorization }))
            throw new ToolBrokerError({ code: 'INVALID_EXECUTION_CONTEXT', message: 'A workspace member source is no longer authorized.', retryable: false })
          const result = buildInternalReadResult({ intent, execution, traceId: input.traceId,
            adapter: input.brokerAdapter!, resource: executor.resource })
          const output: ExecuteToolBrokerReadOutput = { broker_run_id: runId, trace_id: input.traceId,
            capability: { id: executor.capability_id, version: executor.capability_version,
              adapter_id: input.brokerAdapter!.id, adapter_version: input.brokerAdapter!.version }, result, suggested_sources: [] }
          entry.output = output
          entry.source_refs = execution.source_refs
          if (Date.now() - lastPulse >= 30_000) {
            lastPulse = Date.now()
            await runs.recordSemanticProgress({ tenantId: input.tenantId, runId })
          }
          return output
        } catch (error) {
          const normalized = normalizeToolBrokerError(error, { aborted: input.signal.aborted, provider: 'sara', entity: 'workspace' })
          entry.error = { code: normalized.code, message: normalized.message }
          throw normalized
        } finally { entry.finished_at = new Date().toISOString() }
      }
      const read: WorkspaceRequestReader = workspace => {
        const work = (async () => {
          const selectors = workspaceReferenceSelectors(workspace)
          if (!selectors) return one(workspace)
          // The list is page-first, not a truncated aggregate. Each page retains its native cursor.
          const pages = await readWorkspaceReferences(workspace, one)
          const outputs = pages.map(item => ({ ref: item.ref, output: item.page }))
          // Used by the server Composer; no new model tool/parameter envelope.
          return { ...outputs[0]!.output, reference_pages: outputs } as ExecuteToolBrokerReadOutput
        })()
        pending.add(work)
        void work.then(() => pending.delete(work), () => pending.delete(work))
        return work
      }
      let failure: unknown, failed = false
      try { await operation(read) } catch (error) { failed = true; failure = error }
      finally {
        closing = true
        // A rejected sibling must not leave a later source read outside this run's audit/terminal.
        while (pending.size) await Promise.allSettled([...pending])
      }
      const records = audit.sort((a, b) => a.sequence - b.sequence)
      await runs.appendEvents(records.map(entry => ({ tenantId: input.tenantId, runId,
        category: 'semantic_progress' as const, eventType: 'workspace.member.read', phase: 'waiting_for_provider',
        status: entry.error ? 'failed' : entry.output?.result.status ?? 'completed',
        safeDetail: { sequence: entry.sequence, selector_sha256: hashCapabilityGraphValue(entry.workspace),
          domain: entry.workspace.domain, read_mode: entry.workspace.read_mode ?? 'list',
          reference: entry.workspace.thread_ref ?? entry.workspace.record_ref ?? null,
          record_count: entry.output?.result.records.length ?? 0, error_code: entry.error?.code ?? null,
          result_path: `result.records[${entry.sequence - 1}]`, started_at: entry.started_at, finished_at: entry.finished_at },
      })))
      if (failed) {
        // Existing failure terminalization preserves this complete audit, using the normal
        // immutable result backing when it does not fit inline. No successful member disappears.
        await runs.transition({ tenantId: input.tenantId, runId, from: ['waiting_for_provider'], to: 'waiting_for_provider',
          result: { schema: 'sara.workspace-request-audit.v1', broker_run_id: runId, trace_id: input.traceId, result: { records } } })
        const refused = records.find(entry => entry.error?.code === 'AUTHORIZATION_DENIED')
        if (refused) throw new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: refused.error.message,
          retryable: false, safe_details: { member_sequence: refused.sequence,
            reference: refused.workspace.record_ref ?? refused.workspace.thread_ref ?? null } })
        throw failure
      }
      const outputs = records.flatMap(entry => entry.output ? [entry.output as ExecuteToolBrokerReadOutput] : [])
      return { status: records.some(entry => entry.error || entry.output?.result.status === 'partial') ? 'partial' : 'success',
        records, source_refs: [...new Set(records.flatMap(entry => entry.source_refs ?? []))],
        limitations: ['One request-owned workspace run; every member retains its exact result, scope, and native continuation in the audit.'],
        complete_for_request: !records.some(entry => entry.error), returned_count: records.length,
        examined_count: records.length, omitted_count: 0, has_more: false, negative_claims_allowed: false,
        effective_query_terms: [], dropped_query_terms: [], order_by: 'request_member_sequence', candidate_pool_limit: outputs.length,
      } satisfies ToolBrokerInternalExecution
    },
  }
}
