import { AsyncResource } from 'node:async_hooks'
import type { FastifyReply } from 'fastify'

/**
 * A guest can be switched off while an answer is streaming. On his stream every event waits for a
 * fresh check, in order; once it fails, the stream ends and nothing more is written. A stream of the
 * user himself has no gate: it is written at once and nothing is asked.
 */
const gates = new WeakMap<FastifyReply, { allowed: () => Promise<boolean>; tail: Promise<void> }>()

export function gateGuestStream(reply: FastifyReply, allowed: () => Promise<boolean>): void {
  // Events also arrive from timers and publishers; the check keeps the request's tenant context.
  gates.set(reply, { allowed: AsyncResource.bind(allowed), tail: Promise.resolve() })
}

export function deliverToStream(reply: FastifyReply, write: () => void): void {
  const gate = gates.get(reply)
  if (!gate) return write()
  gate.tail = gate.tail.then(async () => {
    if (reply.raw.writableEnded || reply.raw.destroyed) return
    // A check that cannot be answered delivers nothing either.
    const allowed = await gate.allowed().catch(() => false)
    if (reply.raw.writableEnded || reply.raw.destroyed) return
    if (allowed) write()
    else reply.raw.end()
  }).catch(() => { reply.raw.end() })
}

/** Settles when everything handed to a guest's stream has been written or dropped. */
export const streamDelivered = (reply: FastifyReply): Promise<void> | undefined => gates.get(reply)?.tail
