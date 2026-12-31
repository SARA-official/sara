import { metadataMap } from '../tools/metadata'

type WaveMetadata = { side_effects?: boolean; concurrency_class?: string }

export type ChatToolWaveKind = 'read' | 'independent_write' | 'serial'

export function isChatMemoryWrite(name: string, sourceType: string) {
  return sourceType === 'chat' && (name === 'knowledge_remember' || name === 'knowledge_correct')
}

export function isQueuedChatMemoryWrite(name: string, runtime: object) {
  return 'queuedMemoryAfterReply' in runtime && runtime.queuedMemoryAfterReply === true &&
    isChatMemoryWrite(name, 'chat')
}

/** One FIFO per run across provider rounds. Acknowledgements are never persisted as tool steps. */
export function createChatMemoryQueue<T extends { id: string; name: string; payload: Record<string, unknown> }>() {
  const pending: T[] = []
  return {
    get callIds() { return pending.map(call => call.id) },
    get pending() { return pending.length > 0 },
    partition<C extends T>(calls: C[], sourceType: string) {
      const queued: C[] = []
      const immediate = calls.filter(call => {
        if (!isChatMemoryWrite(call.name, sourceType)) return true
        pending.push(call)
        queued.push(call)
        return false
      })
      return { immediate, queued }
    },
    async drain(execute: (call: T) => Promise<unknown>) {
      while (pending.length) await execute(pending.shift()!)
    },
  }
}

/**
 * Registry-declared reads may run together in a chat batch. A tool that declares its writes
 * independent of each other (for example knowledge_remember, whose topics never overlap) may do
 * the same in Chat; a task batch stays serial. Everything else stays in the serial path.
 */
export function chatToolWaveKind(toolName: string, sourceType: string): ChatToolWaveKind {
  const metadata = (metadataMap as Record<string, WaveMetadata>)[toolName]
  if (!metadata) return 'serial'
  if (metadata.side_effects === false && metadata.concurrency_class !== 'mutation') return 'read'
  if (
    sourceType === 'chat' &&
    metadata.side_effects === true &&
    metadata.concurrency_class === 'independent_write'
  ) {
    return 'independent_write'
  }
  return 'serial'
}
