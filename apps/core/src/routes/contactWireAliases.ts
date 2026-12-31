import type { FastifyInstance, FastifyRequest } from 'fastify'

/**
 * person → contact, stage E: the canonical contact names on the wire.
 *
 * The task, proposal, initiative, calendar and timeline tables still store the contact under a
 * `person*` column until the column migration, so their handlers read and write the legacy names.
 * This module is the one place that puts the canonical name on the wire:
 *
 * - every response object that carries a legacy key also carries its canonical key with the same
 *   value (never overwriting a canonical key the handler already set);
 * - request bodies and query strings may send the canonical key; it is copied to the legacy key
 *   the handler validates, unless the caller sent the legacy key itself.
 *
 * The legacy keys are DEPRECATED compatibility aliases. Web reads and writes only the canonical
 * keys; stage F removes the legacy keys from responses and the request aliasing together with the
 * column migration.
 */
export const CONTACT_WIRE_ALIASES: ReadonlyArray<readonly [legacy: string, canonical: string]> = [
  ['person_id', 'contact_id'],
  ['owner_person_id', 'owner_contact_id'],
  ['actor_person_id', 'actor_contact_id'],
  ['related_person_id', 'related_contact_id'],
  ['person_name', 'contact_name'],
  ['person_email', 'contact_email'],
  ['waiting_for_person_name', 'waiting_for_contact_name'],
]

const MAX_DEPTH = 6

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** A copy of `value` in which every object that has a legacy key also has the canonical key. */
export function withCanonicalContactKeys<T>(value: T, depth = 0): T {
  if (depth > MAX_DEPTH) return value
  if (Array.isArray(value))
    return value.map((item) => withCanonicalContactKeys(item, depth + 1)) as unknown as T
  if (!isPlainObject(value)) return value
  const copy: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value))
    copy[key] = withCanonicalContactKeys(child, depth + 1)
  for (const [legacy, canonical] of CONTACT_WIRE_ALIASES)
    if (legacy in copy && !(canonical in copy)) copy[canonical] = copy[legacy]
  return copy as T
}

function withLegacyKeys(input: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...input }
  for (const [legacy, canonical] of CONTACT_WIRE_ALIASES)
    if (canonical in copy && !(legacy in copy)) copy[legacy] = copy[canonical]
  return copy
}

/**
 * Copies canonical keys onto the legacy keys a handler still validates: on the body itself and on
 * the objects of its top-level arrays (`{ items: [...] }`). Deeper JSON (metadata, KPI documents)
 * is stored as sent and never touched.
 */
export function legacyContactKeysFor(input: unknown): unknown {
  if (!isPlainObject(input)) return input
  const copy = withLegacyKeys(input)
  for (const [key, value] of Object.entries(copy))
    if (Array.isArray(value))
      copy[key] = value.map((item) => (isPlainObject(item) ? withLegacyKeys(item) : item))
  return copy
}

/**
 * Registers the aliasing on one route plugin (Fastify hooks stay inside the plugin that adds
 * them). `requests: false` leaves bodies and queries alone for routes whose schemas already take
 * the canonical key.
 */
export function registerContactWireAliases(
  fastify: FastifyInstance,
  options: { requests?: boolean } = {}
): void {
  if (options.requests !== false) {
    fastify.addHook('preValidation', async (request: FastifyRequest) => {
      if (request.body !== undefined) request.body = legacyContactKeysFor(request.body)
      if (request.query !== undefined) request.query = legacyContactKeysFor(request.query)
    })
  }
  fastify.addHook('preSerialization', async (_request, _reply, payload) =>
    withCanonicalContactKeys(payload)
  )
}
