import { compactRuntimeFailureDiagnosticsForModel, detectRuntimeFailures, KyselyAgentSessionRuntimeDiagnosticEventAdapter, runtimeFailureDiagnosticIdempotencyKey } from '../../../ai-runtime/usage/RuntimeFailureDiagnostics'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import { hashText } from './loopLifecycle'
import { pushDiagnosticMessage, type LoopState } from './loopPromptCompaction'
import type { Db } from './loopHelpers'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { AnyRuntimeEventDraft } from './runtimeEvents'

type LoopToolEventsContext = {
  db: Db
  state: LoopState
  normalizedInput: Awaited<ReturnType<typeof prepareLoopBootstrap>>['normalizedInput']
  emitLifecycleEvents: (drafts: readonly AnyRuntimeEventDraft[]) => Promise<unknown>
}

export const emitNewRuntimeFailureDiagnostics = async (ctx: LoopToolEventsContext): Promise<{
    codes: Set<string>
    messages: string[]
  }> => {
    const report = detectRuntimeFailures(ctx.state.runtimeFailureObservations)
    const diagnostics = report.diagnostics.filter(
      (item) =>
        !ctx.state.emittedRuntimeDiagnosticKeys.has(runtimeFailureDiagnosticIdempotencyKey(item))
    )
    if (diagnostics.length === 0) return { codes: new Set<string>(), messages: [] }
    const freshReport = { ...report, diagnostics, truncated: false }
    for (const item of diagnostics) {
      ctx.state.emittedRuntimeDiagnosticKeys.add(runtimeFailureDiagnosticIdempotencyKey(item))
    }
    await new KyselyAgentSessionRuntimeDiagnosticEventAdapter(ctx.db as any)
      .persist({
        tenantId: ctx.normalizedInput.tenantId,
        sessionId: ctx.state.session.id,
        runId: ctx.state.run.id,
        report: freshReport,
      })
      .catch((error) => {
        console.warn('[Canonical agent runtime] Failed to persist compact runtime diagnostic', {
          event: 'canonical_agent_runtime_diagnostic_persist_failed',
          run_ref_hash: hashText(ctx.state.run.id),
          error_name: error instanceof Error ? error.name.slice(0, 120) : 'UnknownError',
        })
      })
    const compact = compactRuntimeFailureDiagnosticsForModel(freshReport)
    return {
      codes: new Set(diagnostics.map((item) => item.code)),
      messages: compact ? [compact] : [],
    }
  }

export const appendRuntimeDiagnostics = (ctx: LoopToolEventsContext, messages: readonly string[]): ChatMessage[] => {
    const appended: ChatMessage[] = []
    for (const message of messages) {
      pushDiagnosticMessage(ctx.state, message)
      appended.push(ctx.state.messages[ctx.state.messages.length - 1]!)
    }
    return appended
  }

export const emitToolStarted = async (ctx: LoopToolEventsContext, params: {
    stepId: string
    stepIndex: number
    toolCallId: string
    toolKey: string
    argumentKeys: string[]
  }): Promise<void> => {
    const display = { display_key: `tools.${params.toolKey}.label`, display_params: {} }
    await ctx.emitLifecycleEvents([{
      event_id: runtimeEventDedupId('step', params.stepId, 'started'),
      tenant_id: ctx.normalizedInput.tenantId,
      session_id: ctx.state.session.id,
      run_id: ctx.state.run.id,
      step_id: params.stepId,
      type: 'step.started',
      payload_json: { status_key: 'running', step_index: params.stepIndex, display },
    }, {
      event_id: runtimeEventDedupId('tool', params.stepId, 'requested'),
      tenant_id: ctx.normalizedInput.tenantId,
      session_id: ctx.state.session.id,
      run_id: ctx.state.run.id,
      step_id: params.stepId,
      type: 'tool.requested',
      payload_json: {
        status_key: 'running',
        tool_key: params.toolKey,
        tool_call_id: params.toolCallId,
        display,
        argument_keys: [...params.argumentKeys].sort(),
      },
    }])
  }

export const toolProgressDraft = (ctx: LoopToolEventsContext, params: {
    stepId: string
    toolCallId: string
    toolKey: string
    progressKey: string
  }): AnyRuntimeEventDraft => ({
    event_id: runtimeEventDedupId('tool', params.stepId, 'progress', params.progressKey),
    tenant_id: ctx.normalizedInput.tenantId,
    session_id: ctx.state.session.id,
    run_id: ctx.state.run.id,
    step_id: params.stepId,
    type: 'tool.progress',
    occurred_at: new Date().toISOString(),
    payload_json: {
      status_key: 'running',
      tool_key: params.toolKey,
      tool_call_id: params.toolCallId,
      // Existing progress producers expose phase keys but no counts. Zero-of-zero is the
      // explicit indeterminate numeric state; no percentage or prose is fabricated.
      progress: { completed: 0, total: 0, label_key: params.progressKey },
    },
  })

export const emitToolFinished = async (ctx: LoopToolEventsContext, params: {
    stepId: string
    stepIndex: number
    toolCallId: string
    toolKey: string
    durationMs: number
    failed: boolean
    replayedFailure?: boolean
    errorCode?: string | null
    retryable?: boolean
  }): Promise<void> => {
    if (params.failed) {
      const failure = {
        status_key: 'failed' as const,
        retryable: params.retryable ?? false,
        error_code: params.errorCode || 'TOOL_EXECUTION_FAILED',
      }
      await ctx.emitLifecycleEvents([{
        event_id: runtimeEventDedupId('tool', params.stepId, 'failed'),
        tenant_id: ctx.normalizedInput.tenantId,
        session_id: ctx.state.session.id,
        run_id: ctx.state.run.id,
        step_id: params.stepId,
        type: 'tool.failed',
        payload_json: {
          ...failure,
          tool_key: params.toolKey,
          tool_call_id: params.toolCallId,
        },
      }, {
        event_id: runtimeEventDedupId('step', params.stepId, 'failed'),
        tenant_id: ctx.normalizedInput.tenantId,
        session_id: ctx.state.session.id,
        run_id: ctx.state.run.id,
        step_id: params.stepId,
        type: 'step.failed',
        payload_json: { ...failure, step_index: params.stepIndex },
      }])
      return
    }

    await ctx.emitLifecycleEvents([{
      event_id: runtimeEventDedupId('tool', params.stepId, 'completed'),
      tenant_id: ctx.normalizedInput.tenantId,
      session_id: ctx.state.session.id,
      run_id: ctx.state.run.id,
      step_id: params.stepId,
      type: 'tool.completed',
      payload_json: {
        status_key: params.replayedFailure ? 'blocked' : 'completed',
        ...(params.replayedFailure ? { state: 'terminal_source_failure_replayed' } : {}),
        tool_key: params.toolKey,
        tool_call_id: params.toolCallId,
        duration_ms: params.durationMs,
      },
    }, {
      event_id: runtimeEventDedupId('step', params.stepId, 'completed'),
      tenant_id: ctx.normalizedInput.tenantId,
      session_id: ctx.state.session.id,
      run_id: ctx.state.run.id,
      step_id: params.stepId,
      type: 'step.completed',
      payload_json: { status_key: params.replayedFailure ? 'blocked' : 'completed', ...(params.replayedFailure ? { state: 'terminal_source_failure_replayed' } : {}), step_index: params.stepIndex },
    }])
  }
