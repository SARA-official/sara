import { resolveDataChangeHandles } from './dataChangeHandles'
import { shapeDataChange } from '../../../records/dataChangeShapes'
import { bindDataChangeOwnerStatement } from './dataChangeOwnerStatement'
import { dataChangeRejectedCall } from './dataChange'
import { bindDataChangeObservationContract, type DataChangeObservationContract } from './dataChangeProvenance'
import type { NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import type { CanonicalAgentExecutorInput } from '../tools/executor'
import { resolveCatalogOperationHandles } from '../tools/executor/capabilityTools'
import type { LoopState } from './loopPromptCompaction'
import { admitChatRecordChangeCarrier, CHAT_EXECUTE, isChatExecutionCarrier } from './toolSchemaProjection'
import { dispatchCanonicalNativeTool } from './tool-execution/canonicalToolDispatch'

type RecordChangeState = Pick<LoopState, 'chatToolWireCalls' | 'messages' | 'messageCompactionMetadata' | 'referenceStore'>
interface RecordChangeAdmissionInput {
  state: RecordChangeState
  db: Parameters<typeof resolveCatalogOperationHandles>[0]['db']
  tenantId: string
  agentId: string
  userId: string | null
  authorizedTools: Parameters<typeof admitChatRecordChangeCarrier>[1]['authorizedTools']
  loadedTools: readonly string[]
  executeOffered: boolean
  codeRunAllowed?: boolean
  recordOperationsOnly: boolean
  timeZone?: string
  sourceAdapter: { executeTool: (input: CanonicalAgentExecutorInput) => Promise<string> }
  buildExecutorRuntime: (toolCallId: string | null) => CanonicalAgentExecutorInput['runtime']
}

/** Same ordered admission as the loop: retain the wire, resolve handles, then admit serially. */
export async function admitChatRecordChangeCalls(calls: NativeToolCall[], input: RecordChangeAdmissionInput): Promise<NativeToolCall[]> {
  const { state } = input
  for (const call of calls) if (isChatExecutionCarrier(call.name)) {
    state.chatToolWireCalls!.set(call.id, { tool: call.name, payload: structuredClone(call.arguments) })
  }
  const catalogOperations = await resolveCatalogOperationHandles({ db: input.db, tenantId: input.tenantId,
    availableTools: input.authorizedTools.map(tool => tool.name), loadedTools: input.loadedTools },
    calls.filter(call => isChatExecutionCarrier(call.name)).map(call => call.name === CHAT_EXECUTE ? call.arguments.operation : call.arguments.tool_name))
  const admittedCalls: NativeToolCall[] = []
  for (const call of calls) {
    let canonicalCall = call
    let held: ReturnType<typeof resolveDataChangeHandles> | undefined
    if (call.name === CHAT_EXECUTE && call.arguments.operation === 'data.change' && !call.validationError) {
      try {
        const executorInput: CanonicalAgentExecutorInput = {
          tenantId: input.tenantId, agentId: input.agentId, userId: input.userId,
          toolName: call.name as CanonicalAgentExecutorInput['toolName'], payload: call.arguments, referenceStore: state.referenceStore,
          runtime: input.buildExecutorRuntime(call.id),
        }
        const asked = shapeDataChange(call.arguments.arguments)
        await bindDataChangeOwnerStatement(asked, executorInput, input.db)
        held = resolveDataChangeHandles(asked, executorInput)
        canonicalCall = {...call, arguments:{...call.arguments, arguments:held.change}}
        const wire = state.chatToolWireCalls?.get(call.id)
        if (wire) { wire.resolvedDataChange = held.change; wire.sourceVersions = held.sourceVersions }
      } catch (error) { admittedCalls.push(dataChangeRejectedCall(call, error)); continue }
    }
    const admitted = await admitChatRecordChangeCarrier(canonicalCall, {
      authorizedTools: input.authorizedTools, loadedTools: input.loadedTools,
      executeOffered: input.executeOffered, codeRunAllowed: input.codeRunAllowed, catalogOperations, recordOperationsOnly: input.recordOperationsOnly,
    }, {
      agentId: input.agentId, timeZone: input.timeZone, contactVersion: held?.contactVersion, sourceVersions: held?.sourceVersions,
      trustedResults: state.messages.filter(message =>
        state.messageCompactionMetadata.get(message)?.provenance === 'structured_tool_result'),
      executeNative: (toolName, payload) => dispatchCanonicalNativeTool(input.sourceAdapter, {
        tenantId: input.tenantId, agentId: input.agentId, userId: input.userId,
        toolName, payload, referenceStore: state.referenceStore, runtime: {...input.buildExecutorRuntime(call.id), dataChangeContract: true},
      }),
    })
    admittedCalls.push(...admitted)
    // Retain the original carrier for each durable native step, including composed field changes.
    for (const resolved of admitted) if (resolved.id !== call.id)
      state.chatToolWireCalls!.set(resolved.id, {tool: call.name, payload: structuredClone(call.arguments), resolvedDataChange: held?.change, sourceVersions: held?.sourceVersions})
  }
  return admittedCalls
}

export function hasChatRecordChangeContract(state: Pick<LoopState, 'chatToolWireCalls'> & Partial<Pick<LoopState, 'messages' | 'messageCompactionMetadata'>>, toolCallId: string | null): false | DataChangeObservationContract {
  const wire = toolCallId ? state.chatToolWireCalls?.get(toolCallId) : null
  if (wire?.payload.operation !== 'data.change') return false
  try { return bindDataChangeObservationContract(wire.resolvedDataChange ?? wire.payload.arguments, (state.messages ?? []).filter(message =>
    state.messageCompactionMetadata?.get(message)?.provenance === 'structured_tool_result'), wire.sourceVersions) } catch { return false }
}

export function isChatCarrierAdmissionRefusal(error: NativeToolCall['validationError']): boolean | undefined {
  return error?.code === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' || error?.code.startsWith('DATA_CHANGE_')
}

export function projectChatRecordChangeRefusal(result: string, error: NativeToolCall['validationError']): string {
  return error?.code.startsWith('DATA_CHANGE_')
    ? JSON.stringify({...JSON.parse(result), outcome: 'rejected', code: error.code,
        what: 'data.change', where: null, id: null, state_after: null, transition: null}) : result
}
