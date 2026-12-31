import type { CommandAuthorityPort } from './verification.js'

/**
 * The bridge's command authorisation engine: one closed catalogue of fixed command profiles
 * (type -> required capability, max signed lifetime, payload shape), checked in the same order for
 * every command type so a refusal always names the cheapest reason that already disqualifies it.
 *
 * This is a dependency-free mirror of `authoriseCommand` / `defineCommandCatalogue` in
 * `@sara/plugin-contracts`'s `typed-commands` module (DEV-505's shared contract). It is kept
 * byte-identical in decision logic on purpose — see `command-catalogue.test.ts` for the parity
 * check against the public module — for the same reason `protocol-contract-adapter.ts` beside it
 * reimplements the host protocol schema instead of importing it: the package's public entrypoint
 * (`packages/plugin-contracts/src/index.ts`) re-exports every module through one barrel, so
 * importing any part of it pulls `zod` and `ajv` into this bundle (`build-bundle.mjs` bundles the
 * bridge with nothing marked external, for a child process spawned with no `node_modules` to
 * resolve against). `typed-commands` itself has no dependencies; only the barrel does. Once this
 * host can consume `@sara/plugin-contracts` through a subpath that does not carry the barrel's
 * transitive weight, this file should be deleted in favour of importing it directly.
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

/**
 * Adapts the `nowMs`-parameterised, pure decision above to `CommandAuthorityPort`, the shape
 * `verifyCommandEnvelope` calls. Capabilities are never read off the envelope: `signedAuthority` is
 * a claim in a signed payload the sender controls, so what it grants is fixed here, in code this
 * bridge ships with, not in anything a signer can widen by asking for more.
 */
export const catalogueCommandAuthority = (
  catalogue: CommandCatalogue,
  authorityCapabilities: Readonly<Record<string, readonly string[]>>
): CommandAuthorityPort => ({
  authorise(input) {
    const grantedCapabilities = authorityCapabilities[input.signedAuthority] ?? []
    const result = authoriseCommand({
      catalogue,
      commandType: input.commandType,
      payload: input.payload,
      issuedAtMs: input.issuedAtMs,
      expiresAtMs: input.expiresAtMs,
      grantedCapabilities,
      nowMs: input.nowMs,
    })
    return result.outcome === 'authorised'
      ? { outcome: 'authorised' }
      : { outcome: 'refused', reason: `${result.reason}: ${result.detail}` }
  },
})

/** The capability a probe requires. One command, one capability: no command is ever "public". */
export const CAPABILITY_ADAPTER_PROBE = 'devcontrol.adapter.probe'

const isEngineKind = (value: unknown): value is 'claude_code' | 'codex' =>
  value === 'claude_code' || value === 'codex'

const probeCommand: CommandDefinition = {
  type: 'adapter.probe',
  requiredCapability: CAPABILITY_ADAPTER_PROBE,
  // Unchanged from the previous hand-written allowlist: a probe signed for longer than this is
  // refused before dispatch.
  maxLifetimeMs: 5 * 60_000,
  validatePayload: (payload) =>
    payload !== null &&
    typeof payload === 'object' &&
    isEngineKind((payload as { engine?: unknown }).engine)
      ? []
      : ['payload requires "engine" to be "claude_code" or "codex"'],
}

/**
 * The bridge's whole command catalogue. Today it names exactly the one command this bridge
 * dispatches; a second command type becomes reachable only by adding a definition here; the
 * dispatcher's `DISPATCHABLE_COMMAND_TYPES` recognising a type is not enough on its own.
 */
export const bridgeCommandCatalogue = defineCommandCatalogue([probeCommand])

/**
 * The only authority levels this bridge trusts, and the capabilities each is granted. `adapter.probe`
 * is read-only, so both non-`system` authority levels this contract names receive it; a signed
 * `authority` this map does not name (including `system`) grants nothing.
 */
export const BRIDGE_AUTHORITY_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  operator: [CAPABILITY_ADAPTER_PROBE],
  admin: [CAPABILITY_ADAPTER_PROBE],
}

/**
 * The bridge's live command authority: `adapter.probe` signed as `operator` or `admin`, checked
 * against the one closed catalogue above rather than a hand-written allowlist. Everything else —
 * an unknown command type, a missing capability, an over-long signed window, or a payload that does
 * not match the type's shape — is refused before it becomes a ledger record.
 */
export const probeOnlyCommandAuthority: CommandAuthorityPort = catalogueCommandAuthority(
  bridgeCommandCatalogue,
  BRIDGE_AUTHORITY_CAPABILITIES
)
