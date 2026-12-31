/**
 * Typed commands and the authority check that gates their execution.
 *
 * `verifyCommandEnvelope` in dev-control's bridge already establishes that an envelope is
 * *authentic*: the signature matches a trusted key, the window has not passed, the host, project and
 * session are the ones addressed, and the reservation makes a replay or an idempotency conflict
 * visible. None of that says the command may be *run*. `command_type` is a free string there and
 * `payload` is opaque, so an authentic envelope naming a command nobody defined, carrying anything
 * at all, and demanding an authority its sender does not hold, verifies successfully.
 *
 * This module supplies the missing half, and it is deliberately default-deny: a command type absent
 * from the catalogue is refused rather than passed through. An allow-by-default catalogue would mean
 * every new command type silently ships with no authority requirement, which is the failure mode
 * that makes a capability system decorative.
 *
 * Nothing here reads a clock or performs I/O. `authoriseCommand` takes `nowMs`, so an expiry rule is
 * testable at a chosen instant rather than by waiting.
 */

export type CommandRefusal =
  /** No definition for this `command_type`. Default-deny: unknown means refused. */
  | 'UNKNOWN_COMMAND'
  /** The payload does not match the shape the command type declares. */
  | 'PAYLOAD_INVALID'
  /** The actor does not hold the capability the command type requires. */
  | 'CAPABILITY_MISSING'
  /** The signed window is longer than this command type permits. */
  | 'LIFETIME_TOO_LONG'
  /** The signed window has passed, or has not opened yet. */
  | 'EXPIRED'

export interface CommandDefinition {
  readonly type: string
  /** The capability an actor must hold. Every command declares one; there is no "public" command. */
  readonly requiredCapability: string
  /**
   * The longest signed window this command type may carry. A command signed for a year is a
   * standing grant wearing a command's clothes: it survives the revocation of the intent that
   * produced it, and it cannot be withdrawn once it has left the signer.
   */
  readonly maxLifetimeMs: number
  /** Refusal reasons for a payload that does not match the type, empty when it does. */
  readonly validatePayload: (payload: unknown) => readonly string[]
}

export interface CommandCatalogue {
  readonly definitions: ReadonlyMap<string, CommandDefinition>
}

export const defineCommandCatalogue = (
  definitions: readonly CommandDefinition[]
): CommandCatalogue => {
  const byType = new Map<string, CommandDefinition>()
  for (const definition of definitions) {
    if (byType.has(definition.type)) {
      throw new Error(`Command type "${definition.type}" is defined twice.`)
    }
    if (definition.maxLifetimeMs <= 0) {
      throw new Error(`Command type "${definition.type}" must permit a positive lifetime.`)
    }
    if (definition.requiredCapability.length === 0) {
      throw new Error(`Command type "${definition.type}" must declare a required capability.`)
    }
    byType.set(definition.type, definition)
  }
  return { definitions: byType }
}

/** The parts of a verified envelope this decision needs. Authenticity is established elsewhere. */
export interface CommandAuthorisationInput {
  readonly catalogue: CommandCatalogue
  readonly commandType: string
  readonly payload: unknown
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly grantedCapabilities: readonly string[]
  readonly nowMs: number
}

export type CommandAuthorisation =
  | { readonly outcome: 'authorised'; readonly definition: CommandDefinition }
  | { readonly outcome: 'refused'; readonly reason: CommandRefusal; readonly detail: string }

/**
 * Decides whether an already-authentic command may run.
 *
 * The order is chosen so a refusal names something the caller can act on, and so no cheaper check
 * leaks information a more expensive one would have refused: an unknown type is answered before its
 * payload is inspected, and the capability is answered before the clock, because "you may not do
 * this at all" outranks "not now".
 */
export const authoriseCommand = (input: CommandAuthorisationInput): CommandAuthorisation => {
  const definition = input.catalogue.definitions.get(input.commandType)
  if (definition === undefined) {
    return {
      outcome: 'refused',
      reason: 'UNKNOWN_COMMAND',
      detail: `No definition for command type "${input.commandType}".`,
    }
  }
  if (!input.grantedCapabilities.includes(definition.requiredCapability)) {
    return {
      outcome: 'refused',
      reason: 'CAPABILITY_MISSING',
      detail: `Command "${definition.type}" requires ${definition.requiredCapability}.`,
    }
  }
  const payloadIssues = definition.validatePayload(input.payload)
  if (payloadIssues.length > 0) {
    return {
      outcome: 'refused',
      reason: 'PAYLOAD_INVALID',
      detail: payloadIssues.join('; '),
    }
  }
  if (input.expiresAtMs - input.issuedAtMs > definition.maxLifetimeMs) {
    return {
      outcome: 'refused',
      reason: 'LIFETIME_TOO_LONG',
      detail: `Command "${definition.type}" permits at most ${definition.maxLifetimeMs}ms; this one was signed for ${input.expiresAtMs - input.issuedAtMs}ms.`,
    }
  }
  if (input.nowMs < input.issuedAtMs || input.nowMs >= input.expiresAtMs) {
    return {
      outcome: 'refused',
      reason: 'EXPIRED',
      detail: `Now ${input.nowMs} is outside [${input.issuedAtMs}, ${input.expiresAtMs}).`,
    }
  }
  return { outcome: 'authorised', definition }
}
