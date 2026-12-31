// Partition one model response at every call that could change something. What a tool declares about its effect decides,
// for some together with an argument, there is no list of names here. Calls of one response cannot see each other's
// results, so nothing but a change separates them. What a capability lookup loads is registered after the whole batch.
// A program runs beside the others too: the executor holds back each of its writes until they have settled. It closes
// the wave if it can write, so nothing after it reads the state before that write.
import { CHAT_PROGRAM } from '../sdk/chatProgramName'
import { mayWriteInSdk } from '../sdk/sdkSurface'
import { decodeExecutionArguments } from '../runtime/toolSchemaProjection'
import { onlyReads } from '../tools/registry'
import { LATEST_MAIL } from './latestMail'

type Call = { name: string; arguments: Record<string, unknown> }
export type CallKind = 'read' | 'program' | 'writing_program' | 'change'

/** `resolve` names the tool behind an operation handle of the catalogue and the arguments the handle sets. */
export async function callKind(call: Call,
  resolve: (operation: string) => Promise<{ tool: string; defaults?: Record<string, unknown> } | null>): Promise<CallKind> {
  let { name } = call, args: Record<string, unknown> | null = call.arguments
  if (name === LATEST_MAIL) return 'read'
  if (name === 'execute') {
    const { operation } = args
    if (typeof operation !== 'string') return 'change'
    if (operation === 'data.query') return 'read'
    const target = await resolve(operation)
    if (!target) return 'change'
    name = target.tool
    args = decodeExecutionArguments(args.arguments)
    if (args) args = { ...args, ...target.defaults }
  }
  if (name === CHAT_PROGRAM || name === 'code.run')
    return typeof args?.source === 'string' && !mayWriteInSdk(args.source) ? 'program' : 'writing_program'
  return onlyReads(name, args) ? 'read' : 'change'
}

export function readWaves<T extends { kind: CallKind }>(requests: readonly T[]): T[][] {
  const waves: T[][] = []
  let open: T[] | undefined
  for (const request of requests) {
    if (!open || request.kind === 'change') waves.push(open = [])
    open.push(request)
    if (request.kind === 'change' || request.kind === 'writing_program') open = undefined
  }
  return waves
}
