type ActiveAbort = {
  controller: AbortController
  detachParent: () => void
}

function attachParentSignal(controller: AbortController, parent?: AbortSignal): () => void {
  if (!parent) return () => undefined
  const abort = () => controller.abort(parent.reason)
  if (parent.aborted) {
    abort()
    return () => undefined
  }
  parent.addEventListener('abort', abort, { once: true })
  return () => parent.removeEventListener('abort', abort)
}

/**
 * Database cancellation remains authoritative. This process-local registry
 * turns a same-process cancellation request into an immediate provider abort.
 */
export class BrokerRunAbortRegistry {
  private readonly active = new Map<string, ActiveAbort>()

  register(runId: string, parent?: AbortSignal): AbortSignal {
    this.release(runId)
    const controller = new AbortController()
    this.active.set(runId, {
      controller,
      detachParent: attachParentSignal(controller, parent),
    })
    return controller.signal
  }

  abort(runId: string, reason = 'Tool Broker cancellation requested.'): boolean {
    const active = this.active.get(runId)
    if (!active || active.controller.signal.aborted) return false
    active.controller.abort(new Error(reason))
    return true
  }

  release(runId: string): void {
    const active = this.active.get(runId)
    if (!active) return
    active.detachParent()
    this.active.delete(runId)
  }

  isActive(runId: string): boolean {
    return this.active.has(runId)
  }
}

export const toolBrokerRunAbortRegistry = new BrokerRunAbortRegistry()
